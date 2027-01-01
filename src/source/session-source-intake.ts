import { bindReplayData } from './session-source-material.js'
import type { EffortMapping } from '../call/reasoning-effort.js'
import { AsyncResource } from 'node:async_hooks'
import {
  adoptSessionEvent,
  deriveEventMessage,
  isReplacementSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import {
  captureModelContext,
  assertCapturedModelSurface,
  readModelSurface,
} from './model-context.js'
import type { ModelContextCapture } from './model-context.js'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import type {
  SessionHandleReadResult,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import type { PreparedBlockText } from '../measurement/fixed-context-readings.js'
import type {
  ForegroundRawClaim,
  ForegroundSessionSource,
  ForegroundSourceSink,
} from './foreground-source-owner.js'
import type { ArchiveMaterial, FixedSessionSource } from './session-source-material.js'
import type { FixedSourceControls, FixedSourceRequestControls } from '../call/request-controls.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { fixMeterSource, fixRequestControlSource } from '../call/request-controls.js'
import { readShutterReplacement } from './replacement-carrier.js'
import { validateArchiveOriginals } from '../retrieval/archive-content.js'
import { prepareArchiveSelection } from '../storage/reads/archive.js'
import { preparePayloadRead } from '../storage/accounting/payloads.js'
import type { Binding, SourcePin } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { ARCHIVE_HASH_AMBIGUOUS } from '../storage/reads/archive-types.js'
import { rawCut } from '../storage/primitives.js'
import type { BlockNumber, RawCut } from '../storage/primitives.js'
import type { CallStart } from '../storage/accounting/call-types.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import type { PayloadValue, ReadPayloads } from '../storage/core/source-types.js'
import type { ArchiveBlock, ReadArchiveSelection } from '../storage/reads/archive-types.js'

export interface SessionSourceEntry {
  readonly rawEnd: RawCut
  /** Actual one-read result, clipped to rawEnd; detached values transfer to this consumer. */
  readonly read: SessionHandleReadResult
  /** Frozen synchronous envelopes retained across that same read, including any overlap. */
  readonly tail: readonly SessionEvent[]
}

export interface SessionSourceIntakeOptions {
  readonly correctionFor?: ((request: FixedSourceRequestControls) => number) | undefined
  readonly effortMapping?: EffortMapping | undefined
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly sink: ForegroundSourceSink
  readonly persistence: SessionPersistence
  readonly entry: SessionSourceEntry
  /** Resolve only this captured accepted reference, never the later current summary/rating. */
  readonly loadSummary: (captured: CapturedBlock) => Promise<PreparedBlockText>
  /** The actual replacement owner performs checkpoint and receipt acceptance; ordinary raw cannot. */
  readonly replacement: (event: SessionEvent, preceding: Promise<unknown>) => Promise<unknown>
  readonly onFailure: (cause: unknown, event: SessionEvent | undefined) => void
}

interface AdmittedStep {
  readonly turn: number
  readonly step: number
  readonly done: PromiseWithResolvers<void>
  start: SessionEvent | undefined
}

/** Freeze an exclusively owned read/prepared graph once; already frozen live messages are reused. */
function freezeOwned<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeOwned(child)
    Object.freeze(value)
  }
  return value
}

/** Pure shallow capture before source IO. Preserve dispatch/type and callable identity without
 * freezing a plugin's definition or changing a legitimate method receiver. Public projections
 * are pure: mutable receiver fields/closure state are not a deep-snapshot capability here. */
export function captureProjectionDefinitions(
  definitions: readonly SessionMessageProjection[],
): readonly SessionMessageProjection[] {
  return Object.freeze(
    definitions.map((definition) => {
      const { type, project } = definition
      return Object.freeze({
        type,
        project: (...args: Parameters<typeof project>) => Reflect.apply(project, definition, args),
      })
    }),
  )
}

/** Pure contiguous-source check. An overlap must name the same complete event, never just its type. */
export function mergePrefix(
  read: SessionHandleReadResult,
  tail: readonly SessionEvent[],
  rawEnd: number,
): readonly SessionEvent[] {
  if (
    (read.eventState !== 'detached' && read.eventState !== 'shared-frozen') ||
    read.events.length > rawEnd
  )
    throw new Error('Public source read has an invalid fixed cut')
  const events = read.events.map((event, index) => {
    if (event.seq !== index) throw new Error('Public source read is not a contiguous prefix')
    if (read.eventState === 'shared-frozen') {
      if (!Object.isFrozen(event)) throw new Error('Shared public source event is mutable')
      return event
    }
    return freezeOwned(adoptSessionEvent(event))
  })
  let previous = -1
  for (const event of tail) {
    if (!Object.isFrozen(event) || event.seq <= previous || event.seq >= rawEnd)
      throw new Error('Live source tail is not a fixed ordered prefix')
    previous = event.seq
    const existing = events[event.seq]
    if (existing !== undefined) {
      if (existing !== event && canonicalJson(existing) !== canonicalJson(event))
        throw new Error('Public source read diverges from its fixed live overlap')
    } else {
      if (event.seq !== events.length)
        throw new Error('Public source read and live tail have a gap')
      events.push(event)
    }
  }
  if (events.length !== rawEnd)
    throw new Error('Public source read did not cover the fixed entry prefix')
  return Object.freeze(events)
}

function position(turn: number, step: number): void {
  if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(step) || step < 1)
    throw new TypeError('Source step requires a real turn and step')
}

/** One Binding's raw feed, admitted-step responsibility and fixed source IO. SQL remains the
 * sole fact owner. Event notification failure gates this module; DSH append may already be committed.
 * Real producers own their IO; admitted-step metadata grants no ownership over external tools. */
export class SessionSourceIntake implements ForegroundSessionSource {
  private readonly options: Omit<SessionSourceIntakeOptions, 'entry'>
  private readonly eventScope: AsyncResource
  private readonly producers = new Set<Promise<unknown>>()
  private readonly pending = new Set<Promise<unknown>>()
  /** Only real raw acceptance, not future model/Native work or an independently published bill. */
  private acceptedRaw: Promise<void> = Promise.resolve()
  /** Only currently owned application executions retain notifications; no history survives them. */
  private readonly applicationTails = new Set<SessionEvent[]>()
  private readonly disconnect: () => void
  private activeStep: AdmittedStep | undefined
  /** Only initialization-time live metadata, never a source actual or inherited admission. */
  private bootstrapStep: SessionEvent<'step/start'> | undefined
  private observed: number
  private tail: SessionEvent[]
  private readEnd: number
  private header: SessionEvent<'request/header'> | undefined
  private failure:
    | { cause: unknown; event: SessionEvent | undefined; notification?: { cause: unknown } }
    | undefined
  private closing: Promise<void> | undefined

  constructor(options: SessionSourceIntakeOptions) {
    const { agent, binding, entry, sink, persistence } = options
    // entry is initialization-only transferred material. Never retain its full read/tail containers
    // through this long-lived consumer or bind callbacks to the original options object.
    this.options = Object.freeze({
      agent,
      binding,
      sink,
      persistence,
      effortMapping: options.effortMapping,
      correctionFor: options.correctionFor,
      loadSummary: options.loadSummary,
      replacement: options.replacement,
      onFailure: options.onFailure,
    })
    binding.ordered.assertOutsideExecution()
    sink.assertTarget(agent, binding)
    binding.assertCurrent()
    if (
      binding.coordinator.persistenceIdentity !== persistence.identity ||
      Number(entry.rawEnd) !== Number(agent.session.seq)
    ) {
      throw new Error('Source intake entry does not belong to this current DSH generation')
    }
    rawCut(entry.rawEnd)
    const prefix = mergePrefix(entry.read, entry.tail, entry.rawEnd)
    this.observed = entry.rawEnd
    this.readEnd = entry.read.events.length
    this.tail = entry.tail.filter((event) => event.seq >= this.readEnd)
    this.header = prefix.findLast((event) => event.type === 'request/header') as
      SessionEvent<'request/header'> | undefined
    // The fixed own-session prefix proves boundary metadata even on a hot rebind during
    // external tools. Inherited parent steps grant no child admission or IO responsibility.
    for (let index = agent.session.inheritedEventCount; index < prefix.length; index++) {
      const event = prefix[index]!
      if (event.type === 'step/start') {
        if (this.bootstrapStep !== undefined) throw new Error('Captured metadata steps overlap')
        this.bootstrapStep = event
      } else if (this.bootstrapStep !== undefined) {
        if (event.type === 'step/end') {
          if (
            event.data.turn !== this.bootstrapStep.data.turn ||
            event.data.step !== this.bootstrapStep.data.step
          )
            throw new Error('Captured metadata step end has no matching start')
          this.bootstrapStep = undefined // Only its matching captured metadata pair is consumed.
        } else if (event.type === 'turn/start' || event.type === 'turn/end')
          throw new Error('Captured metadata step crossed a turn boundary')
      }
    }
    this.eventScope = new AsyncResource('shutter.session-source', { requireManualDestroy: true })
    // The already registered sink owns this consumer's actual close. No second disposer may
    // independently retire its feed while a current step or producer still needs it.
    try {
      this.disconnect = sink.connectSource(this)
    } catch (cause: unknown) {
      this.eventScope.emitDestroy()
      throw cause
    }
  }

  /** Register one transient admission before returning a real pre-step. Its promise retires
   * after accepted terminal metadata or own detach; it never proves SDK/tool exit and is not
   * Binding IO. Do not await it from the hook which must return before the actual step starts. */
  admitStep(turn: number, step: number): Promise<void> {
    this.assertAccepting()
    position(turn, step)
    if (this.activeStep !== undefined || this.bootstrapStep !== undefined)
      throw new Error('A source step was admitted before its predecessor ended')
    const done = Promise.withResolvers<void>()
    void done.promise.catch(() => undefined)
    this.activeStep = { turn, step, done, start: undefined }
    return done.promise
  }

  /** Lend this feed to an already registered Binding execution BEFORE its raw-producing IO.
   * The same actual Promise includes its source accept/checkpoint; it is not a caller wait,
   * Binding drain, DSH idle/closed, or another completion object. Its producer owns gate decisions. */
  retainSource(binding: Binding<SessionStore>, actual: Promise<unknown>): void {
    this.assertAccepting()
    if (
      binding !== this.options.binding ||
      actual === binding.draining ||
      actual === binding.coordinator.closed ||
      actual === this.closing ||
      typeof actual?.then !== 'function'
    )
      throw new Error('Raw source does not name this Binding execution')
    if (this.producers.has(actual)) return // Exact transient responsibility is adopted once.
    this.producers.add(actual)
    // Completed producer errors stay on their exact caller's Promise, not a session error history.
    void actual.then(
      () => this.producers.delete(actual),
      () => this.producers.delete(actual),
    )
  }

  /** Own one application execution before load can synchronously reenter close/append. The
   * loader owns its real public read/Pin; at() only combines that fixed prefix with this bounded
   * execution's notifications. Other reads may trim the intake tail without losing these events.
   * consume must return its actual execution, including all issued IO cleanup, not a cancelable
   * caller wait. No business fact/phase is allocated here; Binding.run owns the actual Promise. */
  withApplicationSource<Source extends CallInputMaterial, T>(
    load: (signal: AbortSignal) => Promise<Source>,
    consume: (
      initial: Source,
      at: (cut: RawCut) => CallInputMaterial,
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T> {
    this.assertAccepting()
    const { binding, agent } = this.options
    binding.ordered.assertOutsideExecution()
    const startedAt = this.observed
    const events: SessionEvent[] = []
    const done = Promise.withResolvers<T>()
    this.applicationTails.add(events) // Transient notification ownership begins before any user code.
    let actual: Promise<T> | undefined
    try {
      actual = binding.run(() => done.promise)
      this.retainSource(binding, actual)
    } catch (cause: unknown) {
      this.applicationTails.delete(events)
      if (actual !== undefined) done.reject(cause)
      throw cause
    }
    let material: CallInputMaterial | undefined
    void (async () => {
      try {
        const initial = await load(binding.signal)
        const length = initial.rawPrefix.length
        if (length < startedAt || length > this.observed)
          throw new Error('Application source does not cover its notification registration cut')
        if (
          !Array.isArray(initial.rawPrefix) ||
          Object.keys(initial.rawPrefix).some((key, index) => key !== String(index)) ||
          Object.keys(initial.rawPrefix).length !== length
        )
          throw new Error('Application source requires a complete dense raw prefix')
        const base = mergePrefix(
          { eventState: 'shared-frozen', events: initial.rawPrefix },
          [],
          length,
        )
        canonicalJson(initial.sessionHeader)
        const sessionHeader = freezeOwned(structuredClone(initial.sessionHeader))
        const inheritedEventCount = initial.inheritedEventCount
        if (
          sessionHeader.id !== agent.id ||
          !Number.isSafeInteger(inheritedEventCount) ||
          inheritedEventCount < 0 ||
          inheritedEventCount > length ||
          (!sessionHeader.isSeeded && inheritedEventCount !== 0)
        ) {
          throw new Error('Application source lost its paired Session metadata')
        }
        const projectionDefinitions = Object.freeze([...initial.projectionDefinitions])
        if (projectionDefinitions.some((definition) => !Object.isFrozen(definition)))
          throw new Error('Application source requires fixed projection definitions')
        const capture = Object.freeze({
          firstManagedRawBoundary: rawCut(initial.capture.firstManagedRawBoundary),
        })
        material = Object.freeze({
          rawPrefix: base,
          sessionHeader,
          inheritedEventCount,
          replayData: initial.replayData,
          projectionDefinitions,
          capture,
        })
        const at = (cut: RawCut): CallInputMaterial => {
          if (material === undefined) throw new Error('Application source execution has ended')
          rawCut(cut)
          if (cut > this.observed)
            throw new Error('Application source cannot include unobserved events')
          const {
            rawPrefix: base,
            sessionHeader,
            inheritedEventCount,
            replayData,
            projectionDefinitions,
            capture,
          } = material
          // Copy only reference lists. Bodies remain the same public immutable envelopes; overlap
          // equality is checked by mergePrefix. Each cut is fixed and never sees later notifications.
          const rawPrefix = mergePrefix(
            { eventState: 'shared-frozen', events: base.slice(0, cut) },
            events.filter((event) => event.seq < cut),
            cut,
          )
          return Object.freeze({
            rawPrefix,
            sessionHeader,
            inheritedEventCount,
            replayData,
            projectionDefinitions,
            capture,
          })
        }
        return await consume(initial, at, binding.signal)
      } finally {
        // Actual consume/cleanup has exited. Retiring a waiter never executes this release early.
        material = undefined // Escaped at() closures must not retain the complete initial prefix.
        this.applicationTails.delete(events)
        events.length = 0
      }
    })().then(done.resolve, done.reject)
    return actual
  }

  /** Borrow the already issued raw acceptance tail, never a future SDK event or new work.
   * A caller fixes this prerequisite synchronously with its public raw cut. */
  get receivedRaw(): Promise<void> {
    return this.acceptedRaw
  }

  /** Fix one raw prerequisite before yielding, then capture SQL at its actual acceptance.
   * Waiting never occupies Ordered; callers with a current public cut cannot overtake raw. */
  captureContext(rawEnd: RawCut, blockNumbers: readonly BlockNumber[]): Promise<ContextCapture> {
    this.assertAccepting()
    const fixed = { rawEnd: rawCut(rawEnd), blockNumbers: Object.freeze([...blockNumbers]) }
    const ready = this.acceptedRaw
    return ready.then(() =>
      this.options.binding.ordered.captureCurrent(() =>
        this.options.binding.store.captureContext(fixed),
      ),
    )
  }

  /** Pure capture of the ordinary measurement policy. Only its local delta is persisted. */
  fixContextControls(
    request: FixedSourceRequestControls,
    history: Parameters<typeof fixMeterSource>[1],
  ): FixedSourceControls {
    const fixed = fixMeterSource(request, history, this.effortMapping)
    const tokenCorrection = this.options.correctionFor?.(request) ?? 1
    return tokenCorrection === 1 ? fixed : Object.freeze({ ...fixed, tokenCorrection })
  }

  get effortMapping() {
    return this.options.effortMapping
  }

  /** Fix the public surface/defaults/tail/controls before yielding. Source IO and the
   * consumer's calculations own Binding actuals outside Ordered; returned completion also
   * includes the public reader close/Pin return and every issued consumer operation. */
  capture(
    controls: FixedSourceRequestControls,
    blockNumbers: readonly BlockNumber[],
    consume?: (source: FixedSessionSource, signal: AbortSignal) => Promise<void>,
    sourceAt?: (cut: RawCut) => CallInputMaterial,
  ): Promise<FixedSessionSource> {
    this.assertAccepting()
    const { agent, binding } = this.options
    binding.ordered.assertOutsideExecution()
    const surface = captureModelContext(agent.session)
    const fixedControls = fixRequestControlSource(controls)
    if (surface.rawEnd !== this.observed)
      throw new Error('Model surface and synchronous source feed disagree')
    const tail = Object.freeze([...this.tail])
    const minimumRead = this.readEnd
    const borrowed = sourceAt?.(rawCut(surface.rawEnd))
    const borrowedPrefix =
      borrowed === undefined
        ? undefined
        : mergePrefix(
            { eventState: 'shared-frozen', events: borrowed.rawPrefix },
            [],
            surface.rawEnd,
          )
    const definitions =
      borrowed === undefined
        ? captureProjectionDefinitions(agent.ctx.sessions.messageProjections)
        : Object.freeze([...borrowed.projectionDefinitions])
    const replayData =
      borrowed === undefined ? bindReplayData(agent.ctx.sessionData) : borrowed.replayData
    const loggedHeader = agent.session.requestHeader()
    const loggedToolHistory = agent.session.toolHistory()
    const targets = Object.freeze([...blockNumbers])
    const pin = borrowed === undefined ? binding.borrowInitializationSource() : undefined
    if (
      borrowed !== undefined &&
      (borrowed.sessionHeader.id !== agent.id ||
        !Number.isSafeInteger(borrowed.inheritedEventCount) ||
        borrowed.inheritedEventCount < 0 ||
        borrowed.inheritedEventCount > surface.rawEnd)
    )
      throw new Error('Borrowed capture lost its same-operation Session metadata')
    const captured = this.captureContext(rawCut(surface.rawEnd), targets)
    const actual = binding
      .run(async () => {
        const capture = await captured
        if (
          borrowed !== undefined &&
          borrowed.capture.firstManagedRawBoundary !== capture.firstManagedRawBoundary
        )
          throw new Error('Borrowed capture enrollment differs from its actual SQL source')
        const load = async () => {
          const source =
            borrowed === undefined
              ? await this.readPrefix(pin!, surface.rawEnd, minimumRead, tail)
              : {
                  rawPrefix: borrowedPrefix!,
                  sessionHeader: freezeOwned(structuredClone(borrowed.sessionHeader)),
                  inheritedEventCount: borrowed.inheritedEventCount,
                }
          return this.loadFixedSource(
            capture,
            surface,
            this.fixContextControls(fixedControls, { loggedHeader, loggedToolHistory }),
            { ...source, replayData, projectionDefinitions: definitions, capture },
          )
        }
        // Borrowed same-operation material performs no file IO and acquires no second Pin.
        // The original Pin is returned only after its public read/close actually exits.
        const reading = (pin === undefined ? load() : pin.run(load)).finally(() => pin?.release())
        this.track(reading)
        const material = await reading
        await consume?.(material, binding.signal)
        return material
      })
      .finally(() => pin?.release())
    this.retainSource(binding, actual)
    return actual
  }

  /** Supplement one already fixed I with its selected source references and immutable summary
   * bodies. The caller owns the actual execution/reads; this method acquires no Pin, queue,
   * capture or new input identity. capture() and the hot precheck's explicit cold branch share
   * the SAME public fold, surface equality and accepted-summary checks here. */
  async loadFixedSource(
    capture: ContextCapture,
    surface: ModelContextCapture,
    controls: FixedSourceControls,
    material: CallInputMaterial,
  ): Promise<FixedSessionSource> {
    if (
      material.rawPrefix.length !== capture.rawEnd ||
      Number(surface.rawEnd) !== capture.rawEnd ||
      material.capture.firstManagedRawBoundary !== capture.firstManagedRawBoundary
    )
      throw new Error('Supplemental source differs from the fixed original cut')
    const { rawPrefix, sessionHeader, inheritedEventCount, projectionDefinitions } = material
    const folded = foldSurface(rawPrefix, projectionDefinitions)
    const replayed = readModelSurface(rawPrefix, folded)
    assertCapturedModelSurface(surface, replayed)
    const resolved = await Promise.allSettled(
      capture.blocks
        .filter((captured) => captured.block.summary !== null)
        .map(async (captured) => {
          const prepared = freezeOwned(structuredClone(await this.options.loadSummary(captured)))
          if (
            canonicalJson(prepared.summary) !== canonicalJson(captured.block.summary) ||
            canonicalJson(prepared.rating) !== canonicalJson(captured.block.rating)
          )
            throw new Error('Cold summary changed from its captured source')
          return Object.freeze({ captured, prepared })
        }),
    )
    const errors = resolved
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason as unknown)
    if (errors.length === 1) throw errors[0]
    if (errors.length !== 0) throw new AggregateError(errors, 'Captured summary reads failed')
    const summaries = resolved.map(
      (result) =>
        (result as PromiseFulfilledResult<{ captured: CapturedBlock; prepared: PreparedBlockText }>)
          .value,
    )
    return Object.freeze({
      capture,
      surface: replayed,
      rawPrefix,
      sessionHeader,
      inheritedEventCount,
      projectionDefinitions,
      replayData: material.replayData,
      projectedMessages: folded.projectedMessages,
      controls,
      summaries: Object.freeze(summaries),
    })
  }

  /** Cold source for selected actual-call references or an adopted application before. This
   * public read owns its real Pin/close and never captures SQL or reserves another Ordered
   * ticket, so a first-pull position can borrow it without waiting for its own queue. The
   * application scope separately retains notifications; no ordinary hot reading calls this. */
  readCallInputMaterial(firstManagedRawBoundary: RawCut): Promise<CallInputMaterial> {
    this.assertAccepting()
    const { agent, binding } = this.options
    rawCut(firstManagedRawBoundary)
    const end = this.observed
    const minimumRead = this.readEnd
    const tail = Object.freeze([...this.tail])
    if (firstManagedRawBoundary > end)
      throw new Error('Application enrollment boundary exceeds its real raw prefix')
    const projectionDefinitions = captureProjectionDefinitions(
      agent.ctx.sessions.messageProjections,
    )
    const replayData = bindReplayData(agent.ctx.sessionData)
    const capture = Object.freeze({ firstManagedRawBoundary })
    const pin = binding.borrowInitializationSource()
    const actual = pin
      .run(async () =>
        Object.freeze({
          ...(await this.readPrefix(pin, end, minimumRead, tail)),
          projectionDefinitions,
          replayData,
          capture,
        }),
      )
      .finally(() => pin.release())
    this.track(actual)
    return actual
  }

  /** One actual archive operation, never a context measurement or bootstrap read. A search
   * caller acquires its corpus execution tail BEFORE entering here, so this synchronous cut
   * and short SQL reservation cannot be overtaken by another search of that same corpus.
   * The public Pin and existing Binding own all issued reads; returning a waiter cannot retire
   * them. Only source-stage failures fault this feed, not query/selection/consumer outcomes. */
  withArchiveSelection<T>(
    selection: ReadArchiveSelection['selection'],
    consume: (
      material: ArchiveMaterial,
      readPayloads: (input: ReadPayloads) => Promise<readonly PayloadValue[]>,
      signal: AbortSignal,
    ) => Promise<T>,
    callerSignal: AbortSignal,
  ): Promise<T> {
    this.assertAccepting()
    const { binding } = this.options
    binding.assertPublished()
    binding.ordered.assertOutsideExecution()
    const signal = AbortSignal.any([callerSignal, binding.signal])
    signal.throwIfAborted()
    // Product queries select a single committed SQL view; pending raw/Native is not their
    // prerequisite. The fixed synchronous tail can supply every already observable envelope.
    const request = prepareArchiveSelection({ rawEnd: null, selection })
    const minimumRead = this.readEnd
    const tail = Object.freeze([...this.tail])
    const pin = binding.borrowSource()
    const actual = pin
      .run(async () => {
        const selected = await binding.ordered.reserve(
          () => request,
          async (fixed) => {
            signal.throwIfAborted()
            try {
              return await binding.store.readArchiveSelection(fixed)
            } catch (cause: unknown) {
              if (
                cause === null ||
                typeof cause !== 'object' ||
                !('code' in cause) ||
                cause.code !== ARCHIVE_HASH_AMBIGUOUS
              )
                this.fail(cause, undefined)
              throw cause
            }
          },
        )
        signal.throwIfAborted()
        const blocks =
          selected.kind === 'fetch'
            ? selected.block === null
              ? []
              : [selected.block]
            : selected.blocks
        this.validateIndexedSelection(request.selection, blocks)
        let rawPrefix: readonly SessionEvent[] | undefined
        if (blocks.some((block) => block.sources.kind === 'raw')) {
          try {
            rawPrefix = (await this.readPrefix(pin, selected.rawEnd, minimumRead, tail)).rawPrefix
            validateArchiveOriginals(selected, rawPrefix)
          } catch (cause: unknown) {
            this.fail(cause, undefined)
            throw cause
          }
        }
        signal.throwIfAborted()
        return this.consumeArchiveSelection(
          { selection: selected, rawPrefix },
          blocks,
          pin,
          signal,
          consume,
        )
      })
      .finally(() => pin.release())
    this.retainSource(binding, actual)
    return actual
  }

  /** The capability and its issued reads belong only to this actual consume. Joining them
   * precedes the original Pin release even when the consumer does not await its own read. */
  private async consumeArchiveSelection<T>(
    material: ArchiveMaterial,
    blocks: readonly ArchiveBlock[],
    pin: SourcePin,
    signal: AbortSignal,
    consume: (
      material: ArchiveMaterial,
      readPayloads: (input: ReadPayloads) => Promise<readonly PayloadValue[]>,
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T> {
    const { binding } = this.options
    const allowed = new Set(
      blocks.flatMap((block) =>
        block.summary === null
          ? []
          : [
              block.summary.reducedPayloadId,
              block.summary.minimalPayloadId,
              ...(block.distilledPayloadId === undefined ? [] : [block.distilledPayloadId]),
            ],
      ),
    )
    const reads: Promise<readonly PayloadValue[]>[] = []
    let accepting = true
    // This capability is local to the actual consume call. Its only addresses are this
    // selection's immutable summary texts, not audits, arbitrary payloads or later current.
    const readPayloads = (input: ReadPayloads): Promise<readonly PayloadValue[]> => {
      if (!accepting) throw new Error('Archive payload read escaped its actual operation')
      signal.throwIfAborted()
      const fixed = preparePayloadRead(input)
      if (fixed.payloadIds.some((id) => !allowed.has(id)))
        throw new Error('Archive payload is outside its fixed summary selection')
      const read = pin.run(async () => {
        try {
          const values = await binding.store.readPayloads(fixed)
          if (
            values.some((value) => typeof value.value !== 'string' || !value.value.isWellFormed())
          )
            throw new Error('Archive summary lost its accepted text')
          return values
        } catch (cause: unknown) {
          this.fail(cause, undefined)
          throw cause
        }
      })
      reads.push(read)
      void read.catch(() => {}) // An unawaited consumer read is still joined and exposed below.
      return read
    }
    let outcome: { value: T } | { cause: unknown }
    try {
      outcome = {
        value: await consume(Object.freeze(material), readPayloads, signal),
      }
    } catch (cause: unknown) {
      outcome = { cause }
    } finally {
      accepting = false
      allowed.clear()
    }
    const completed = await Promise.allSettled(reads)
    reads.length = 0
    const errors = new Set<unknown>('cause' in outcome ? [outcome.cause] : [])
    for (const read of completed) if (read.status === 'rejected') errors.add(read.reason)
    if (errors.size === 1) throw [...errors][0]
    if (errors.size !== 0)
      throw new AggregateError([...errors], 'Archive consumer and source reads failed')
    if ('cause' in outcome) throw outcome.cause
    return outcome.value
  }

  /** Synchronous identity check before any body read; failure gates this same Binding's feed.
   * Sealed identities cannot disappear/change or become an ordinary Native cache miss. */
  private validateIndexedSelection(
    selection: ReadArchiveSelection['selection'],
    blocks: readonly ArchiveBlock[],
  ): void {
    if (selection.kind !== 'search') return
    const fixed = new Map(blocks.map((block) => [block.blockNumber, block]))
    for (const indexed of selection.indexed) {
      const block = fixed.get(indexed.blockNumber)
      if (
        block === undefined ||
        block.hash !== indexed.hash ||
        block.sealActivityId !== indexed.sealActivityId
      ) {
        const cause = new Error('Indexed block source identity changed within a Binding')
        this.fail(cause, undefined)
        throw cause
      }
    }
  }

  /** Fix the exact event/header at its notification. A real submitted begin Promise is uncertainty,
   * even when rejected; absence is accepted only because this execution never invoked begin. */
  captureStartFailure(
    event: SessionEvent,
    submission: () => Promise<CallStart> | undefined,
  ): (cause: unknown) => Promise<void> {
    const header = this.header
    if (header === undefined) throw new Error('Unassociated source has no real last request header')
    return async (cause) => {
      let submitted: Promise<CallStart> | undefined
      try {
        submitted = submission()
      } catch (source: unknown) {
        this.fail(source, event)
        throw source
      }
      if (submitted !== undefined) {
        this.fail(cause, event)
        throw cause
      }
      try {
        await this.options.binding.store.acceptRaw({
          kind: 'unassociated-settlement',
          event,
          requestHeader: header,
        })
      } catch (acceptance: unknown) {
        this.fail(acceptance, event)
        throw acceptance
      }
    }
  }

  /** The permanent sink supplies the sole exact current-call claim. Notification only reserves
   * sources; it never changes a committed DSH append into an uncommitted one after a local error. */
  observe(event: SessionEvent, claim: ForegroundRawClaim | undefined): void {
    try {
      this.eventScope.runInAsyncScope(() => this.observeEvent(event, claim))
    } catch (cause: unknown) {
      this.fail(cause, event)
    }
  }

  /** Stop admission, join own producers/accepted IO, then retire boundary metadata. Future
   * step/end and external tool bodies are SDK responsibilities, never a Binding release gate.
   * The sink keeps this exact feed until those already issued own operations really exit. */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    const done = Promise.withResolvers<void>()
    this.closing = done.promise
    void (async () => {
      const producers = await Promise.allSettled([...this.producers])
      const pending = await Promise.allSettled([...this.pending])
      const errors = new Set<unknown>()
      if (this.failure !== undefined) {
        errors.add(this.failure.cause)
        if (this.failure.notification !== undefined) errors.add(this.failure.notification.cause)
      }
      for (const result of [...producers, ...pending])
        if (result.status === 'rejected') errors.add(result.reason)
      try {
        this.disconnect()
      } catch (cause: unknown) {
        errors.add(cause)
      }
      try {
        this.eventScope.emitDestroy()
      } catch (cause: unknown) {
        errors.add(cause)
      }
      this.tail.length = 0
      this.header = undefined
      this.bootstrapStep = undefined
      const step = this.activeStep
      this.activeStep = undefined
      if (errors.size === 0) {
        step?.done.resolve()
        return
      }
      const cause =
        errors.size === 1
          ? [...errors][0]
          : new AggregateError([...errors], 'Session source drain failed')
      step?.done.reject(cause)
      throw cause
    })().then(done.resolve, done.reject)
    return done.promise
  }

  private observeEvent(event: SessionEvent, claim: ForegroundRawClaim | undefined): void {
    const step = this.activeStep
    // Already fixed reads own their own tail slice. Unmanaged gap traffic must not accumulate
    // behind one old read while detach is waiting for that operation's real exit.
    if (this.closing !== undefined && this.producers.size === 0) return
    if (event.seq !== this.observed)
      this.fail(new Error('Session source feed is not contiguous'), event)
    // This is the actual last observed envelope, never a fill/replay or accepted SQL frontier.
    // A failed prefix remains gated; its real terminal can still prove that issued work exited.
    this.observed = event.seq + 1
    this.tail.push(event)
    for (const tail of this.applicationTails) tail.push(event)
    if (event.type === 'request/header') this.header = event
    const terminal = this.observeStepTerminal(event, step)
    const preceding = this.acceptedRaw
    let accepted: Promise<unknown>
    try {
      if (this.failure !== undefined) accepted = Promise.reject(this.failure.cause)
      else if (readShutterReplacement(event) !== undefined)
        accepted = this.options.replacement(event, preceding)
      else if (isReplacementSurfaceEvent(event))
        accepted = preceding.then(() =>
          this.options.binding.ordered.reserve(
            () => event,
            (fixed) => this.options.binding.store.acceptRaw({ kind: 'ordinary', event: fixed }),
          ),
        )
      else if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
        if (claim?.kind === 'linked') accepted = claim.accept(preceding)
        else {
          const header = this.header
          if (step === undefined || header === undefined || claim?.kind !== 'unclaimed')
            throw new Error('Unclaimed settlement has no proved no-start step/header source')
          accepted = preceding
            .then(() => claim.settlement)
            .then((source) => {
              if (
                source.event !== event ||
                source.start.turn !== step.turn ||
                source.start.step !== step.step
              )
                throw new Error('Unclaimed SDK source moved outside its admitted actual step')
              return this.options.binding.ordered.captureCurrent(() =>
                this.options.binding.store.acceptRaw({
                  kind: 'unassociated-settlement',
                  event,
                  requestHeader: header,
                }),
              )
            })
        }
      } else
        accepted = preceding.then(() =>
          this.options.binding.ordered.reserve(
            () => event,
            (fixed) => this.options.binding.store.acceptRaw({ kind: 'ordinary', event: fixed }),
          ),
        )
    } catch (cause: unknown) {
      this.fail(cause, event)
      accepted = Promise.reject(cause)
    }
    this.acceptedRaw = accepted.then(() => undefined)
    void this.acceptedRaw.catch(() => undefined)
    this.track(accepted, event)
    if (terminal !== undefined) {
      this.activeStep = undefined
      void accepted.then(() => {
        if (this.failure === undefined) terminal.done.resolve()
        else terminal.done.reject(this.failure.cause)
      }, terminal.done.reject)
    }
  }

  /** Synchronous live/bootstrap step geometry, before the same notification reserves raw.
   * Only the original captured step can own its terminal; inherited metadata grants no source. */
  private observeStepTerminal(
    event: SessionEvent,
    step: AdmittedStep | undefined,
  ): AdmittedStep | undefined {
    if (event.type === 'step/start') {
      if (
        step === undefined ||
        step.start !== undefined ||
        event.data.turn !== step.turn ||
        event.data.step !== step.step
      )
        throw new Error('Actual step has no exact admitted source')
      step.start = event
    }
    let terminal: AdmittedStep | undefined
    if (event.type === 'step/end') {
      if (
        step === undefined &&
        this.bootstrapStep !== undefined &&
        event.data.turn === this.bootstrapStep.data.turn &&
        event.data.step === this.bootstrapStep.data.step
      ) {
        // Consume only this captured metadata pair. Its ordinary SQL acceptance below owns
        // that write; no CallStart/AdmittedStep/never-settling actual is fabricated.
        this.bootstrapStep = undefined
      } else {
        if (
          step === undefined ||
          step.start === undefined ||
          event.data.turn !== step.turn ||
          event.data.step !== step.step
        )
          throw new Error('Actual step end has no matching source start')
        terminal = step
      }
    } else if (event.type === 'turn/end' && step !== undefined && event.data.turn === step.turn) {
      terminal = step
      if (step.start !== undefined)
        this.fail(new Error('Turn ended without its admitted step end'), event)
    } else if (
      event.type === 'turn/end' &&
      this.bootstrapStep !== undefined &&
      event.data.turn === this.bootstrapStep.data.turn
    ) {
      throw new Error('Turn ended without its captured metadata step end')
    }
    return terminal
  }

  /** Actual source errors gate future work and remain on their original Promise; notification
   * callbacks are contained because the DSH append already happened. Only the current fault budget is kept. */
  private track(promise: Promise<unknown>, event?: SessionEvent): void {
    this.pending.add(promise)
    void promise.then(
      () => this.pending.delete(promise),
      (cause) => {
        this.pending.delete(promise)
        this.fail(cause, event)
      },
    )
  }

  private fail(cause: unknown, event: SessionEvent | undefined): void {
    if (this.failure !== undefined) return
    this.failure = { cause, event }
    try {
      this.options.onFailure(cause, event)
    } catch (notification: unknown) {
      this.failure.notification = { cause: notification }
    }
  }

  private assertAccepting(): void {
    if (this.failure !== undefined) throw this.failure.cause
    if (this.closing !== undefined) throw new Error('Session source intake is not accepting')
    this.options.binding.assertCurrent()
    this.options.sink.assertTarget(this.options.agent, this.options.binding)
  }

  /** One real public read/close per operation, clipped before any await; no private/deprecated history. */
  private async readPrefix(
    pin: SourcePin,
    rawEnd: number,
    minimumRead: number,
    tail: readonly SessionEvent[],
  ): Promise<Pick<FixedSessionSource, 'rawPrefix' | 'sessionHeader' | 'inheritedEventCount'>> {
    // A committed archive view can precede a newer reference read or unaccepted SDK raw.
    // Bound both proofs before IO; mergePrefix still rejects gaps/divergent overlaps within
    // this exact requested prefix, and the live read frontier only advances on a real read.
    const minimum = Math.min(minimumRead, rawEnd)
    const fixedTail = tail.filter((event) => event.seq < rawEnd)
    const handle = await this.options.persistence.open(this.options.agent.id, 'read')
    let failure: { cause: unknown } | undefined
    try {
      const sessionHeader = freezeOwned(structuredClone(handle.header))
      const inheritedEventCount = handle.inheritedEventCount
      if (handle.id !== this.options.agent.id || sessionHeader.id !== handle.id)
        throw new Error('Public source handle belongs to another Session')
      if (
        !Number.isSafeInteger(inheritedEventCount) ||
        inheritedEventCount < 0 ||
        inheritedEventCount > rawEnd ||
        (!sessionHeader.isSeeded && inheritedEventCount !== 0)
      )
        throw new Error('Public source handle has an invalid inherited prefix')
      const read = await handle.read(0, rawEnd)
      if (read.events.length < minimum)
        throw new Error('Public source read lost its previously proved prefix')
      const prefix = mergePrefix(read, fixedTail, rawEnd)
      if (read.events.length > this.readEnd) {
        this.readEnd = read.events.length
        this.tail = this.tail.filter((event) => event.seq >= this.readEnd)
      }
      return Object.freeze({ rawPrefix: prefix, sessionHeader, inheritedEventCount })
    } catch (cause: unknown) {
      failure = { cause }
      throw cause
    } finally {
      // The exact Pin joins one actual close for this handle, including shutdown/reentry.
      // A rejected public close remains an unproven Binding resource, never a returned FD.
      try {
        await pin.closeReadHandle(handle)
      } catch (cleanup: unknown) {
        if (failure !== undefined)
          throw new AggregateError(
            [failure.cause, cleanup],
            'Source read and handle close failed',
            { cause: failure.cause },
          )
        throw cleanup
      }
    }
  }
}
