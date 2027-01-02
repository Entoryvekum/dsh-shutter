import { observeDeletions } from './session-deletion.js'
import { subagentSeed } from './subagent-fork.js'
import type { SubagentSeed } from './subagent-fork.js'
import { bindReplayData } from '../source/session-source-material.js'
import type { EffortMapping } from '../call/reasoning-effort.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContextMeter } from '../measurement/context-meter.js'
import { CONTEXT_METER_SIGNATURE } from '../measurement/context-meter.js'
import type { SearchIndex } from '../retrieval/search-index.js'
import { isAdmissionInput, canAwaitFirstInput } from './session-admission.js'
import { captureProjectionDefinitions, mergePrefix } from '../source/session-source-intake.js'
import { readShutterReplacement } from '../source/replacement-carrier.js'
import { ExecutionOwner, waitForExecution } from './execution.js'
import { ManagedSessionRuntime } from './managed-session-runtime.js'
import { readRuntimePrice } from './runtime-prices.js'
import {
  readContextWindowRejection,
  RuntimeContextWindowUnavailable,
} from './model-context-window.js'
import type { RuntimePrices } from './runtime-prices.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import { shutterSystemPrompt } from '../authored-prompts.js'
import { registerRetrievalTools } from '../retrieval/retrieval-tools.js'
import { fixRequestControlSource } from '../call/request-controls.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import type { SessionInitializationRead } from '../storage/reconstruction/session-initialization-types.js'
import type { SessionSourceEntry } from '../source/session-source-intake.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import {
  withOfflineSessionReader,
  SESSION_SOURCE_NOT_READY,
} from '../storage/core/offline-session-read.js'
import {
  openSessionInitializationRead,
  initializeSessionStorage,
  type InitializedStorage,
} from '../storage/reconstruction/session-initialization.js'
import type { Binding, OwnerCoordinator, SessionRuntimeReaders } from '../storage/core/owner.js'
import { findStorageOwnerForAgent } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { assertManagedOriginalHistory } from '../storage/maintenance/original-block-position.js'
import { assertManagedRequestBoundaries } from '../source/managed-history-validation.js'
import { prepareBlockPage, prepareBlockSelector } from '../storage/reads/reads.js'
import { prepareArchiveSelection } from '../storage/reads/archive.js'
import { prepareSummaryTaskSelection } from '../storage/reads/summary-task-reads.js'
import { prepareDecisionTaskSelection } from '../storage/reads/decision-task-reads.js'
import { prepareCallDetailSelection } from '../storage/reads/call-detail-reads.js'
import { blockNumber, rawCut } from '../storage/primitives.js'
import type { InitialRoute, StoreCommit } from '../storage/core/store-types.js'
import type { RawCut } from '../storage/primitives.js'
import type { MaintenanceRetryResult } from '../maintenance/maintenance-events.js'
import {
  forkSessionTarget,
  openForkTargetValidation,
} from '../storage/reconstruction/session-target-factory.js'
import type {
  ForkAgentOptions,
  ForkTargetSetup,
  SessionTargetHandoff,
} from '../storage/reconstruction/session-target-contract.js'
import type { SessionFileSource } from '../storage/core/files.js'
import { collectOnlineReconstructionSource } from '../storage/reconstruction/reconstruction-collector.js'
import type { CollectedReconstructionSource } from '../storage/reconstruction/reconstruction-collector.js'
import { collectOfflineReconstructionSource } from '../storage/reconstruction/offline-reconstruction-collector.js'
import { readOriginalForkSeed } from '../storage/reconstruction/fork-seed-source.js'
import type { RawRef } from '../storage/core/source-types.js'
import type { StorageRoot } from '../storage/primitives.js'
import './runtime-read-notices.js'

export type AdmissionStatus =
  | { readonly kind: 'pending'; readonly enabled: boolean }
  | { readonly kind: 'enrolling' }
  | { readonly kind: 'managed' }
  | { readonly kind: 'ordinary' }

/** Public product reads are by logical id; the actual reader is captured before the first await.
 * No resource/queue/file capabilities, old Block views or reconstruction buffers are public. */
export interface ShutterService {
  requestRollover(session: Session): void
  retryMaintenance(sessionId: string, signal?: AbortSignal): Promise<MaintenanceRetryResult>
  forkAgent(
    ownerCtx: Context,
    sourceSessionId: string,
    messageSeq: number,
    options: ForkAgentOptions,
    signal?: AbortSignal,
  ): Promise<Agent>
  readOverview(
    sessionId: string,
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readOverview']>
  readBlocks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readBlocks']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readBlocks']>
  readBlock(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readBlock']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readBlock']>
  readArchiveSelection(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readArchiveSelection']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readArchiveSelection']>
  readSummaryTasks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readSummaryTasks']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readSummaryTasks']>
  readDecisionTasks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readDecisionTasks']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readDecisionTasks']>
  readCallDetails(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readCallDetails']>[0],
    signal?: AbortSignal,
  ): ReturnType<SessionRuntimeReaders['readCallDetails']>
  readAdmissionStatus(session: Session): AdmissionStatus | undefined
  setAdmissionEnabled(session: Session, enabled: boolean): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    shutter: ShutterService
  }
}

interface SessionOccurrence {
  readonly registrationRawEnd: RawCut
  /** Only notifications not yet transferred to the actual SSI; released after its handoff. */
  readonly tail: SessionEvent[]
  readonly stopping: AbortController
  admission: 'unknown' | 'pending' | 'enrolling' | 'managed' | 'ordinary'
  firstInputId?: string
  seed?: SubagentSeed
  /** Only the synchronous first-input decision, before its asynchronous eligibility read. */
  freshRoutes?: readonly InitialRoute[] | null
  admissionRoute?: { readonly provider: string; readonly model: string }
  /** Exact declaration only while DSH is announcing this newly created Agent. */
  creationWindow?: { provider: string; model: string; rejection: string | undefined }
  qualification?: Promise<void>
  previousSchema?: true
  admissionRejection?: string
  /** Only this plugin's actual idle claim; never inferred from the public idle status. */
  initializationOwnsIdle?: true
  initialization?: Promise<void>
  runtime?: ManagedSessionRuntime
  binding?: Binding<SessionStore>
  management?: () => Promise<void>
  failure?: { readonly cause: unknown }
  /** Exact in-flight SDK invocation only; setup/announcement share the original initialize. */
  factory?: SessionTargetHandoff
  /** Repeated clicks coalesce in this occurrence until its actual Runtime is published. */
  rolloverRequested?: true
}

function notReady(): Error {
  return Object.assign(new Error('Live Session has no healthy published Shutter reader'), {
    code: SESSION_SOURCE_NOT_READY,
  })
}
function id(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || !value.isWellFormed())
    throw new TypeError('Session id must be nonempty well-formed text')
}

/** Real startup hooks and finite execution ownership. Durable enrollment, task and accounting
 * truth lives only in SessionStore. This map retains current live occurrences/IO, never Block[]
 * or a fork/restoration state, and service publication does not imply any session is healthy. */
export class ShutterStartup implements ShutterService {
  readonly release: () => Promise<void>
  private readonly records = new Map<Session, SessionOccurrence>()
  /** Explicit false choices belong to this plugin instance and logical session ID, not an
   * SDK occurrence. Reopening that empty ID retains intent; a new plugin defaults to true. */
  private readonly disabledAdmissions = new Set<string>()
  private readonly offlineReads = new Map<
    Promise<unknown>,
    { sessionId: string; stop: AbortController }
  >()
  private readonly executions = new ExecutionOwner()
  private readonly stopping = new AbortController()
  private closing: Promise<void> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly meter: ContextMeter,
    private readonly search: SearchIndex,
    private readonly storageRoot: string,
    private readonly prices: RuntimePrices,
    private readonly tolerance: RolloverTolerance,
    private readonly effortMapping?: EffortMapping,
  ) {
    // Install all observation/gates synchronously before enumeration or the first public IO.
    const listeners = [
      ...this.installAdmissionHooks(),
      ...this.installExecutionHooks(),
      ...observeDeletions(ctx, storageRoot, this.executions, this.stopping.signal, (id) =>
        this.retireOfflineReads(id, this.stopping.signal),
      ),
      ctx.on('session/disposed', (session) => {
        const record = this.records.get(session)
        if (record === undefined) return
        this.records.delete(session) // Stop this occurrence synchronously; actual work keeps its references.
        this.executions
          .track(this.closeOccurrence(record))
          .catch((cause) => ctx.logger.error(cause))
      }),
    ]
    this.release = ctx.effect(
      () => async () => {
        try {
          await this.dispose()
        } finally {
          for (const stop of listeners.reverse()) await stop()
        }
      },
      'shutter.actual-startup()',
    )
  }

  /** Register the original admission observers synchronously; the constructor owns their disposers. */
  private installAdmissionHooks() {
    const ctx = this.ctx
    return [
      ctx.on('session/created', (session) => {
        this.observe(session)
      }),
      ctx.on('session/event', (session, event) => {
        const record = this.records.get(session)
        if (record === undefined)
          throw new Error('Session notification preceded its real startup occurrence')
        if (record.runtime === undefined && record.admission !== 'ordinary') {
          if (
            event.seq < record.registrationRawEnd ||
            (record.tail.at(-1)?.seq !== undefined && event.seq !== record.tail.at(-1)!.seq + 1)
          )
            throw new Error('Initialization notification tail is not contiguous')
          record.tail.push(event)
        }
        if (record.admission !== 'pending' && record.admission !== 'unknown') return
        if (
          record.admission === 'pending' &&
          !canAwaitFirstInput([event], record.registrationRawEnd)
        ) {
          // DSH already committed a conversation before pre-step. This occurrence cannot
          // insert start1 ahead of it or acquire management on a later inbox notification.
          record.admission = 'ordinary'
          record.tail.length = 0
          this.ctx.emit('shutter/maintenance-state-changed', session)
        } else if (isAdmissionInput(event)) {
          record.firstInputId ??= event.data.inserted[0]!.id
          const agent = ctx.agents.get(session.id)
          // Before our creation listener, DSH's factory owns idle and will await
          // that listener. Existing-source initialization owns its explicit claim.
          if (
            agent !== undefined &&
            (record.admission !== 'unknown' || record.initializationOwnsIdle === true)
          )
            this.admit(agent, record)
        }
      }),
      ctx.on('agent/created', async ({ agent, source, signal }) => {
        const record = this.observe(agent.session)
        if (record.factory !== undefined) {
          if (record.factory.agent !== agent)
            throw new Error('Factory announcement has a different actual invocation')
          // SDK calls this only after its setup fulfilled. Join that original work if it
          // is still finishing, never the outer factory that is awaiting this announcement.
          await record.initialization
          return
        }
        // Setup may enqueue the first input before registry publication. The observed
        // input identity makes admit idempotent; install its contributions before creation returns.
        record.initializationOwnsIdle = true
        try {
          this.admit(agent, record)
          await record.qualification
          await this.initialize(
            agent,
            record,
            null,
            signal,
            undefined,
            source === 'startup' || source === 'resume',
          )
          await this.prepareCreationWindow(agent, record, signal)
          // A first input can arrive during the original public read or metadata lookup.
          // Join its qualification before DSH captures the first step's declarations.
          await record.qualification
        } finally {
          delete record.initializationOwnsIdle
        }
      }),
    ]
  }

  /** Preserve execution-hook registration order and return the same transient listener ownership. */
  private installExecutionHooks() {
    const ctx = this.ctx
    return [
      ctx.on('agent/pre-step', async ({ agent, turn, step, signal, modelSelection }, next) => {
        const selection = fixRequestControlSource(modelSelection)
        const record = this.observe(agent.session)
        if (record.factory !== undefined) await waitForExecution(record.factory.actual, signal)
        if (record.admission === 'pending') this.admit(agent, record)
        if (record.qualification !== undefined) await waitForExecution(record.qualification, signal)
        if (record.initialization !== undefined)
          await waitForExecution(record.initialization, signal)
        if (record.admission === 'ordinary') return next()
        const runtime = this.requireRuntime(agent, record)
        const rejection = await readContextWindowRejection(ctx, selection, signal)
        if (rejection !== undefined) throw new RuntimeContextWindowUnavailable(rejection)
        const release = await runtime.enterStep(signal)
        let admitted = false
        try {
          const decision = await next()
          if (decision.kind === 'reject') return decision
          const start = decision.messages.length === 0 ? undefined : await runtime.firstBlockStart()
          const retired = runtime.admitStep(turn, step, selection)
          admitted = true // Accepted terminal metadata or own detach retires this transient lane.
          void retired.then(release, release)
          // DSH commits the real global system first, then this independent start and the unchanged
          // inputs. Do not append start/checkpoint here or wait for those future events.
          return start === undefined
            ? decision
            : { ...decision, messages: [start, ...decision.messages] }
        } finally {
          if (!admitted) release()
        }
      }),
      ctx.on('agent/request', async ({ agent, signal }, next) => {
        const record = this.records.get(agent.session)
        if (record?.admission === 'ordinary') return next()
        const runtime = this.requireRuntime(agent, record)
        const check = await runtime.prepareBoundary(signal)
        // Each request fixes one scheduling input before the configuration waterfall.
        // A decision retry has already done so under the original silence.
        const precheck = check === 'ordinary' ? runtime.precheck(signal) : undefined
        const config = Promise.resolve().then(next)
        const results = await Promise.allSettled([precheck, config])
        const errors = [
          ...new Set(
            results.flatMap((value) =>
              value.status === 'rejected' ? [value.reason as unknown] : [],
            ),
          ),
        ]
        if (errors.length === 1) throw errors[0]
        if (errors.length !== 0)
          throw new AggregateError(errors, 'Ordinary precheck and request configuration failed')
        signal.throwIfAborted()
        const selected = results[1]
        if (selected.status !== 'fulfilled')
          throw new Error('Request configuration result was lost')
        return selected.value
      }),
      ctx.on('llm/stream', (options, next) => {
        if (!isAgentLoopRequest(options)) return next()
        const agent = ctx.agents.get(SessionId(options.sessionId!))
        const record = agent === undefined ? undefined : this.records.get(agent.session)
        if (record?.admission === 'ordinary') return next()
        if (agent === undefined) throw new Error('LOOP stream has no current Agent')
        return this.requireRuntime(agent, record).stream(options, next)
      }),
    ]
  }

  /** Actual internal lookup only. UI watches and by-ID methods use this SAME reader occurrence. */
  readRuntime(sessionId: string): SessionRuntimeReaders | undefined {
    id(sessionId)
    const agent = this.ctx.agents.get(SessionId(sessionId))
    if (agent === undefined) return undefined
    return this.records.get(agent.session)?.binding?.readRuntime()
  }

  /** Internal observation only. Durable mode is SQL; retryActive reads the original current
   * Runtime's transient intent/execution, never a second cache or a caller waiter. */
  readExecutionStatus(session: Session):
    | {
        readonly failure: { readonly cause: unknown } | null
        readonly previousSchema?: true
        readonly retryActive: boolean
        readonly retryWaitingForRequest: boolean
        readonly retryFailure: string | null
      }
    | undefined {
    const record = this.records.get(session)
    return record === undefined
      ? undefined
      : {
          failure: record.failure ?? null,
          ...(record.previousSchema && { previousSchema: true as const }),
          retryActive: record.runtime === undefined ? false : record.runtime.retryActive,
          retryWaitingForRequest:
            record.runtime === undefined ? false : record.runtime.retryWaitingForRequest,
          retryFailure: record.runtime?.retryFailure ?? null,
        }
  }

  readAdmissionStatus(session: Session): AdmissionStatus | undefined {
    const record = this.records.get(session)
    if (record === undefined) return undefined
    return record.admission === 'unknown'
      ? undefined
      : record.admission === 'pending'
        ? { kind: 'pending', enabled: !this.disabledAdmissions.has(session.id) }
        : { kind: record.admission }
  }

  /** Pure transient intent. Repeated requests coalesce; no enrollment, Native, SQL, model
   * or recovery is started by a click. Ordinary conversations never acquire management. */
  requestRollover(session: Session): void {
    this.stopping.signal.throwIfAborted()
    const record = this.records.get(session)
    if (record === undefined) throw notReady()
    record.stopping.signal.throwIfAborted()
    if (record.failure !== undefined) throw record.failure.cause
    const agent = this.ctx.agents.get(session.id)
    if (
      agent?.session !== session ||
      record.admission === 'ordinary' ||
      (record.admission !== 'pending' && record.binding === undefined)
    )
      throw notReady()
    agent.ctx.fiber.assertActive()
    record.binding?.assertCurrent()
    const runtime = record.runtime
    if (runtime !== undefined && record.binding?.readRuntime() === runtime.readers) {
      if (!runtime.requestRollover()) throw new TypeError('静默期间不能登记手动压缩')
    } else record.rolloverRequested = true
  }

  /** UI and /compact admit only a published occurrence. Serialize the durable state read
   * with acceptance and recheck live ownership before coalescing the transient intent. */
  async requestUserRollover(session: Session, signal: AbortSignal): Promise<string | undefined> {
    const record = this.records.get(session)
    const binding = record?.binding
    const runtime = record?.runtime
    const unavailable = '手动压缩需要正在运行的受管会话'
    if (!binding || !runtime || binding.readRuntime() !== runtime.readers) return unavailable
    return binding.ordered.captureCurrent(async () => {
      const { quality, maintenance } = await binding.store.readOverview()
      signal.throwIfAborted()
      if (binding.readRuntime() !== runtime.readers) return unavailable
      if (quality.firstExhaustion !== null) return '上下文管理已触顶，不能登记手动压缩'
      if (runtime.retryActive || runtime.awaitingMaintenanceChoice)
        return '请先处理当前维护错误或等待恢复完成'
      if (maintenance.mode === 'silenced') return '静默期间不能登记手动压缩'
      this.requestRollover(session)
      return undefined
    })
  }

  /** Capture the exact published generation before its first await. Runtime owns its actual
   * recovery; this signal affects only its caller waiter, never that recovery's lifetime. */
  retryMaintenance(sessionId: string, signal?: AbortSignal): Promise<MaintenanceRetryResult> {
    this.stopping.signal.throwIfAborted()
    id(sessionId)
    const agent = this.ctx.agents.get(SessionId(sessionId))
    if (agent === undefined) throw notReady()
    const record = this.records.get(agent.session)
    const runtime = this.requireRuntime(agent, record)
    record!.binding!.assertPublished()
    return runtime.retryMaintenance(signal)
  }

  /** Internal UI registration, not an added SDK/public ShutterService method. Both paths
   * reach the identical Manual owner; the UI never validates a second guessed silence. */
  requestMaintenanceRetry(sessionId: string) {
    this.stopping.signal.throwIfAborted()
    id(sessionId)
    const agent = this.ctx.agents.get(SessionId(sessionId))
    if (agent === undefined) throw notReady()
    return this.requireRuntime(agent, this.records.get(agent.session)).requestMaintenanceRetry()
  }

  /** One actual invocation, registered before any source/file IO. Fork cancellation returns
   * only after this invocation's own resource/guard cleanup, not an independent waiter race. */
  forkAgent(
    ownerCtx: Context,
    sourceSessionId: string,
    messageSeq: number,
    options: ForkAgentOptions,
    signal?: AbortSignal,
  ): Promise<Agent> {
    return this.forkTarget(ownerCtx, sourceSessionId, messageSeq, options, undefined, signal)
  }

  /** UI forks retain the source's public DSH metadata and preset composition while using
   * the same guarded fork construction as the Shutter service entry. */
  forkForUI(
    ownerCtx: Context,
    sourceSessionId: string,
    messageSeq: number,
    options: ForkAgentOptions,
    setup?: ForkTargetSetup,
    signal?: AbortSignal,
  ): Promise<Agent> {
    return this.forkTarget(
      ownerCtx,
      sourceSessionId,
      messageSeq,
      options,
      setup,
      signal,
      (handle) => {
        // Only this UI-created handle belongs to Shutter. The SDK's original
        // disposer is idempotent and scoped to this exact Agent occurrence.
        const { agent } = handle
        agent.ctx.on('workspace/session-stop', async ({ sessionIds }) => {
          if (sessionIds.includes(agent.id)) await handle.dispose()
        })
      },
    )
  }

  private forkTarget(
    ownerCtx: Context,
    sourceSessionId: string,
    messageSeq: number,
    options: ForkAgentOptions,
    setup?: ForkTargetSetup,
    signal?: AbortSignal,
    takeHandle?: (handle: import('@deepseek-ai/dsh-agent').AgentHandle) => void,
  ): Promise<Agent> {
    this.stopping.signal.throwIfAborted()
    const cancellation =
      signal === undefined ? this.stopping.signal : AbortSignal.any([this.stopping.signal, signal])
    const actual = this.executions.track(
      forkSessionTarget(
        ownerCtx,
        this,
        {
          runtimeCtx: this.ctx,
          storageRoot: this.storageRoot,
          meterSignature: CONTEXT_METER_SIGNATURE,
          prices: this.prices,
          sourceSessionId,
          messageSeq,
          options,
          ...(setup === undefined ? {} : { setup }),
          ...(takeHandle === undefined ? {} : { takeHandle }),
        },
        cancellation,
      ),
    )
    return actual
  }

  /** Capture the current published source once. A known live Session without its published
   * Binding is not an offline miss, including the Session announcement before Agent.enter. */
  collectForkSource(
    sourceSessionId: string,
    rawEnd: RawCut,
    signal?: AbortSignal,
  ): Promise<CollectedReconstructionSource> {
    this.stopping.signal.throwIfAborted()
    id(sourceSessionId)
    const agent = this.ctx.agents.get(SessionId(sourceSessionId))
    if (agent !== undefined) {
      const binding = this.records.get(agent.session)?.binding
      if (binding === undefined) return Promise.reject(notReady())
      binding.assertPublished()
      return collectOnlineReconstructionSource(
        binding,
        { mode: 'child', rawEnd, initialRoutes: null },
        signal,
      )
    }
    return this.readOffline(sourceSessionId, signal, (cancellation) =>
      collectOfflineReconstructionSource(
        this.ctx,
        {
          storageRoot: this.storageRoot,
          sessionId: SessionId(sourceSessionId),
          meterSignature: CONTEXT_METER_SIGNATURE,
        },
        { mode: 'child', rawEnd, initialRoutes: null },
        cancellation,
      ),
    )
  }

  /** Complete targets recover their original seed through current source protection only;
   * this does not capture a new parent S or depend on its current SQL business state. */
  readForkSeed(
    canonicalRoot: StorageRoot,
    sourceSessionId: string,
    rawEnd: RawCut,
    refs: readonly RawRef[],
    signal: AbortSignal,
  ): Promise<readonly SessionEvent[]> {
    this.stopping.signal.throwIfAborted()
    const agent = this.ctx.agents.get(SessionId(sourceSessionId))
    const binding = agent === undefined ? null : this.records.get(agent.session)?.binding
    if (binding === undefined) return Promise.reject(notReady())
    const source = { canonicalRoot, sessionId: sourceSessionId, rawEnd, refs }
    if (binding !== null) return readOriginalForkSeed(this.ctx, binding, source, signal)
    return this.readOffline(sourceSessionId, signal, (cancellation) =>
      readOriginalForkSeed(this.ctx, null, source, cancellation),
    )
  }

  /** Setup already transferred this actual guard to the precise SDK Agent Owner. Only this
   * invocation may join the record; this is initialization, never a ready/publication flag. */
  initializeFactoryAgent(agent: Agent, handoff: SessionTargetHandoff): Promise<void> {
    this.stopping.signal.throwIfAborted()
    const record = this.observe(agent.session)
    record.stopping.signal.throwIfAborted()
    if (record.failure !== undefined) throw record.failure.cause
    const owner = findStorageOwnerForAgent(agent)
    if (
      owner === undefined ||
      handoff.agent !== agent ||
      handoff.guard.paths.sessionId !== agent.id ||
      owner.canonicalRoot !== handoff.guard.paths.canonicalRoot ||
      handoff.target.target.identity.sessionId !== agent.id ||
      (record.factory !== undefined && record.factory !== handoff) ||
      (record.factory === undefined && record.runtime !== undefined)
    ) {
      throw new Error('Factory initialization has a different actual Agent, Owner or invocation')
    }
    record.factory = handoff // Same object joins setup and created; no completed handoff is cached.
    return this.initialize(agent, record, null, handoff.signal)
  }

  /** The existing external Agent keeps its SDK owner. Only the exact newly installed file
   * Owner and complete target authorize this initialization; ordinary admission is not reset.
   * Return this operation's real Binding so a late failed handoff can retire only that claim. */
  async initializeExistingTarget(
    agent: Agent,
    owner: OwnerCoordinator,
    target: SessionFileSource,
    signal: AbortSignal,
  ): Promise<Binding<SessionStore>> {
    this.stopping.signal.throwIfAborted()
    signal.throwIfAborted()
    owner.assertOpen()
    const record = this.observe(agent.session)
    record.stopping.signal.throwIfAborted()
    if (record.failure !== undefined) throw record.failure.cause
    if (
      findStorageOwnerForAgent(agent) !== owner ||
      owner.agent !== agent ||
      this.ctx.agents.get(agent.id) !== agent ||
      owner.persistenceIdentity !== this.ctx.sessionPersistence.identity ||
      target.target.identity.sessionId !== agent.id ||
      record.factory !== undefined ||
      record.runtime !== undefined ||
      record.binding !== undefined
    ) {
      throw new Error(
        'Existing target attachment differs from its actual Agent/Owner or occupied occurrence',
      )
    }
    await this.initialize(agent, record, null, signal, target)
    // initialize mutated this exact record across await; widen TS's earlier "undefined"
    // property narrowing, without looking up a possibly newer occurrence by session id.
    const binding = (record as SessionOccurrence).binding
    if (binding === undefined)
      throw new Error('Existing target attachment lost its actual initialized Binding')
    return binding
  }

  /** The sole caller is this invocation's post-SDK success exit. A late callback cannot
   * republish a successor Binding after this exact in-flight reference was consumed. */
  publishFactoryAgent(agent: Agent, handoff: SessionTargetHandoff): void {
    const record = this.records.get(agent.session)
    if (record?.factory !== handoff || handoff.agent !== agent)
      throw new Error('Factory publication does not own this occurrence')
    this.publishInitialized(agent, record)
    delete record.factory
  }
  /** Plugin-memory pre-input assignment only. Set/delete of the logical ID makes repeated
   * explicit values idempotent, without retaining an old Session or writing admission facts. */
  setAdmissionEnabled(session: Session, enabled: boolean): void {
    if (typeof enabled !== 'boolean') throw new TypeError('Admission choice must be boolean')
    const record = this.records.get(session)
    if (record?.admission !== 'pending')
      throw new TypeError('Only an empty pending occurrence can change admission')
    const previous = !this.disabledAdmissions.has(session.id)
    if (enabled) this.disabledAdmissions.delete(session.id)
    else this.disabledAdmissions.add(session.id)
    // Explicit assignment is idempotent. Notify current live observers only after an
    // actual intent change; a notification never starts enrollment or proves completion.
    if (previous !== enabled) this.ctx.emit('shutter/maintenance-state-changed', session)
  }

  readOverview(sessionId: string, signal?: AbortSignal) {
    return this.product(
      sessionId,
      (reader) => reader.readOverview(signal),
      (reader) => reader.readOverview(),
      signal,
    )
  }
  readBlocks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readBlocks']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareBlockPage(input)
    return this.product(
      sessionId,
      (reader) => reader.readBlocks(fixed, signal),
      (reader) => reader.readBlocks(fixed),
      signal,
    )
  }
  readBlock(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readBlock']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareBlockSelector(input)
    return this.product(
      sessionId,
      (reader) => reader.readBlock(fixed, signal),
      (reader) => reader.readBlock(fixed),
      signal,
    )
  }
  readArchiveSelection(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readArchiveSelection']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareArchiveSelection(input)
    return this.product(
      sessionId,
      (reader) => reader.readArchiveSelection(fixed, signal),
      (reader) => reader.readArchiveSelection(fixed),
      signal,
    )
  }
  readSummaryTasks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readSummaryTasks']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareSummaryTaskSelection(input)
    return this.product(
      sessionId,
      (reader) => reader.readSummaryTasks(fixed, signal),
      (reader) => reader.readSummaryTasks(fixed),
      signal,
    )
  }
  readDecisionTasks(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readDecisionTasks']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareDecisionTaskSelection(input)
    return this.product(
      sessionId,
      (reader) => reader.readDecisionTasks(fixed, signal),
      (reader) => reader.readDecisionTasks(fixed),
      signal,
    )
  }
  readCallDetails(
    sessionId: string,
    input: Parameters<SessionRuntimeReaders['readCallDetails']>[0],
    signal?: AbortSignal,
  ) {
    const fixed = prepareCallDetailSelection(input)
    return this.product(
      sessionId,
      (reader) => reader.readCallDetails(fixed, signal),
      (reader) => reader.readCallDetails(fixed),
      signal,
    )
  }
  private product<T>(
    sessionId: string,
    live: (reader: SessionRuntimeReaders) => Promise<T>,
    offline: (reader: import('../storage/session-read-store.js').SessionReadStore) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.stopping.signal.throwIfAborted()
    id(sessionId)
    signal?.throwIfAborted()
    const readers = this.readRuntime(sessionId) // Capture once before any await; never retry on a new generation.
    if (readers !== undefined) return live(readers)
    return this.readOffline(sessionId, signal, (cancellation) =>
      withOfflineSessionReader(
        this.ctx,
        {
          storageRoot: this.storageRoot,
          sessionId: SessionId(sessionId),
          meterSignature: CONTEXT_METER_SIGNATURE,
        },
        offline,
        cancellation,
      ),
    )
  }

  /** Only transient ownership. Keep each actual operation through SQL/guard release,
   * even if its RPC caller stops waiting before the Agent is created. */
  private readOffline<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const key = SessionId(sessionId)
    if (this.ctx.agents.get(key) !== undefined || this.ctx.sessions.get(key) !== undefined)
      return Promise.reject(notReady())
    const stop = new AbortController()
    const actual = read(signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]))
    this.offlineReads.set(actual, { sessionId, stop })
    return actual.finally(() => this.offlineReads.delete(actual))
  }

  /** DSH enters the Session before agent/created, so readOffline() cannot start another
   * offline read for it. Revoke old reads and join their real cleanup; each caller
   * retains its own outcome. Other owners still face the ordinary nonblocking guard. */
  private async retireOfflineReads(sessionId: string, signal: AbortSignal): Promise<void> {
    const pending: Promise<unknown>[] = []
    for (const [actual, read] of this.offlineReads) {
      if (read.sessionId !== sessionId) continue
      pending.push(actual)
      read.stop.abort(notReady())
    }
    if (pending.length !== 0) await waitForExecution(Promise.allSettled(pending), signal)
  }

  /** Existing Agents enter their real maintenance exclusion; creation already owns that scope.
   * Isolate per-Session failures so another Session/error interaction remains usable. Each
   * failure stays on readExecutionStatus/logs and that un-published occurrence's gates; its
   * actual initialization catch drains its Binding. Overall attachment is not a health proof. */
  async attachExisting(): Promise<void> {
    for (const session of this.ctx.sessions.list()) this.observe(session)
    await Promise.allSettled(
      this.ctx.agents.list().map(async (agent) => {
        const record = this.observe(agent.session)
        try {
          const knownOwner = findStorageOwnerForAgent(agent)
          const draining = knownOwner?.bindingDrain
          // This real old-Binding barrier must precede runMaintenance: old source/SDK work can
          // need the current turn to finish. A healthy occupied Binding is never stolen here.
          if (draining !== undefined) {
            const closure = await draining
            if (closure.release !== 'released')
              throw new AggregateError(closure.errors, 'Old Binding has no actual release proof')
          }
          await agent.runMaintenance(async (signal) => {
            record.initializationOwnsIdle = true
            try {
              await this.initialize(agent, record, null, signal)
              await record.qualification
            } finally {
              delete record.initializationOwnsIdle
            }
          })
        } catch (cause: unknown) {
          const previous = record.failure
          record.failure ??= { cause }
          record.stopping.abort(cause)
          // Failure before initialize (for example a busy Agent) has no inner publisher.
          // Notify its first live failure once; preserve any already reported original cause.
          if (previous === undefined)
            this.ctx.emit('shutter/maintenance-state-changed', agent.session)
          this.ctx.logger.error(cause)
          throw cause
        }
      }),
    )
  }

  /** Resource close is idempotent on its actual Promise. New gates stop synchronously; SQL and
   * source/SDK/Native/Pin exits belong to the captured Binding, never DSH owner.closed here. */
  dispose(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.stopping.abort(new Error('Shutter runtime is unloading'))
    const close = [...this.records.values()].map((record) => this.closeOccurrence(record))
    this.closing = Promise.allSettled(close).then(async (results) => {
      await this.executions.drain()
      const errors = results
        .filter((value) => value.status === 'rejected')
        .map((value) => (value as PromiseRejectedResult).reason as unknown)
      if (errors.length !== 0)
        throw new AggregateError(errors, 'Runtime unload did not settle its actual bindings')
    })
    this.ctx.logger.info(
      'Shutter runtime is unloading; detaching %d live session occurrences',
      this.records.size,
    )
    return this.closing
  }

  private observe(session: Session): SessionOccurrence {
    const old = this.records.get(session)
    if (old !== undefined) return old
    const record: SessionOccurrence = {
      registrationRawEnd: rawCut(session.seq),
      tail: [],
      stopping: new AbortController(),
      admission: 'unknown',
    }
    this.records.set(session, record) // Same live occurrence, not a completion/history cache.
    return record
  }
  private requireRuntime(
    agent: Agent,
    record: SessionOccurrence | undefined,
  ): ManagedSessionRuntime {
    this.stopping.signal.throwIfAborted()
    if (record?.failure !== undefined) throw record.failure.cause
    if (this.ctx.agents.get(agent.id) !== agent || record?.runtime === undefined) throw notReady()
    record.binding!.assertCurrent()
    return record.runtime
  }
  private manage(agent: Agent, record: SessionOccurrence): void {
    if (record.management !== undefined) return // One transient set of actual plugin contributions.
    const startup = this
    record.management = agent.ctx.effect(function* () {
      yield agent.ctx.systemPrompt.section({
        name: 'shutter:context-management',
        order: agent.ctx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'),
        text: shutterSystemPrompt,
        interpolate: false,
      })
      yield registerRetrievalTools(agent.ctx, (current) => {
        if (current !== agent)
          throw new Error('Retrieval resolver belongs to another Agent occurrence')
        const readers = startup.readRuntime(agent.id)
        if (readers === undefined) throw notReady()
        return readers
      })
      // The Agent layer shadows the preset only for this managed occurrence.
      // Disposal removes this registration and exposes the host command again.
      const commands = agent.ctx.inject(['commands'], (scope) => {
        scope.commands.register({
          name: 'compact',
          description: '登记 Shutter 手动压缩，在下次模型请求时处理',
          async handler({ agent: current, rawInput, signal }) {
            if (current !== agent) throw new Error('Compression command belongs to another Agent')
            if (rawInput.trim()) return { kind: 'error', text: '用法：/compact（不接受参数）' }
            const error = await startup.requestUserRollover(agent.session, signal)
            return error === undefined
              ? { kind: 'success', text: '已登记 Shutter 手动压缩，将在下次模型请求时处理。' }
              : { kind: 'error', text: error }
          },
        })
      })
      yield commands.dispose
    }, 'shutter.actual-management()')
  }
  /** DSH serially announces creation while it owns maintenance. A subsequent listener
   * may queue input synchronously, with no further await before ToolStep.capture. Read
   * that route here, before yielding to it. Discard this transient observation at idle:
   * normal user input always resolves the current adapter at the time of admission. */
  private async prepareCreationWindow(
    agent: Agent,
    record: SessionOccurrence,
    signal?: AbortSignal,
  ) {
    if (record.admission !== 'pending' || this.disabledAdmissions.has(agent.id)) return
    const route = agent.model.current()
    if (route === undefined || readRuntimePrice(this.prices, route) === undefined) return
    const stop = AbortSignal.any([
      record.stopping.signal,
      this.stopping.signal,
      ...(signal ? [signal] : []),
    ])
    const rejection = await readContextWindowRejection(this.ctx, route, stop)
    record.creationWindow = { provider: route.provider, model: route.model, rejection }
    void agent.whenIdle().then(() => {
      delete record.creationWindow
    })
  }

  private admit(agent: Agent, record: SessionOccurrence): void {
    if (
      (record.admission !== 'pending' && record.admission !== 'unknown') ||
      record.firstInputId === undefined ||
      !canAwaitFirstInput(record.tail, record.registrationRawEnd)
    )
      return
    if (record.qualification !== undefined) return
    const enabled = !this.disabledAdmissions.has(agent.id)
    if (!Object.hasOwn(record, 'freshRoutes')) {
      const route = agent.model.current()
      const price = route === undefined ? undefined : readRuntimePrice(this.prices, route)
      if (route !== undefined)
        record.admissionRoute = Object.freeze({ provider: route.provider, model: route.model })
      record.freshRoutes =
        !enabled || route === undefined || price === undefined
          ? null
          : Object.freeze([{ provider: route.provider, model: route.model, price }])
      const window = record.creationWindow
      if (
        record.freshRoutes !== null &&
        window !== undefined &&
        route?.provider === window.provider &&
        route.model === window.model
      ) {
        if (window.rejection !== undefined) {
          record.freshRoutes = null
          record.admissionRejection = window.rejection
        }
      } else if (record.freshRoutes !== null) {
        // Claim the real idle phase synchronously before followup wakes the driver. The
        // one qualification promise owns this transient claim; no management facts exist
        // until the ordinary enrollment transaction commits. Tools are captured only after
        // the claim settles, so a fallback cannot leak Shutter declarations into its input.
        record.admission = 'enrolling'
        this.ctx.emit('shutter/maintenance-state-changed', agent.session)
        const initialProbe = record.initialization
        const qualify = async () => {
          try {
            // The input's cancellation ends its wait, not lifecycle initialization.
            // Detach owns this read and enrollment, as with the original initialize.
            const signal = AbortSignal.any([record.stopping.signal, this.stopping.signal])
            // The original source probe owns managed/ordinary history. A delayed model
            // observation cannot overwrite its recovered management or old conversation.
            await initialProbe
            signal.throwIfAborted()
            if (record.runtime !== undefined || record.admission === 'ordinary') return
            const rejection = await readContextWindowRejection(
              this.ctx,
              record.admissionRoute!,
              signal,
            )
            record.stopping.signal.throwIfAborted()
            this.stopping.signal.throwIfAborted()
            if (rejection !== undefined) {
              record.admissionRejection = rejection
              record.freshRoutes = null
            }
            this.finishAdmission(agent, record, enabled)
          } catch (cause: unknown) {
            record.failure ??= { cause }
            this.ctx.emit('shutter/maintenance-state-changed', agent.session)
            throw cause
          }
        }
        record.qualification = this.executions.track(
          record.initializationOwnsIdle === true ? qualify() : agent.runMaintenance(qualify),
        )
        void record.qualification.catch((cause: unknown) => this.ctx.logger.error(cause))
        return
      }
    }
    this.finishAdmission(agent, record, enabled)
  }

  /** Transient first-input selection is fixed once; durable acceptance remains enrollment. */
  private finishAdmission(agent: Agent, record: SessionOccurrence, enabled: boolean): void {
    if (record.freshRoutes === null) {
      if (record.admission === 'unknown') return // The in-flight public probe still must reject bad/managed sources.
      record.admission = 'ordinary' // This input explicitly bypasses enrollment; no lock or DB is created.
      if (enabled && record.admissionRoute !== undefined)
        this.ctx.emit('shutter/price-fallback', {
          session: agent.session,
          ...record.admissionRoute,
          messageId: record.firstInputId!,
          ...(record.admissionRejection === undefined ? {} : { reason: record.admissionRejection }),
        })
      this.ctx.emit('shutter/maintenance-state-changed', agent.session)
      return
    }
    record.admission = 'enrolling' // Only synchronous intent before tools/prompt resolution, not durable health.
    this.manage(agent, record)
    this.ctx.emit('shutter/maintenance-state-changed', agent.session)
    void this.initialize(agent, record, record.freshRoutes!).then(undefined, (cause) =>
      this.ctx.logger.error(cause),
    )
  }

  /** Reads through the current owner only after older offline work has closed.
   * A factory target was already handed off and must match this exact prefix. */
  private async readInitializationSource(
    agent: Agent,
    target: SessionFileSource | undefined,
    cancellation: AbortSignal,
  ): Promise<SessionInitializationRead> {
    cancellation.throwIfAborted()
    await this.retireOfflineReads(agent.id, cancellation)
    cancellation.throwIfAborted()
    const owner = findStorageOwnerForAgent(agent)
    const read =
      owner === undefined
        ? await openSessionInitializationRead(agent, cancellation).result
        : await owner.runExclusiveFiles(() => openSessionInitializationRead(agent, cancellation))
    cancellation.throwIfAborted()
    if (target !== undefined) {
      if (owner === undefined) throw new Error('Controlled factory lost its transferred Owner')
      await owner.runExclusiveFiles((guard) =>
        openForkTargetValidation(
          { guard, meterSignature: CONTEXT_METER_SIGNATURE },
          target,
          read,
          rawCut(read.inheritedEventCount),
          cancellation,
        ),
      )
      cancellation.throwIfAborted()
    }
    return read
  }

  private initialize(
    agent: Agent,
    record: SessionOccurrence,
    freshRoutes: readonly InitialRoute[] | null,
    signal?: AbortSignal,
    target?: SessionFileSource,
    checkSeed = false,
  ): Promise<void> {
    if (record.initialization !== undefined && freshRoutes === null && target === undefined)
      return record.initialization
    const previous = record.initialization
    const cancellation = AbortSignal.any([
      this.stopping.signal,
      record.stopping.signal,
      ...(signal === undefined ? [] : [signal]),
    ])
    const definitions = captureProjectionDefinitions(this.ctx.sessions.messageProjections)
    const actual = this.executions.track(
      (previous ?? Promise.resolve()).then(async () => {
        if (
          record.runtime !== undefined ||
          (record.admission === 'ordinary' && target === undefined)
        ) {
          if (record.initialization === actual) delete record.initialization
          return
        }
        try {
          const read = await this.readInitializationSource(
            agent,
            record.factory?.target ?? target,
            cancellation,
          )
          cancellation.throwIfAborted()
          if (checkSeed && read.sessionHeader.origin === 'subagent') {
            const seed = await subagentSeed(
              read,
              cancellation,
              (id) => {
                const parent = this.ctx.agents.get(SessionId(id))
                return parent && this.records.get(parent.session)?.admission
              },
              (parent, C, stop) => this.collectForkSource(parent, C, stop),
            )
            if (seed) record.seed = seed
          }
          const { entry, prefix } = this.captureInitializationSource(agent, record, read)
          const admitted = await initializeSessionStorage(
            agent,
            {
              storageRoot: this.storageRoot,
              meterSignature: CONTEXT_METER_SIGNATURE,
              registrationRawEnd: record.registrationRawEnd,
              freshRoutes,
              onCommitted: (change: StoreCommit) =>
                this.notifyInitializationCommit(agent, record, change),
            },
            read,
            entry,
            cancellation,
            record.seed,
          )
          if (admitted === 'previous-schema' || admitted === undefined) {
            if (admitted === 'previous-schema') {
              record.previousSchema = true
              delete record.seed
            }
            this.updateUnmanagedAdmission(agent, record, prefix, freshRoutes)
            if (record.admission === 'ordinary') {
              await record.management?.()
              delete record.management
            }
            return
          }
          delete record.seed
          record.binding = admitted.binding
          cancellation.throwIfAborted()
          const capture = await admitted.binding.ordered.captureCurrent(() =>
            admitted.binding.store.captureContext({
              rawEnd: admitted.acceptedRawEnd,
              blockNumbers: [],
            }),
          )
          await this.validateInitializedHistory(admitted, capture, prefix, cancellation)
          await this.replayAndConnect(
            agent,
            record,
            admitted,
            capture,
            read,
            entry,
            prefix,
            definitions,
            cancellation,
          )
        } catch (cause: unknown) {
          await this.failInitialization(agent, record, cause)
        } finally {
          if (record.initialization === actual && record.admission !== 'enrolling')
            delete record.initialization
        }
      }),
    )
    record.initialization = actual
    void actual.then(undefined, () => undefined)
    return actual
  }

  /** Synchronous fixation/validation of this same public read and its notified tail.
   * Both returned values are only the original initialization's local source references. */
  private captureInitializationSource(
    agent: Agent,
    record: SessionOccurrence,
    read: SessionInitializationRead,
  ): { readonly entry: SessionSourceEntry; readonly prefix: readonly SessionEvent[] } {
    const entry = {
      rawEnd: rawCut(agent.session.seq),
      read: read.read,
      tail: Object.freeze([...record.tail]),
    }
    const prefix = mergePrefix(entry.read, entry.tail, entry.rawEnd)
    return { entry, prefix }
  }

  /** A commit notifies only the same already published reader occurrence. */
  private notifyInitializationCommit(
    agent: Agent,
    record: SessionOccurrence,
    change: StoreCommit,
  ): void {
    const binding = record.binding
    const readers = record.runtime?.readers
    if (binding !== undefined && readers !== undefined && binding.readRuntime() === readers)
      this.ctx.emit('shutter/runtime-read-change', {
        kind: 'committed',
        sessionId: agent.id,
        readers,
        change,
      })
  }

  /** Only transient admission intent changes here; an old empty probe cannot overwrite a
   * newer enrollment. Management cleanup remains in the actual initialization caller. */
  private updateUnmanagedAdmission(
    agent: Agent,
    record: SessionOccurrence,
    prefix: readonly SessionEvent[],
    freshRoutes: readonly InitialRoute[] | null,
  ): void {
    const awaitingFirstInput =
      !record.previousSchema &&
      canAwaitFirstInput(
        prefix,
        record.registrationRawEnd,
        record.seed?.kind === 'fresh' ? record.seed.inherited : 0,
      ) &&
      canAwaitFirstInput(record.tail, record.registrationRawEnd)
    // A successful old empty probe proves eligibility, not permission to overwrite the
    // newer first-input intent. That intent already owns its serialized enrollment.
    // Source validation above and the ordinary bypass below keep their original paths.
    if (awaitingFirstInput && freshRoutes === null && record.admission === 'enrolling') return
    const previous = record.admission
    record.admission = awaitingFirstInput ? 'pending' : 'ordinary'
    if (record.admission === 'pending' && record.freshRoutes === null) {
      record.admission = 'ordinary'
      if (
        !this.disabledAdmissions.has(agent.id) &&
        record.admissionRoute !== undefined &&
        record.firstInputId !== undefined
      )
        this.ctx.emit('shutter/price-fallback', {
          session: agent.session,
          ...record.admissionRoute,
          messageId: record.firstInputId,
          ...(record.admissionRejection === undefined ? {} : { reason: record.admissionRejection }),
        })
    }
    // The validated public probe changes only this live occurrence. Existing subscribers
    // must observe a newly eligible empty session without reconnecting or sending input.
    if (record.admission !== previous)
      this.ctx.emit('shutter/maintenance-state-changed', agent.session)
  }

  /** The original initialization owns both its work failure and every actual cleanup cause.
   * No failed execution hands its Binding or management responsibility to a caller waiter. */
  private async failInitialization(
    agent: Agent,
    record: SessionOccurrence,
    cause: unknown,
  ): Promise<never> {
    record.failure ??= { cause }
    record.stopping.abort(cause)
    this.ctx.emit('shutter/maintenance-state-changed', agent.session)
    const errors = new Set<unknown>([cause])
    if (record.binding !== undefined) {
      try {
        const closure = await record.binding.drain(cause)
        for (const error of closure.errors) errors.add(error)
      } catch (error: unknown) {
        errors.add(error)
      }
    }
    try {
      await record.management?.()
      delete record.management
    } catch (error: unknown) {
      errors.add(error)
    }
    if (errors.size !== 1)
      throw new AggregateError([...errors], 'Initialization and its actual cleanup failed')
    throw cause
  }

  /** Same real Binding validation actual; the accepted prefix and history source never
   * become a current-session reread or a later replacement's geometry. */
  private validateInitializedHistory(
    admitted: InitializedStorage,
    capture: ContextCapture,
    prefix: readonly SessionEvent[],
    cancellation: AbortSignal,
  ): Promise<void> {
    if (
      capture.rawEnd !== admitted.acceptedRawEnd ||
      capture.firstManagedRawBoundary > capture.rawEnd ||
      capture.rawEnd > prefix.length
    )
      throw new Error('Managed history capture differs from its fixed initialization prefix')
    assertManagedOriginalHistory(prefix, capture.firstManagedRawBoundary)
    return admitted.binding.run(async (signal) => {
      const validationSignal = AbortSignal.any([signal, cancellation])
      validationSignal.throwIfAborted()
      const completed =
        capture.statistics.sealedBlocks === 0
          ? null
          : await admitted.binding.ordered.captureCurrent(() =>
              admitted.binding.store.readBlock({
                number: blockNumber(capture.statistics.sealedBlocks),
              }),
            )
      if (completed === undefined)
        throw new Error('Initialization lost its promised last completed block')
      await assertManagedRequestBoundaries(prefix, capture, completed, this.meter, validationSignal)
    })
  }

  /** One original read plus its linear synchronous tail. Each event acceptance is real
   * IO, and the last extension transfers to Runtime in the same stack before returning. */
  private async replayAndConnect(
    agent: Agent,
    record: SessionOccurrence,
    admitted: InitializedStorage,
    capture: ContextCapture,
    read: SessionInitializationRead,
    entry: SessionSourceEntry,
    prefix: readonly SessionEvent[],
    definitions: ReturnType<typeof captureProjectionDefinitions>,
    cancellation: AbortSignal,
  ): Promise<void> {
    const driver = new (await import('./application-driver.js')).ApplicationDriver({
      agent,
      binding: admitted.binding,
      meter: this.meter,
    })
    let accepted = admitted.acceptedRawEnd
    const bootstrap = [...prefix]
    let notificationIndex = entry.tail.length
    const extend = () => {
      for (; notificationIndex < record.tail.length; notificationIndex++) {
        const event = record.tail[notificationIndex]!
        if (Number(event.seq) !== bootstrap.length)
          throw new Error('Initialization incremental notification tail has a gap')
        bootstrap.push(event)
      }
      if (bootstrap.length !== Number(agent.session.seq))
        throw new Error('Initialization lost its synchronous current source cut')
    }
    let historicalHeader = bootstrap
      .slice(0, accepted)
      .findLast((event) => event.type === 'request/header')
    // Pure ordinary fast-forward is one D verification plus linear notified tail. Only a
    // real carrier's geometric/Native operation needs a whole fixed prefix array view.
    while (accepted < agent.session.seq) {
      cancellation.throwIfAborted()
      extend()
      const event = bootstrap[accepted]!
      if (readShutterReplacement(event) !== undefined)
        await driver.acceptPersistedReplacement(
          {
            rawPrefix: Object.freeze([...bootstrap]),
            sessionHeader: read.sessionHeader,
            inheritedEventCount: read.inheritedEventCount,
            replayData: bindReplayData(agent.ctx.sessionData),
            projectionDefinitions: definitions,
            capture,
          },
          event,
        )
      else {
        await this.acceptBootstrapEvent(admitted.binding, event, historicalHeader)
        if (event.type === 'request/header') historicalHeader = event
      }
      accepted = rawCut(accepted + 1)
    }
    extend()
    // Keep final extend and Runtime/feed transfer in this stack, with no await between.
    return this.connectInitializedRuntime(
      agent,
      record,
      admitted,
      capture,
      read,
      definitions,
      bootstrap,
    )
  }

  /** No uninterrupted SourceOwner survived initialization. A real late settlement is
   * therefore R02; prior start/body similarity never grants association or new price. */
  private async acceptBootstrapEvent(
    binding: Binding<SessionStore>,
    event: SessionEvent,
    historicalHeader: SessionEvent<'request/header'> | undefined,
  ): Promise<void> {
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      if (historicalHeader?.type !== 'request/header')
        throw new Error('Uncontrolled durable settlement lost its actual earlier request header')
      // No uninterrupted real SourceOwner survives this initialization. An old start/
      // unchanged database is not association authority: the new raw remains R02.
      const requestHeader = historicalHeader
      await binding.ordered.captureCurrent(() =>
        binding.store.acceptRaw({ kind: 'unassociated-settlement', event, requestHeader }),
      )
    } else
      await binding.ordered.captureCurrent(() =>
        binding.store.acceptRaw({ kind: 'ordinary', event }),
      )
  }

  /** Synchronous listener/Runtime transfer before any new wait. The actual same-B source
   * is registered before completion/recovery IO; publication remains finishInitialization. */
  private connectInitializedRuntime(
    agent: Agent,
    record: SessionOccurrence,
    admitted: InitializedStorage,
    capture: ContextCapture,
    read: SessionInitializationRead,
    definitions: ReturnType<typeof captureProjectionDefinitions>,
    bootstrap: SessionEvent[],
  ): Promise<void> {
    const currentEntry = {
      rawEnd: rawCut(agent.session.seq),
      read: read.read,
      tail: Object.freeze([...record.tail]),
    }
    const runtime = new ManagedSessionRuntime({
      agent,
      binding: admitted.binding,
      meter: this.meter,
      search: this.search,
      persistence: this.ctx.sessionPersistence,
      entry: currentEntry,
      firstManagedRawBoundary: capture.firstManagedRawBoundary,
      effortMapping: this.effortMapping,
      prices: this.prices,
      tolerance: this.tolerance,
      onFailure: (cause) => {
        if (record.failure === undefined) {
          record.failure = { cause }
          this.ctx.emit('shutter/maintenance-state-changed', agent.session)
        }
      },
    })
    record.runtime = runtime
    record.tail.length = 0
    this.manage(agent, record)
    // Register the one bounded source BEFORE any subsequent metadata/Native wait. It
    // borrows this same B read and retains every later legitimate notification until exit.
    return runtime.intake.withApplicationSource(
      async () => ({
        rawPrefix: Object.freeze([...bootstrap]),
        sessionHeader: read.sessionHeader,
        inheritedEventCount: read.inheritedEventCount,
        replayData: bindReplayData(agent.ctx.sessionData),
        projectionDefinitions: definitions,
        capture,
      }),
      async (_initial, at) => this.finishInitialization(agent, record, at),
    )
  }

  private async finishInitialization(
    agent: Agent,
    record: SessionOccurrence,
    at: (cut: RawCut) => CallInputMaterial,
  ): Promise<void> {
    const runtime = record.runtime!
    // Existing carriers were aligned and accepted by initialization. New pending
    // replacements need an actual active step and are completed at first agent/request.
    await runtime.completePendingCalls(at)
    await runtime.recoverBoundary()
    await runtime.restoreMaintenanceMode()
    if (record.factory === undefined) this.publishInitialized(agent, record)
  }

  private publishInitialized(agent: Agent, record: SessionOccurrence): void {
    const binding = record.binding
    const runtime = record.runtime
    this.stopping.signal.throwIfAborted()
    record.stopping.signal.throwIfAborted()
    if (record.failure !== undefined) throw record.failure.cause
    if (
      binding === undefined ||
      runtime === undefined ||
      this.records.get(agent.session) !== record ||
      this.ctx.agents.get(agent.id) !== agent
    )
      throw new Error('Publication lost its actual initialized Agent and Binding')
    binding.assertCurrent()
    // A restored silence cancels any intent queued before the mode was known.
    if (record.rolloverRequested) {
      runtime.requestRollover()
      delete record.rolloverRequested
    }
    binding.publishRuntime(runtime.readers)
    record.admission = 'managed'
    const readers = runtime.readers
    const stop = AbortSignal.any([binding.signal, binding.coordinator.signal])
    const withdrawn = () =>
      this.ctx.emit('shutter/runtime-read-change', {
        kind: 'withdrawn',
        sessionId: agent.id,
        readers,
      })
    stop.addEventListener('abort', withdrawn, { once: true })
    binding.addCleanup(() => {
      stop.removeEventListener('abort', withdrawn)
    })
    this.ctx.emit('shutter/runtime-read-change', {
      kind: 'published',
      sessionId: agent.id,
      readers,
    })
  }
  private async closeOccurrence(record: SessionOccurrence): Promise<void> {
    record.stopping.abort(new Error('Shutter Session occurrence is detaching'))
    const firstDrain = record.binding?.drain(record.stopping.signal.reason)
    await Promise.allSettled([record.qualification, record.initialization])
    const closure = await (firstDrain ?? record.binding?.drain(record.stopping.signal.reason))
    await record.management?.()
    if (closure?.release === 'unproven' || (closure !== undefined && closure.errors.length !== 0))
      throw new AggregateError(closure.errors, 'Session Binding did not close cleanly')
  }
}
