import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { isContextExhausted } from '../economics/context-quality.js'
import { summaryBatches } from './summary-batches.js'
import { waitForExecution } from './execution.js'
import { MaintenanceTaskFailure } from '../maintenance/maintenance-task-failure.js'
import type { MaintenanceRetryResult } from '../maintenance/maintenance-events.js'
import {
  createRequestControlOverrides,
  parseRequestControlOverrides,
  captureMeterControls,
  nativeRequestControls,
} from '../call/request-controls.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import { publicShutterMessages } from '../source/shutter-context-projection.js'
import type {
  MaintenanceInstruction,
  MaintenanceTaskPreparation,
} from '../storage/maintenance/maintenance-types.js'
import type { Overview } from '../storage/reads/overview.js'
import type { Binding, SessionRuntimeReaders } from '../storage/core/owner.js'
import { rawCut } from '../storage/primitives.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type { SessionStore } from '../storage/session-store.js'
import type { RuntimeCallAccounting } from './call-accounting.js'
import type { RuntimeExecutionSlots, MaintenanceRecoveryOwner } from './execution-slots.js'
import type { MaintenanceExecution } from './maintenance-execution.js'
import type { RuntimeOrdinaryReadings } from './ordinary-readings.js'
import type { PrecheckCoordinator } from './precheck-coordinator.js'
import { RuntimeRoutePriceUnavailable } from './request-controls.js'
import type { RuntimeRequestControls } from './request-controls.js'
import type { RuntimeSourceWindow } from './source-window.js'

type Silence = Extract<MaintenanceInstruction, { kind: 'silence' }>
type RetryAdmission =
  | { readonly kind: 'accepted'; readonly silence: Silence }
  | { readonly kind: 'rejected'; readonly cause: TypeError }
type RequestCheck = 'ordinary' | 'decision-retry'
type RetryCompletion =
  | {
      readonly kind: 'completed'
      readonly check: RequestCheck
      readonly result: MaintenanceRetryResult
    }
  | Extract<RetryAdmission, { kind: 'rejected' }>

/** One real transient intent: admission is a short validated registration; result may await
 * a future foreground request. Neither Promise itself proves a successful resume fact. */
export interface MaintenanceRetryRegistration {
  readonly accepted: Promise<void>
  readonly result: Promise<MaintenanceRetryResult>
}

export interface ManualRecoveryOptions {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly readers: SessionRuntimeReaders
  readonly intake: SessionSourceIntake
  readonly slots: RuntimeExecutionSlots
  readonly maintenance: MaintenanceExecution
  readonly precheck: PrecheckCoordinator
  readonly accounting: RuntimeCallAccounting
  readonly ordinary: RuntimeOrdinaryReadings
  readonly controls: RuntimeRequestControls
  readonly sourceWindow: RuntimeSourceWindow
  readonly firstManaged: RawCut
  readonly onFailure: (cause: unknown) => void
}

/** One request consumes a manual intent under its already admitted foreground lane.
 * Its exact BG child survives global-slot retirement until joined before source/lane return. */
export class ManualMaintenanceRecovery {
  private current:
    | {
        readonly actual: Promise<RetryCompletion>
        readonly registration: MaintenanceRetryRegistration
      }
    | undefined
  private requested:
    | {
        readonly result: PromiseWithResolvers<MaintenanceRetryResult>
        readonly silence: Promise<RetryAdmission>
        readonly registration: MaintenanceRetryRegistration
      }
    | undefined
  private failureMessage: string | null = null
  private readonly agent: Agent
  private readonly binding: Binding<SessionStore>
  private readonly readers: SessionRuntimeReaders
  private readonly intake: SessionSourceIntake
  private readonly slots: RuntimeExecutionSlots
  private readonly maintenance: MaintenanceExecution
  private readonly precheck: PrecheckCoordinator
  private readonly accounting: RuntimeCallAccounting
  private readonly ordinary: RuntimeOrdinaryReadings
  private readonly controls: RuntimeRequestControls
  private readonly sourceWindow: RuntimeSourceWindow
  private readonly firstManaged: RawCut
  private readonly fail: (cause: unknown) => void

  constructor(options: ManualRecoveryOptions) {
    this.agent = options.agent
    this.binding = options.binding
    this.readers = options.readers
    this.intake = options.intake
    this.slots = options.slots
    this.maintenance = options.maintenance
    this.precheck = options.precheck
    this.accounting = options.accounting
    this.ordinary = options.ordinary
    this.controls = options.controls
    this.sourceWindow = options.sourceWindow
    this.firstManaged = options.firstManaged
    this.fail = options.onFailure
    // An idle intent owns no IO/lane and cannot keep Binding alive awaiting a future request.
    // Disposal retires only this transient intent; the original silence remains durable.
    this.binding.addCleanup(() => {
      const pending = this.requested
      this.requested = undefined
      this.failureMessage = null
      pending?.result.reject(this.binding.signal.reason)
      this.changed()
    })
  }

  /** Pure view of the still-unconsumed transient intent. */
  get waitingForRequest(): boolean {
    return this.requested !== undefined
  }

  get actual() {
    return this.current?.actual
  }
  get active(): boolean {
    return this.current !== undefined || this.requested !== undefined
  }
  get failure(): string | null {
    return this.failureMessage
  }

  /** Register a single transient recovery intent. Validation owns its short SQL read;
   * waiting for a future real request owns no Binding actual or foreground lane. Cancellation
   * of one caller retires only that waiter; no resume fact is accepted by this method. */
  retry(signal?: AbortSignal): Promise<MaintenanceRetryResult> {
    signal?.throwIfAborted()
    const result = this.request().result
    return signal === undefined ? result : waitForExecution(result, signal)
  }

  /** Single owner for public result callers and UI registration callers. Repeated requests
   * share the exact registered intent; validation failure never creates a resume fact. */
  request(): MaintenanceRetryRegistration {
    const { binding } = this
    binding.assertPublished()
    let registration = this.current?.registration ?? this.requested?.registration
    if (registration === undefined) {
      const result = Promise.withResolvers<MaintenanceRetryResult>()
      const silence = binding.run<RetryAdmission>(() =>
        binding.ordered.captureCurrent(async () => {
          const mode = await binding.store.readMaintenanceMode()
          if (mode.mode !== 'silenced')
            return {
              kind: 'rejected',
              cause: new TypeError('Maintenance retry requires the current explicit silence'),
            }
          if (mode.instruction?.kind !== 'silence')
            throw new Error('Silenced maintenance lost its actual instruction')
          return { kind: 'accepted', silence: mode.instruction }
        }),
      )
      registration = {
        accepted: silence.then((admission) => {
          if (admission.kind === 'rejected') throw admission.cause
          // Validation may return after actual detach retired the intent. Its old SQL row
          // cannot acknowledge registration into a Binding that has already stopped.
          binding.assertPublished()
          this.failureMessage = null
          this.changed()
        }),
        result: result.promise,
      }
      // Either channel may have no waiter. Its original Promise still exposes the same
      // error; the owner forwards admission errors and actual results through their channel.
      void registration.accepted.catch(() => {})
      void registration.result.catch(() => {})
      const pending = { result, silence, registration }
      this.requested = pending
      const rejectUnconsumed = (cause: unknown) => {
        if (this.requested === pending) {
          this.requested = undefined
          result.reject(cause)
          this.changed()
        }
      }
      void silence.then((admission) => {
        if (admission.kind === 'rejected') rejectUnconsumed(admission.cause)
      }, rejectUnconsumed)
      this.changed()
    }
    return registration
  }

  /** The caller already owns the real admitted step/lane. Take the intent once at request
   * entry. A decision retry uses the request's own scheduling pass. A summary
   * retry restores the frozen batch before the ordinary scheduling pass. */
  runRequested(requestSignal: AbortSignal): Promise<RequestCheck> {
    const pending = this.requested
    if (pending === undefined) return Promise.resolve('ordinary')
    this.requested = undefined
    const actual = this.binding.run<RetryCompletion>(async () => {
      const admission = await pending.silence
      // An invalid UI intent rejects only its caller. SQL/Binding failures still reject
      // this actual and the foreground request; they are never classified by error type.
      if (admission.kind === 'rejected') return admission
      requestSignal.throwIfAborted()
      return this.resume(admission.silence, AbortSignal.any([requestSignal, this.binding.signal]))
    })
    this.current = { actual, registration: pending.registration }
    this.intake.retainSource(this.binding, actual)
    const retire = () => {
      if (this.current?.actual === actual) this.current = undefined
      this.changed()
    }
    void actual.then(
      (completion) => {
        if (completion.kind === 'rejected') pending.result.reject(completion.cause)
        else {
          this.failureMessage =
            completion.result.status === 'failed' ? completion.result.message : null
          pending.result.resolve(completion.result)
        }
        retire()
      },
      (cause: unknown) => {
        pending.result.reject(cause)
        retire()
      },
    )
    // Intent and execution are different live observations. Notify only after the same
    // actual/source and its retirement handlers are owned; no resume fact is implied.
    this.changed()
    return actual.then((completion) =>
      completion.kind === 'completed' ? completion.check : 'ordinary',
    )
  }

  /** Projection of this same live reader occurrence, not a new state machine or generation. */
  private changed(): void {
    if (this.binding.readRuntime() === this.readers) {
      this.agent.ctx.emit('shutter/maintenance-state-changed', this.agent.session)
    }
  }

  private async waitPreviousCheck(actual: Promise<unknown>): Promise<void> {
    try {
      await actual
    } catch (cause: unknown) {
      if (this.binding.signal.aborted || !(cause instanceof MaintenanceTaskFailure)) throw cause
    }
  }

  /** Only the task named by the committed silence grants a retry. Old task
   * inputs identify the failed kind, never today's decision candidates. */
  private async resume(silence: Silence, signal: AbortSignal): Promise<RetryCompletion> {
    const { binding, agent } = this
    const recovery: MaintenanceRecoveryOwner = {
      resumesActivityId: silence.activityId,
      signal,
    }
    let check: RequestCheck = 'ordinary'
    try {
      const background = this.slots.background
      if (background !== undefined) await background.actual
      const previous = this.slots.check
      if (previous !== undefined) await this.waitPreviousCheck(previous)
      signal.throwIfAborted()
      const taskStartActivityId = silence.referenceTaskStartActivityId
      const task =
        taskStartActivityId === null
          ? undefined
          : await binding.ordered.captureCurrent(() =>
              binding.store.readMaintenanceTaskPreparation({ taskStartActivityId }),
            )
      const before = await binding.ordered.captureCurrent(() => binding.store.readOverview())
      if (task?.purpose === 'decision' && before.quality.firstExhaustion === null)
        check = 'decision-retry'
      const result = await this.intake.withApplicationSource(
        () => this.intake.readCallInputMaterial(this.firstManaged),
        (_source, at) => this.advance(silence, before, at, recovery, task, signal),
      )
      return { kind: 'completed', check, result }
    } catch (cause: unknown) {
      if (cause instanceof MaintenanceTaskFailure) {
        agent.ctx.logger.error(cause)
        return {
          kind: 'completed',
          check,
          result: {
            status: 'failed',
            message: cause.cause instanceof Error ? cause.cause.message : String(cause.cause),
          },
        }
      }
      if (
        !(signal.aborted && cause === signal.reason) &&
        !(cause instanceof RuntimeRoutePriceUnavailable)
      )
        this.fail(cause)
      throw cause
    }
  }

  private async advance(
    silence: Silence,
    before: Overview,
    at: (cut: RawCut) => CallInputMaterial,
    recovery: MaintenanceRecoveryOwner,
    task: MaintenanceTaskPreparation | undefined,
    signal: AbortSignal,
  ): Promise<MaintenanceRetryResult> {
    signal.throwIfAborted()
    await this.applyPending(at, signal)
    await this.accounting.completePendingCalls(at)
    if (before.quality.firstExhaustion !== null) return { status: 'exhausted' }
    const controls = this.controls.manual()
    const current = await this.acceptCurrent(controls, signal)
    if (current === 'exhausted') return { status: 'exhausted' }
    if (task?.purpose === 'summary') {
      signal.throwIfAborted()
      await this.maintenance.startSummary(
        { kind: 'retry', retryOfBatchStartActivityId: task.taskStartActivityId },
        controls,
        at,
        recovery,
      )
    }
    if (current !== null) {
      const targets = await this.binding.ordered.captureCurrent(() =>
        this.binding.store.readPrecheckTargets({
          purpose: 'batches',
          contextMeasurementActivityId: current,
        }),
      )
      if (targets.purpose !== 'batches') throw new Error('Recovery lost its historical targets')
      const batches = summaryBatches(targets, signal, (missing) =>
        this.ordinary.measureRecoveryVolume(missing, at(missing.rawEnd), signal),
      )
      for await (const batch of batches) {
        signal.throwIfAborted()
        await this.maintenance.startSummary(batch, controls, at, recovery)
      }
    }
    signal.throwIfAborted()
    if (task?.purpose === 'decision') {
      // The active request has already settled the boundary. Re-evaluate current
      // candidates once, without resurrecting a force intent or chasing progress.
      await this.precheck.precheck(signal, recovery, at)
      signal.throwIfAborted()
      await this.applyPending(at, signal)
      const current = await this.binding.ordered.captureCurrent(() =>
        this.binding.store.readOverview(),
      )
      if (current.quality.firstExhaustion !== null) return { status: 'exhausted' }
    }
    await this.commitResume(silence, signal)
    this.maintenance.acceptedResume()
    return { status: 'resumed' }
  }

  /** Existing authorization is applied once without re-pricing/re-authorizing it today. */
  private async applyPending(
    at: (cut: RawCut) => CallInputMaterial,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = await this.binding.ordered.captureCurrent(() =>
      this.binding.store.readPendingApplications({ decisionActivityId: null }),
    )
    await this.maintenance.applyPending(at, pending, signal)
  }

  /** Fix current ordinary I/H before ANY paid task; the previous mI may exclude the last
   * appended user input. No-input is absence of input, never an invented zero baseline. */
  private acceptCurrent(
    controls: FixedSourceRequestControls,
    signal: AbortSignal,
  ): Promise<ActivityId | null | 'exhausted'> {
    const { agent, binding } = this
    const surface = this.sourceWindow.projectionSources.capturePublic(agent.session)
    const rawEnd = rawCut(surface.rawEnd)
    const historical = {
      loggedHeader: agent.session.requestHeader(),
      loggedToolHistory: agent.session.toolHistory(),
    }
    const logged = this.intake.fixContextControls(controls, historical)
    const native = nativeRequestControls(captureMeterControls(logged))
    const overrides = createRequestControlOverrides(logged)
    const captured = this.intake.captureContext(rawEnd, [])
    return (async () => {
      const capture = await captured
      if (capture.quality.firstExhaustion !== null) return 'exhausted'
      if (publicShutterMessages(surface, capture.firstManagedRawBoundary).length === 0) return null
      const [reading, clock, accepted] = await this.ordinary.accept(
        capture,
        surface,
        native,
        overrides,
        signal,
      )
      this.sourceWindow.trimOriginals(capture, clock)
      return isContextExhausted(
        reading.inputTokens,
        parseRequestControlOverrides(reading.controlOverrides)?.tokenCorrection,
      )
        ? 'exhausted'
        : accepted.contextMeasurementActivityId
    })()
  }

  /** Checkpoint then the sole resume TX referencing this original silence. No new mode
   * becomes effective merely because a model, reader or helper returned successfully. */
  private async commitResume(silence: Silence, signal: AbortSignal): Promise<void> {
    const { agent, binding } = this
    signal.throwIfAborted()
    if (!(await agent.ctx.sessions.flush(agent.session))) {
      throw new Error('Maintenance resume has no actual source checkpoint')
    }
    await binding.ordered.captureCurrent(async () => {
      signal.throwIfAborted()
      const mode = await binding.store.readMaintenanceMode()
      if (mode.mode !== 'silenced' || mode.instruction?.activityId !== silence.activityId) {
        throw new Error('Maintenance resume lost its fixed original silence')
      }
      const pending = await binding.store.readPendingApplications({ decisionActivityId: null })
      if (pending.applications.length !== 0) {
        throw new Error('Maintenance resume has an unapplied real authorization')
      }
      await binding.store.acceptResume({ resumesActivityId: silence.activityId, reason: null })
    })
  }
}
