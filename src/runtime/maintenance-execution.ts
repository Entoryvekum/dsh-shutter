import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApplicationDriver } from './application-driver.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { captureRequestControls } from '../call/request-controls.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import { MaintenanceRunner } from '../maintenance/maintenance-runner.js'
import type { MaintenanceCallSettings } from '../maintenance/maintenance-runner.js'
import { MaintenanceTaskFailure } from '../maintenance/maintenance-task-failure.js'
import { MaintenanceTaskStopped } from '../maintenance/maintenance-task-stop.js'
import { observeMaintenance } from '../maintenance/maintenance-events.js'
import type { MaintenanceErrorRequest } from '../maintenance/maintenance-events.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import { readRuntimePrice } from './runtime-prices.js'
import type { RuntimePrices } from './runtime-prices.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { rawCut } from '../storage/primitives.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type { SummarySelection } from '../storage/accounting/context-types.js'
import type {
  BeginSummaryBatch,
  DecisionTaskStart,
  DecisionCompletion,
  MaintenanceInstruction,
  PendingApplications,
} from '../storage/maintenance/maintenance-types.js'
import { RuntimeExecutionSlots } from './execution-slots.js'
import type { MaintenanceRecoveryOwner } from './execution-slots.js'
import type { RuntimeRequestControls } from './request-controls.js'

export interface MaintenanceExecutionOptions {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
  readonly intake: SessionSourceIntake
  readonly application: ApplicationDriver
  readonly slots: RuntimeExecutionSlots
  readonly controls: RuntimeRequestControls
  readonly prices: RuntimePrices
  readonly tolerance: RolloverTolerance
  readonly firstManaged: RawCut
  readonly onFailure: (cause: unknown) => void
}

/** Maintenance business execution borrows the one live slot owner. SQL owns tasks, mode,
 * authorization and receipt facts; this object owns only current intent/cancellation actors. */
export class MaintenanceExecution {
  private maintenanceStop = new AbortController()
  private forceNextRequest = false
  private activeSeal: ActivityId | undefined
  private readonly queued: { batch: SummarySelection; controls: FixedSourceRequestControls }[] = []
  private readonly unanswered = new Set<MaintenanceErrorRequest>()
  private readonly agent: Agent
  private readonly binding: Binding<SessionStore>
  private readonly meter: ContextMeter
  private readonly intake: SessionSourceIntake
  private readonly application: ApplicationDriver
  private readonly slots: RuntimeExecutionSlots
  private readonly controls: RuntimeRequestControls
  private readonly prices: RuntimePrices
  private readonly tolerance: RolloverTolerance
  private readonly firstManaged: RawCut
  private readonly fail: (cause: unknown) => void

  constructor(options: MaintenanceExecutionOptions) {
    this.agent = options.agent
    this.binding = options.binding
    this.meter = options.meter
    this.intake = options.intake
    this.application = options.application
    this.slots = options.slots
    this.controls = options.controls
    this.prices = options.prices
    this.tolerance = options.tolerance
    this.firstManaged = options.firstManaged
    this.fail = options.onFailure
  }

  get signal(): AbortSignal {
    return this.maintenanceStop.signal
  }

  get awaitingChoice(): boolean {
    return this.unanswered.size !== 0
  }

  /** Track the actual concurrent prompts, independent of which UI answers them.
   * Each waiter retires only its own request, even on cancellation. */
  private async askForChoice(
    reference: NonNullable<MaintenanceErrorRequest['reference']>,
    failure: MaintenanceTaskFailure,
    signal: AbortSignal,
  ) {
    const request = { session: this.agent.session, reference, cause: failure.cause, signal }
    this.unanswered.add(request)
    try {
      return await this.agent.ctx.waterfall('shutter/maintenance-error', request, async () => {
        throw failure
      })
    } finally {
      this.unanswered.delete(request)
    }
  }

  /** One coalesced user intent. No IO or completion is represented by this boolean. */
  requestRollover(): boolean {
    this.binding.assertCurrent()
    return this.retainForceIntent()
  }

  /** Only the next genuine request consumes this intent; an empty/stopped I may retain it. */
  takeForceIntent(): boolean {
    const force = this.forceNextRequest
    this.forceNextRequest = false
    return force
  }

  /** A cancelled wait can return its intent only while maintenance is still enabled.
   * A committed silence also revokes intents held by in-flight foreground work. */
  retainForceIntent(): boolean {
    if (this.signal.aborted) return false
    this.forceNextRequest = true
    return true
  }

  /** Rebuild transient admission from the last committed instruction before publication. */
  async restoreMode(): Promise<void> {
    const mode = await this.binding.ordered.captureCurrent(() =>
      this.binding.store.readMaintenanceMode(),
    )
    if (mode.mode === 'silenced') this.acceptedSilence(mode.instruction)
  }

  /** A committed resume, rather than this actor replacement, grants future admission. */
  acceptedResume(): void {
    this.maintenanceStop = new AbortController()
  }

  /** Accepted hard exhaustion stops only that BG computation; pending Driver authority remains. */
  stopBackground(reason: unknown): void {
    this.slots.background?.cancellation.abort(reason)
  }

  /** Only a real currently active step/start supplies turn/step together;
   * never synthesize a lifecycle position from independently latest scalar values. */
  private applicationPosition(source: CallInputMaterial): {
    readonly turn: number
    readonly step: number
  } {
    const event = source.rawPrefix.findLast(
      (event) => event.type === 'step/start' || event.type === 'step/end',
    )
    if (event?.type !== 'step/start') throw new Error('Application requires a real active step')
    return Object.freeze({ turn: event.data.turn, step: event.data.step })
  }

  /** Apply permanent pending through the sole Driver using this one source/tail. There is
   * no second read, new authorization or current-price veto on already issued authority. */
  async applyPending(
    at: (cut: RawCut) => CallInputMaterial,
    pending: PendingApplications,
    newOperationSignal: AbortSignal | undefined,
  ): Promise<void> {
    const { binding, agent } = this
    for (const decisionActivityId of new Set(
      pending.applications.map((application) => application.decisionActivityId),
    )) {
      binding.signal.throwIfAborted()
      if (newOperationSignal?.aborted) return // No new Driver action is issued; existing facts remain pending.
      const position = this.applicationPosition(at(rawCut(agent.session.seq)))
      // Existing d/a/m is permanent authority, independent of today's model price. These
      // actual controls are encoding inputs only; a NEW model invocation validates price.
      const controls = this.controls.ordinary(
        {
          loggedHeader: agent.session.requestHeader(),
          loggedToolHistory: agent.session.toolHistory(),
        },
        agent.model.current(),
      )
      await this.application.run(
        this.intake,
        controls,
        decisionActivityId,
        position,
        at,
        newOperationSignal,
      )
    }
  }

  /** A returned authorization precedes the existing Driver's independent before/carrier/
   * checkpoint/receipt/after. The original task input never becomes an adopted before. */
  async runDecision(
    task: DecisionTaskStart,
    original: FixedSessionSource,
    controls: FixedSourceRequestControls,
    at: (cut: RawCut) => CallInputMaterial,
    execution: Promise<unknown>,
    signal: AbortSignal,
    resumesActivityId?: ActivityId,
  ): Promise<MaintenanceTaskFailure | undefined> {
    const { binding, agent, meter } = this
    const mode = await binding.ordered.captureCurrent(() => binding.store.readMaintenanceMode())
    if (
      resumesActivityId !== undefined &&
      (mode.mode !== 'silenced' || mode.instruction?.activityId !== resumesActivityId)
    ) {
      throw new Error('Decision retry lost its fixed silence')
    }
    if (mode.mode === 'silenced' && resumesActivityId === undefined) return
    binding.signal.throwIfAborted()
    if (signal.aborted) {
      if (task.force) this.retainForceIntent()
      return
    }
    const route = Object.freeze({ provider: controls.provider!, model: controls.model! })
    const price = readRuntimePrice(this.prices, route)
    if (price === undefined) throw new Error('Admitted decision lost its actual route price')
    if (this.slots.foreground !== undefined) {
      throw new Error('Decision has no exclusive real foreground slot')
    }
    const runner = new MaintenanceRunner({
      effortMapping: this.intake.effortMapping,
      ctx: agent.ctx,
      binding,
      meter,
      sourceAt: at,
      readLiveReferences: () => this.slots.liveReferences(),
    })
    this.slots.claimForeground(runner, execution)
    let completed: Awaited<ReturnType<MaintenanceRunner['runDecision']>> | undefined
    let failure: MaintenanceTaskFailure | undefined
    try {
      completed = await observeMaintenance(
        agent.ctx,
        {
          session: agent.session,
          reference: { kind: 'decision', taskStartActivityId: task.taskStartActivityId },
        },
        () =>
          runner.runDecision(
            task.taskStartActivityId,
            original,
            {
              route,
              price,
              controls: captureRequestControls({ ...controls, purpose: 'compaction' }),
            },
            this.tolerance.lower,
            signal,
          ),
        (result) => result !== null,
      )
    } catch (cause: unknown) {
      if (
        !binding.signal.aborted &&
        cause instanceof MaintenanceTaskStopped &&
        cause.taskStartActivityId === task.taskStartActivityId &&
        cause.signal === signal
      ) {
        if (task.force) this.retainForceIntent()
        return
      }
      if (!(cause instanceof MaintenanceTaskFailure)) throw cause
      if (resumesActivityId !== undefined) throw cause
      if (this.slots.check !== execution) {
        throw new Error('Decision failure lost its real outer foreground execution')
      }
      failure = cause
    } finally {
      this.slots.retireForeground(runner)
    }
    if (failure !== undefined) return this.recoverDecision(task, failure, signal)
    if (completed === undefined) throw new Error('Decision result is missing')
    if (completed === null) {
      if (task.force) this.retainForceIntent()
      return // A real dependency changed; no decision/authorization was accepted.
    }
    await this.applyAuthorizedDecision(completed, controls, at, signal, resumesActivityId)
  }

  /** Only accepted permanent authorization reaches Driver. Its own checkpoint/receipt/before
   * facts remain separate from model completion and from the comparison's transient result. */
  private async applyAuthorizedDecision(
    completed: DecisionCompletion,
    controls: FixedSourceRequestControls,
    at: (cut: RawCut) => CallInputMaterial,
    signal: AbortSignal,
    resumesActivityId: ActivityId | undefined,
  ): Promise<void> {
    const { agent } = this
    if (completed.authorizedBlockNumbers.length !== 0) {
      const source = at(rawCut(agent.session.seq))
      const position =
        resumesActivityId === undefined ? this.controls.position : this.applicationPosition(source)
      if (
        position === undefined ||
        (resumesActivityId === undefined &&
          !source.rawPrefix.some(
            (event) =>
              event.type === 'step/start' &&
              event.data.turn === position.turn &&
              event.data.step === position.step,
          ))
      ) {
        throw new Error('Authorized application lacks its actual whole step position')
      }
      await this.application.run(
        this.intake,
        controls,
        completed.decisionActivityId,
        position,
        at,
        resumesActivityId === undefined ? signal : undefined,
      )
    }
  }

  /** This is only the model-error interaction waiter. All Runner/SDK/billing actuals have
   * already exited; IO or observer failures retain their independent original causes. */
  private async recoverDecision(
    task: DecisionTaskStart,
    failure: MaintenanceTaskFailure,
    signal: AbortSignal,
  ): Promise<MaintenanceTaskFailure | undefined> {
    const { binding } = this
    binding.signal.throwIfAborted()
    if (signal.aborted) throw failure
    let choice: unknown
    try {
      choice = await this.askForChoice(
        { kind: 'decision', taskStartActivityId: task.taskStartActivityId },
        failure,
        signal,
      )
    } catch (cause: unknown) {
      if (!binding.signal.aborted && signal.aborted && cause === signal.reason) {
        if (task.force) this.retainForceIntent()
        return
      }
      if (cause === failure) throw cause
      throw new AggregateError(
        [...new Set([failure.cause, ...failure.secondary, cause])],
        'Decision model failure and error recovery failed',
        { cause: failure.cause },
      )
    }
    binding.signal.throwIfAborted()
    if (signal.aborted) {
      if (task.force) this.retainForceIntent()
      return
    }
    if (choice === 'silence') {
      await this.commitSilence(task.taskStartActivityId, failure)
      return
    }
    if (choice !== 'retry') throw new TypeError('Unknown maintenance error choice')
    return failure // The owning source exits before the next round fixes its new I.
  }

  /** Transient ownership only. The next check after a restart derives every unaccepted
   * batch anew from the sealed prefix, without treating reservations as summary results. */
  get reservedSeal(): ActivityId | undefined {
    return this.queued.at(-1)?.batch.sourceEndActivityId ?? this.activeSeal
  }

  /** Called once per fixed request, outside Ordered. Only the immediate start can borrow
   * this request's source. Queued work retains the selected controls and seal IDs only. */
  enqueueSummaries(
    batches: readonly SummarySelection[],
    controls: FixedSourceRequestControls,
    at: ((cut: RawCut) => CallInputMaterial) | undefined,
  ): void {
    for (const batch of batches) {
      if (!this.slots.background) this.startSummary(batch, controls, at)
      else this.queued.push({ batch, controls })
    }
  }

  /** Advance only after the previous actual (including source cleanup) has settled.
   * Cancellation, silence or failure relinquishes the unstarted suffix to the next
   * eligible check. No database completion is inferred from retiring the live slot. */
  private finishSummary(actual: Promise<void>, advance: boolean): void {
    this.slots.retireBackground(actual)
    this.slots.retireBackgroundInteraction(actual)
    this.activeSeal = undefined
    if (!advance || this.binding.signal.aborted || this.signal.aborted) {
      this.queued.length = 0
      return
    }
    const next = this.queued.shift()
    if (next) this.startSummary(next.batch, next.controls)
  }

  /** Register this BG actual before source/model IO. Borrowed at() is read synchronously
   * by the loader; its own SSI scope retains every later notification through actual exit. */
  startSummary(
    selected: SummarySelection | Extract<BeginSummaryBatch, { kind: 'retry' }>,
    controls: FixedSourceRequestControls,
    sourceAt?: (cut: RawCut) => CallInputMaterial,
    recovery?: MaintenanceRecoveryOwner,
  ): Promise<void> {
    if (this.slots.background !== undefined) {
      throw new Error('A second background preparation cannot be admitted')
    }
    const { binding, agent } = this
    const stop = this.maintenanceStop
    const route = Object.freeze({ provider: controls.provider!, model: controls.model! })
    const cancellation = new AbortController()
    const price = readRuntimePrice(this.prices, route)
    if (price === undefined) {
      throw new Error('Admitted preparation lost its explicit scheduling route price')
    }
    const call = Object.freeze({
      route,
      price,
      controls: captureRequestControls({ ...controls, purpose: 'compaction' }),
    })
    const begin: BeginSummaryBatch =
      'kind' in selected
        ? selected
        : {
            kind: 'fresh',
            sourceEndActivityId: selected.sourceEndActivityId!,
            basisActivityId: selected.context.basisActivityId,
            instruction:
              'Prepare the selected sealed context blocks according to the complete JSON records protocol.',
            blockNumbers: selected.blockNumbers,
          }
    let completed = false
    const actual = binding.run(async () => {
      await this.intake.withApplicationSource(
        async () =>
          sourceAt === undefined
            ? this.intake.readCallInputMaterial(this.firstManaged)
            : sourceAt(rawCut(agent.session.seq)),
        async (_initial, at, bindingSignal) => {
          const signal = AbortSignal.any([
            bindingSignal,
            cancellation.signal,
            ...(recovery === undefined ? [stop.signal] : [recovery.signal]),
          ])
          const selected = await this.beginSummary(begin, signal, recovery)
          if (selected.kind === 'skipped') return
          const task = selected.task
          completed = await this.runSummaryCalls(
            task.batchStartActivityId,
            call,
            signal,
            at,
            actual,
            recovery,
          )
        },
      )
    })
    const background = { actual, cancellation, owner: undefined }
    this.slots.claimBackground(background)
    this.activeSeal = begin.kind === 'fresh' ? begin.sourceEndActivityId : undefined
    this.intake.retainSource(binding, actual)
    void actual.then(
      () => {
        try {
          this.finishSummary(actual, completed && !cancellation.signal.aborted)
        } catch (cause) {
          this.fail(cause)
        }
      },
      (cause) => {
        // Retire this live slot even when its caller still owns the original model failure.
        this.finishSummary(actual, false)
        if (cause instanceof MaintenanceTaskFailure) agent.ctx.logger.error(cause)
        else this.fail(cause)
      },
    )
    return actual
  }

  /** Same Ordered ticket and checks as the original begin. A null retry is writer-proved
   * no missing result or a clean unissued boundary; it never fabricates a completion. */
  private beginSummary(
    begin: BeginSummaryBatch,
    signal: AbortSignal,
    recovery: MaintenanceRecoveryOwner | undefined,
  ) {
    return this.binding.ordered.captureCurrent(async () => {
      this.binding.signal.throwIfAborted()
      if (signal.aborted) return { kind: 'skipped' as const }
      // A queued batch can enter between adoption of a hard-limit reading and delivery
      // of the background abort. Check the committed limit on the same ticket as begin.
      const { maintenance: mode, quality } = await this.binding.store.readOverview()
      if (quality.firstExhaustion !== null) return { kind: 'skipped' as const }
      if (
        recovery !== undefined &&
        (mode.mode !== 'silenced' || mode.instruction?.activityId !== recovery.resumesActivityId)
      ) {
        throw new Error('Summary retry lost its fixed silence')
      }
      this.binding.signal.throwIfAborted()
      if (signal.aborted) return { kind: 'skipped' as const }
      if (mode.mode === 'silenced' && recovery === undefined) return { kind: 'skipped' as const }
      const task = await this.binding.store.beginSummaryBatch(begin)
      if (task === null) {
        if (begin.kind === 'retry') return { kind: 'skipped' as const }
        throw new Error('A fresh preparation did not create its actual selected task')
      }
      return { kind: 'started' as const, task }
    })
  }

  /** Every retry remains in the same actual/source scope; only a genuine new task changes
   * taskStart. Runner/Sender own their exact model cleanup and late billing before return. */
  private async runSummaryCalls(
    initialTask: ActivityId,
    call: MaintenanceCallSettings,
    signal: AbortSignal,
    at: (cut: RawCut) => CallInputMaterial,
    actual: Promise<void>,
    recovery: MaintenanceRecoveryOwner | undefined,
  ): Promise<boolean> {
    const { agent, binding, meter } = this
    let taskStart = initialTask
    for (;;) {
      const runner = new MaintenanceRunner({
        effortMapping: this.intake.effortMapping,
        ctx: agent.ctx,
        binding,
        meter,
        sourceAt: at,
        readLiveReferences: () => this.slots.liveReferences(),
      })
      const background = this.slots.background
      if (background?.actual !== actual) {
        throw new Error('Preparation lost its exact background execution')
      }
      background.owner = runner
      try {
        await observeMaintenance(
          agent.ctx,
          {
            session: agent.session,
            reference: { kind: 'summary', taskStartActivityId: taskStart },
          },
          () => runner.runSummary(taskStart, call, signal),
        )
        return true
      } catch (cause: unknown) {
        if (
          !binding.signal.aborted &&
          cause instanceof MaintenanceTaskStopped &&
          cause.taskStartActivityId === taskStart &&
          cause.signal === signal
        )
          return false
        if (!(cause instanceof MaintenanceTaskFailure)) throw cause
        if (recovery !== undefined) throw cause
        binding.signal.throwIfAborted()
        if (signal.aborted) throw cause
        this.slots.enterBackgroundInteraction(actual)
        const retried = await this.retryFailedSummary(taskStart, cause, signal)
        if (retried === undefined) return false
        taskStart = retried
      } finally {
        if (this.slots.background?.owner === runner) this.slots.background.owner = undefined
      }
    }
  }

  /** Only the UI waiter is cancelled here. SQL/Native/source failures never enter the
   * reason-equality branch; retry issuance rechecks the actor inside the actual queue. */
  private async retryFailedSummary(
    failedTask: ActivityId,
    failure: MaintenanceTaskFailure,
    signal: AbortSignal,
  ): Promise<ActivityId | undefined> {
    const { binding } = this
    let choice: unknown
    try {
      choice = await this.askForChoice(
        { kind: 'summary', taskStartActivityId: failedTask },
        failure,
        signal,
      )
    } catch (cause: unknown) {
      if (!binding.signal.aborted && signal.aborted && cause === signal.reason) return
      if (cause === failure) throw cause
      throw new AggregateError(
        [...new Set([failure.cause, ...failure.secondary, cause])],
        'Maintenance model failure and error recovery failed',
        { cause: failure.cause },
      )
    }
    binding.signal.throwIfAborted()
    if (signal.aborted) return
    if (choice === 'silence') {
      await this.commitSilence(failedTask, failure)
      return
    }
    if (choice !== 'retry') throw new TypeError('Unknown maintenance error choice')
    const retried = await binding.ordered.captureCurrent(() => {
      binding.signal.throwIfAborted()
      if (signal.aborted) return null
      return binding.store.beginSummaryBatch({
        kind: 'retry',
        retryOfBatchStartActivityId: failedTask,
      })
    })
    if (retried === null) return
    const task = retried.batchStartActivityId
    const mode = await binding.ordered.captureCurrent(() => binding.store.readMaintenanceMode())
    if (mode.mode === 'silenced' || task === failedTask) return
    return task
  }

  /** Checkpoint then the sole instruction TX makes silence effective. Only after commit
   * is this maintenance actor stopped; Binding and already-issued writes remain owned. */
  private async commitSilence(
    taskStartActivityId: ActivityId,
    failure: MaintenanceTaskFailure,
  ): Promise<void> {
    const { agent, binding } = this
    if (!(await agent.ctx.sessions.flush(agent.session)))
      throw new Error('Silence has no real source checkpoint')
    const instruction = await binding.ordered.captureCurrent(async () => {
      const mode = await binding.store.readMaintenanceMode()
      if (mode.mode === 'silenced') return mode.instruction
      return binding.store.acceptSilence({
        referenceTaskStartActivityId: taskStartActivityId,
        reason: {
          message: failure.cause instanceof Error ? failure.cause.message : String(failure.cause),
        },
      })
    })
    this.acceptedSilence(instruction)
  }

  /** The durable instruction owns this transition. Repeated abort and clearing are idempotent. */
  private acceptedSilence(instruction: MaintenanceInstruction | null): void {
    if (instruction?.kind !== 'silence')
      throw new Error('Silenced maintenance lost its actual instruction')
    this.forceNextRequest = false
    this.maintenanceStop.abort(
      new Error('Maintenance stopped by the committed silence', { cause: instruction }),
    )
  }
}
