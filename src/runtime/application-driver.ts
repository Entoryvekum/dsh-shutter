import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  measureApplicationAfter,
  readApplicationTargetRange,
  validateApplicationReplacementRange,
} from '../measurement/application-input-readings.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import type { MeterOperation } from '../measurement/types.js'
import { observeMaintenance } from '../maintenance/maintenance-events.js'
import { measureFixedBlockReadings } from '../measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../measurement/fixed-original-history.js'
import { buildReplacementCarrier, readShutterReplacement } from '../source/replacement-carrier.js'
import { fixRequestControlSource } from '../call/request-controls.js'
import {
  assembleFixedBlockReadingsInput,
  assembleFixedOriginalHistoryInput,
} from '../source/session-source-assembly.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import { mergePrefix } from '../source/session-source-intake.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { activityId, blockNumber, rawCut } from '../storage/primitives.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type {
  AdoptedBeforeSource,
  AfterReading,
  ApplicationSource,
  ApplicationTarget,
  ReplacementAcceptance,
} from '../storage/maintenance/maintenance-types.js'
import type { ContextCapture, HistorySource } from '../storage/accounting/context-types.js'

/** One already-issued Native operation. The waiter and the actual exit may fail independently;
 * neither may erase the other's original cause, and cancellation cannot abandon the actual IO. */
async function nativeReading<T>(reading: MeterOperation<T>): Promise<T> {
  const [result, actual] = await Promise.allSettled([reading, reading.actual])
  const errors = new Set<unknown>()
  if (result.status === 'rejected') errors.add(result.reason)
  if (actual.status === 'rejected') errors.add(actual.reason)
  if (errors.size === 1) throw [...errors][0]
  if (errors.size !== 0)
    throw new AggregateError([...errors], 'Application Native reading and actual exit failed')
  if (result.status !== 'fulfilled') throw new Error('Application Native result was lost')
  return result.value
}

/** Only transient ownership of the current real external operation. ready is its checkpoint/
 * after computation, not a durable stage or completion fact. The Ordered receipt waits only
 * these computations; none of them waits for a later reservation in the same queue. */
interface ReplacementWork {
  readonly application: ApplicationSource
  readonly target: ApplicationTarget
  readonly before: AdoptedBeforeSource
  readonly at: (cut: RawCut) => CallInputMaterial
  readonly last: boolean
  readonly existing: SessionEvent | undefined
  readonly ready: PromiseWithResolvers<AfterReading | null>
  readonly entered: PromiseWithResolvers<void>
  event?: SessionEvent
  receipt?: Promise<ReplacementAcceptance>
  failure?: { readonly cause: unknown }
}

/** Pure read across synchronous/reentrant Session notification and awaited checkpoint callbacks. */
function checkNotification(work: ReplacementWork): void {
  if (work.failure !== undefined) throw work.failure.cause
}

export interface ApplicationDriverOptions {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
}

/** Execute an existing permanent authorization under the caller's foreground exclusion.
 * SQL alone owns adoption/receipt/completion and commit publication. This driver owns the real
 * DSH append/checkpoint and its Native IO. It never reauthorizes, accepts ordinary raw, or chooses
 * a new before after any prior adoption. A new Binding gets a new driver, never an ID lookup. */
export class ApplicationDriver {
  private running: Promise<unknown> | undefined
  private replacement: ReplacementWork | undefined
  private readonly agent: Agent
  private readonly binding: Binding<SessionStore>
  private readonly meter: ContextMeter

  constructor({ agent, binding, meter }: ApplicationDriverOptions) {
    binding.assertCurrent()
    if (binding.coordinator.agent !== agent || binding.coordinator.session !== agent.session)
      throw new Error('Application driver belongs to another DSH generation')
    // Fixed borrowed identities only; a caller-owned options bag has no execution ownership.
    this.agent = agent
    this.binding = binding
    this.meter = meter
  }

  /** The SSI's single replacement callback. It is synchronous through reservation, before append
   * returns. Recovery calls this same path for a fixed surviving envelope, without another append. */
  observeReplacement(
    event: SessionEvent,
    preceding: Promise<unknown>,
  ): Promise<ReplacementAcceptance> {
    const work = this.replacement
    if (work === undefined)
      throw new Error('Shutter replacement has no exact owned application operation')
    try {
      const decoded = readShutterReplacement(event)
      if (work.event !== undefined || decoded === undefined)
        throw new Error('Shutter replacement has no exact owned application operation')
      if (
        decoded.marker.decisionKey !== work.application.decisionKey ||
        decoded.marker.number !== work.target.choice.blockNumber ||
        decoded.marker.hash !== work.target.choice.hash ||
        decoded.marker.representation !== work.target.choice.targetRepresentation ||
        (work.existing === undefined
          ? decoded.marker.ownerSessionId !== this.agent.id
          : canonicalJsonHash(work.existing).hash !== canonicalJsonHash(event).hash)
      )
        throw new Error('Observed replacement differs from its actual application operation')
      validateApplicationReplacementRange(work.at(rawCut(event.seq + 1)), work.target, event)
      work.event = event
      const receipt = preceding
        .then(() =>
          this.binding.ordered.captureCurrent(() => {
            work.entered.resolve() // Every earlier raw was actually accepted before fixing after.
          }),
        )
        .then(() => work.ready.promise)
        .then((after) =>
          this.binding.ordered.captureCurrent(() =>
            this.binding.store.acceptReplacement({
              decisionActivityId: work.application.decisionActivityId,
              blockNumber: work.target.choice.blockNumber,
              event,
              after,
            }),
          ),
        )
      work.receipt = receipt
      // SSI observes the live result; this observer also covers recovery and append-site failures.
      void receipt.then(undefined, () => undefined)
      return receipt
    } catch (cause: unknown) {
      // Session dispatch contains listener failures after the event already landed. Keep the
      // exact notification failure for the append caller; never replace it with a missing-callback
      // diagnostic or release this operation's still-issued checkpoint/Native responsibility.
      work.failure ??= { cause }
      work.ready.reject(cause)
      throw cause
    }
  }

  /** Bootstrap owns this already durable envelope, not another append or public read. Its
   * exact preceding raw cut and adopted before must still exist. Ordinary envelopes are accepted
   * by the initialization owner between calls, so carrier/ordinary/carrier tails retain order. */
  acceptPersistedReplacement(
    source: CallInputMaterial,
    event: SessionEvent,
  ): Promise<ReplacementAcceptance> {
    const { binding } = this
    binding.assertCurrent()
    binding.ordered.assertOutsideExecution()
    if (this.running !== undefined) throw new Error('An application execution is already active')
    const carrier = readShutterReplacement(event)
    if (carrier === undefined)
      throw new Error('Persisted application source is not a Shutter replacement')
    const rawPrefix = mergePrefix(
      { eventState: 'shared-frozen', events: source.rawPrefix },
      [],
      source.rawPrefix.length,
    )
    if (
      source.sessionHeader.id !== this.agent.id ||
      !Number.isSafeInteger(source.inheritedEventCount) ||
      source.inheritedEventCount < 0 ||
      source.inheritedEventCount > rawPrefix.length ||
      (!source.sessionHeader.isSeeded && source.inheritedEventCount !== 0)
    )
      throw new Error('Persisted replacement lost its paired Session metadata')
    const stored = rawPrefix[event.seq]
    if (stored === undefined || canonicalJsonHash(stored).hash !== canonicalJsonHash(event).hash)
      throw new Error('Persisted replacement differs from its fixed durable prefix')
    const fixed: CallInputMaterial = Object.freeze({
      rawPrefix,
      sessionHeader: structuredClone(source.sessionHeader),
      inheritedEventCount: source.inheritedEventCount,
      replayData: source.replayData,
      projectionDefinitions: Object.freeze([...source.projectionDefinitions]),
      capture: Object.freeze({
        firstManagedRawBoundary: rawCut(source.capture.firstManagedRawBoundary),
      }),
    })
    const at = (cut: RawCut): CallInputMaterial => {
      rawCut(cut)
      if (cut > rawPrefix.length)
        throw new Error('Persisted replacement source exceeds its fixed public prefix')
      return Object.freeze({ ...fixed, rawPrefix: Object.freeze(rawPrefix.slice(0, cut)) })
    }
    const actual = binding.run(async (signal) => {
      const pending = await binding.ordered.captureCurrent(() =>
        binding.store.readPendingApplications({ decisionActivityId: null }),
      )
      if (Number(pending.rawEnd) !== Number(event.seq))
        throw new Error('Persisted replacement is not the next unaccepted raw envelope')
      const application = pending.applications.find(
        (value) => value.decisionKey === carrier.marker.decisionKey,
      )
      const target = application?.targets.find(
        (value) => value.choice.blockNumber === carrier.marker.number,
      )
      if (application === undefined || target === undefined || application.before === null)
        throw new Error(
          'Persisted replacement has no actual pending authorization and adopted before',
        )
      const ready = Promise.withResolvers<AfterReading | null>()
      const entered = Promise.withResolvers<void>()
      void ready.promise.then(undefined, () => undefined)
      const work: ReplacementWork = {
        application,
        target,
        before: application.before,
        at,
        last: application.targets.length === 1,
        existing: stored,
        ready,
        entered,
      }
      // Only this real in-flight receipt owns the synchronous callback; no durable phase is set.
      this.replacement = work
      return this.completeReplacement(
        work,
        () => {
          this.observeReplacement(stored, Promise.resolve())
        },
        signal,
      )
    })
    this.running = actual
    void actual.then(
      () => {
        this.running = undefined
      },
      () => {
        this.running = undefined
      },
    )
    return actual
  }

  /** Actual execution, not a cancelable waiter. Initial pending SQL needs ownership before the
   * bounded application-source scope exists; that scope separately owns its complete raw feed.
   * Empty means the domain reader proved no pending, never a catch/default. No public read then. */
  run(
    intake: SessionSourceIntake,
    controls: FixedSourceRequestControls,
    decision: ActivityId,
    position: { readonly turn: number; readonly step: number },
    sourceAt: ((cut: RawCut) => CallInputMaterial) | undefined,
    newOperationSignal: AbortSignal | undefined,
  ): Promise<readonly ReplacementAcceptance[]> {
    this.binding.assertCurrent()
    activityId(decision)
    if (this.running !== undefined) throw new Error('An application execution is already active')
    const { turn, step } = position
    if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(step) || step < 1)
      throw new TypeError('Application requires its real positive owner turn/step')
    // The actual pre-step owner knows this proposed position before step/start exists. Never
    // mix the latest raw turn with a prior step or wait for the future start while blocking it.
    const fixedPosition = Object.freeze({ turn, step })
    const fixedControls = fixRequestControlSource(controls)
    const { binding, agent } = this
    const actual = binding.run(async (signal) => {
      // Runtime's actual request/silence actor stops only new business actions. A public
      // caller waiter is never passed here; lifecycle failures and issued cleanup IO win.
      const stopped = (): boolean => {
        signal.throwIfAborted()
        return newOperationSignal?.aborted === true
      }
      const pending = await binding.ordered.captureCurrent(() =>
        binding.store.readPendingApplications({ decisionActivityId: decision }),
      )
      if (pending.applications.length === 0) return Object.freeze([])
      if (pending.applications.length !== 1)
        throw new Error('Addressed application read returned another decision')
      const application = pending.applications[0]!
      if (application.before === null && stopped()) return Object.freeze([])
      // This same Driver owns fresh and resumed applications. Observation follows its
      // actual source/IO exit; only the final committed receipt carries an after identity.
      return observeMaintenance(
        agent.ctx,
        {
          session: agent.session,
          reference: {
            kind: 'compression',
            taskStartActivityId: application.taskStartActivityId,
            decisionActivityId: decision,
          },
        },
        async () => {
          const load = async (): Promise<CallInputMaterial> => {
            signal.throwIfAborted()
            if (application.before !== null) {
              const capture = await binding.ordered.captureCurrent(() =>
                binding.store.captureContext({ rawEnd: pending.rawEnd, blockNumbers: [] }),
              )
              return sourceAt === undefined
                ? intake.readCallInputMaterial(capture.firstManagedRawBoundary)
                : sourceAt(rawCut(agent.session.seq))
            }
            return intake.capture(
              fixedControls,
              [],
              (source, sourceSignal) =>
                this.adoptNewBefore(source, sourceSignal, decision, stopped),
              sourceAt,
            )
          }
          const consume = (initial: CallInputMaterial, at: (cut: RawCut) => CallInputMaterial) =>
            this.consumePending(initial, at, decision, fixedPosition, signal, stopped)
          return sourceAt === undefined
            ? intake.withApplicationSource(load, consume)
            : consume(await load(), sourceAt)
        },
        (receipts) => receipts.some((receipt) => receipt.afterMeasurementActivityId !== null),
      )
    })
    this.running = actual
    intake.retainSource(binding, actual)
    void actual.then(
      () => {
        this.running = undefined
      },
      () => {
        this.running = undefined
      },
    )
    return actual
  }

  /** Calculate from the fixed source outside Ordered. Both Native operations actually exit
   * before the sole adoption transaction enqueues m/a; stopping never changes an old before. */
  private async adoptNewBefore(
    source: FixedSessionSource,
    sourceSignal: AbortSignal,
    decision: ActivityId,
    stopped: () => boolean,
  ): Promise<void> {
    if (stopped()) return
    const context = measureFixedBlockReadings(
      assembleFixedBlockReadingsInput(source, []),
      this.meter,
      sourceSignal,
    )
    const history = measureFixedOriginalHistory(
      assembleFixedOriginalHistoryInput(source),
      this.meter,
      sourceSignal,
    )
    // Both operations were issued before waiting. allSettled includes both actual exits.
    const readings = await Promise.allSettled([nativeReading(context), nativeReading(history)])
    const errors = readings
      .filter((value) => value.status === 'rejected')
      .map((value) => value.reason as unknown)
    if (errors.length === 1) throw errors[0]
    if (errors.length !== 0) throw new AggregateError(errors, 'Application before readings failed')
    const [ordinary, clock] = readings
    if (ordinary.status !== 'fulfilled' || clock.status !== 'fulfilled')
      throw new Error('Application before reading was lost')
    sourceSignal.throwIfAborted()
    if (stopped()) return // Issued Native has actually exited; no new adoption is sent.
    await this.binding.ordered.captureCurrent(async () => {
      sourceSignal.throwIfAborted()
      if (stopped()) return
      // adoptBefore validates the current authorization/dependencies and atomically accepts
      // the reading plus d<m<a. A completed calculation alone grants no adoption authority.
      await this.binding.store.adoptBefore({
        decisionActivityId: decision,
        source: {
          kind: 'reading',
          context: ordinary.value.context,
          history: {
            dependsOnActivityId: ordinary.value.context.dependsOnActivityId,
            reading: clock.value,
          },
        },
      })
    })
  }

  /** Pure operation-local ordering of the real surviving envelopes and still-unissued targets. */
  private selectPendingTargets(
    application: ApplicationSource,
    initial: CallInputMaterial,
    acceptedRawEnd: RawCut,
  ): readonly { target: ApplicationTarget; event: SessionEvent | undefined }[] {
    const existing = initial.rawPrefix.slice(acceptedRawEnd)
    for (const event of existing) {
      const carrier = readShutterReplacement(event)
      if (carrier === undefined || carrier.marker.decisionKey !== application.decisionKey)
        throw new Error('Application requires ordinary raw fast-forward before its missing receipt')
    }
    const byNumber = new Map(
      application.targets.map((target) => [target.choice.blockNumber, target]),
    )
    const ordered: { target: ApplicationTarget; event: SessionEvent | undefined }[] = []
    for (const event of existing) {
      const carrier = readShutterReplacement(event)!
      const number = blockNumber(carrier.marker.number)
      const target = byNumber.get(number)
      if (target === undefined)
        throw new Error('Surviving carrier does not match one pending application target')
      byNumber.delete(number)
      ordered.push({ target, event })
    }
    for (const target of byNumber.values()) ordered.push({ target, event: undefined })
    return ordered
  }

  /** Re-read this decision's pending/before, then apply only those immutable sources. Every
   * external effect still uses completeReplacement's checkpoint/receipt responsibility. */
  private async consumePending(
    initial: CallInputMaterial,
    at: (cut: RawCut) => CallInputMaterial,
    decision: ActivityId,
    fixedPosition: { readonly turn: number; readonly step: number },
    signal: AbortSignal,
    stopped: () => boolean,
  ): Promise<readonly ReplacementAcceptance[]> {
    const { binding, agent } = this
    const current = await binding.ordered.captureCurrent(() =>
      binding.store.readPendingApplications({ decisionActivityId: decision }),
    )
    if (current.applications.length !== 1)
      throw new Error('Owned application lost its pending decision')
    const application = current.applications[0]!
    const before = application.before
    if (before === null && stopped()) return Object.freeze([])
    if (before === null) throw new Error('Application has no actual adopted before')
    const ordered = this.selectPendingTargets(application, initial, current.rawEnd)
    const ids = [
      ...new Set(
        ordered.flatMap(({ target }) =>
          target.choice.targetRepresentation === 'hidden' ||
          target.choice.targetRepresentation === 'distilled'
            ? []
            : [
                target.choice.targetRepresentation === 'reduced'
                  ? target.summary.reducedPayloadId
                  : target.summary.minimalPayloadId,
              ],
        ),
      ),
    ]
    signal.throwIfAborted()
    const payloads = ids.length === 0 ? [] : await binding.store.readPayloads({ payloadIds: ids })
    const text = new Map(payloads.map((payload) => [payload.payloadId, payload.value]))
    const results: ReplacementAcceptance[] = []
    for (const [index, selected] of ordered.entries()) {
      signal.throwIfAborted() // Never start the next target while closing.
      if (selected.event === undefined && stopped()) break // Keep original a/m and all unissued pending.
      const target = selected.target
      const representation = target.choice.targetRepresentation
      if (representation === 'raw')
        throw new Error('An application cannot renew raw without a real downgrade')
      const body =
        representation === 'hidden'
          ? null
          : representation === 'distilled'
            ? target.choice.distillation?.text
            : text.get(
                representation === 'reduced'
                  ? target.summary.reducedPayloadId
                  : target.summary.minimalPayloadId,
              )
      if (body !== null && (typeof body !== 'string' || !body.isWellFormed()))
        throw new Error('Application lost its immutable prepared text')
      const ready = Promise.withResolvers<AfterReading | null>()
      const entered = Promise.withResolvers<void>()
      void ready.promise.then(undefined, () => undefined)
      const work: ReplacementWork = {
        application,
        target,
        before,
        at,
        last: index === ordered.length - 1,
        existing: selected.event,
        ready,
        entered,
      }
      this.replacement = work // Transient ownership precedes the external synchronous callback.
      results.push(
        await this.completeReplacement(
          work,
          () => {
            if (selected.event !== undefined)
              this.observeReplacement(selected.event, Promise.resolve())
            else {
              const cut = rawCut(agent.session.seq)
              const source = at(cut)
              const range = readApplicationTargetRange(source, target, cut)
              const message = buildReplacementCarrier({
                decisionKey: application.decisionKey,
                ownerSessionId: agent.id,
                choice: { ...target.choice, targetRepresentation: representation },
                text: body,
              })
              const sources = range.surfaceSourceSeqs.map((seq) => SessionSeq(seq))
              const intent = {
                surfaceOp: {
                  op: 'replace' as const,
                  startSeq: sources[0]!,
                  endSeq: sources.at(-1)!,
                },
                sourceEventSeqs: sources,
              }
              if (message.role === 'user') agent.session.append('user/message', message, intent)
              else agent.session.append('system/message', { ...fixedPosition, message }, intent)
            }
          },
          signal,
        ),
      )
    }
    return Object.freeze(results)
  }

  /** The sole physical target/receipt path. A same-cut read may include a best-effort live tail;
   * every carrier must actually flush. Both compute last-after before sole acceptance,
   * and join a reserved receipt on failure rather than abandoning its queue position. */
  private async completeReplacement(
    work: ReplacementWork,
    issue: () => void,
    signal: AbortSignal,
  ): Promise<ReplacementAcceptance> {
    const { binding, meter, agent } = this
    const ready = work.ready
    try {
      issue()
      checkNotification(work)
      if (work.event === undefined || work.receipt === undefined)
        throw new Error('Real replacement did not reach its sole SSI receipt owner')
      const event = work.event
      const finalSource = work.at(rawCut(event.seq + 1))
      signal.throwIfAborted()
      if (!(await agent.ctx.sessions.flush(agent.session)))
        throw new Error('Application checkpoint has no actual durability listener')
      checkNotification(work)
      await work.entered.promise
      let after: AfterReading | null = null
      if (work.last) {
        signal.throwIfAborted()
        // Earlier raw is accepted; this short consistent read excludes our pending carrier.
        // Never join SSI's current tail here: it contains the receipt that needs this after.
        const capture = await binding.ordered.captureCurrent(() =>
          binding.store.captureContext({ rawEnd: rawCut(event.seq), blockNumbers: [] }),
        )
        const history = await this.history(capture, work.at(rawCut(event.seq)), signal)
        signal.throwIfAborted()
        after = await nativeReading(
          measureApplicationAfter(
            { source: finalSource, before: work.before, event, history },
            meter,
            signal,
          ),
        )
      }
      ready.resolve(after)
      return await work.receipt
    } catch (cause: unknown) {
      ready.reject(cause)
      if (work.receipt !== undefined) {
        const [receipt] = await Promise.allSettled([work.receipt])
        if (receipt.status === 'rejected' && receipt.reason !== cause)
          throw new AggregateError(
            [cause, receipt.reason],
            'Application operation and receipt failed',
          )
      }
      throw cause
    } finally {
      this.replacement = undefined
    }
  }

  /** Pure fixed RawRef→envelope selection followed by the sole history producer. This source
   * refers only to real already accepted pre-carrier raw; Native reuses values, not fact IDs. */
  private async history(
    capture: ContextCapture,
    source: CallInputMaterial,
    signal: AbortSignal,
  ): Promise<HistorySource> {
    if (capture.dependsOnActivityId === null)
      throw new Error('Application history has no actual accepted raw dependency')
    const events = capture.historyWindow.map((ref) => {
      const event = source.rawPrefix[ref.seq]
      if (event === undefined)
        throw new Error('Application history lost its complete original source window')
      return event
    })
    const reading = await nativeReading(
      measureFixedOriginalHistory({ capture, events }, this.meter, signal),
    )
    return { dependsOnActivityId: capture.dependsOnActivityId, reading }
  }
}
