import { randomUUID } from 'node:crypto'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ShutterStartup } from '../runtime/startup.js'
import type {
  ForkAgentOptions,
  ForkTargetSetup,
} from '../storage/reconstruction/session-target-contract.js'
import type { SessionRuntimeReaders } from '../storage/core/owner.js'
import type {
  DecisionThresholdReading,
  RuntimeReadChange,
} from '../runtime/runtime-read-notices.js'
import type {
  MaintenanceOperation,
  MaintenanceErrorChoice,
  PriceFallbackNotice,
} from '../maintenance/maintenance-events.js'
import { MaintenanceReferenceSchema } from '../maintenance/maintenance-reference.js'
import { ExecutionOwner, waitForExecution } from '../runtime/execution.js'
import { activityId } from './activity.js'
import type { Activity } from './activity.js'
import { ErrorChoiceSchema, UISnapshotSchema, uiDescriptors } from './protocol.js'
import type {
  UISnapshot,
  UIError,
  UIPriceWarning,
  UIFooter,
  UIAdmission,
  UIReadNotice,
  UIWatchSelection,
} from './protocol.js'
import {
  BlockPageInputSchema,
  CallDetailSelectionSchema,
  LoadedTaskSelectionSchema,
  UIWatchSelectionSchema,
} from './read-codecs.js'
import type { BlockPageInput } from '../storage/maintenance/block-types.js'
import type { SummaryTaskSelection } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskSelection } from '../storage/reads/decision-task-reads.js'
import type { CallDetailSelection } from '../storage/reads/call-detail-reads.js'
import type {} from '@deepseek-ai/dsh-typert-registry'

type UIStartup = Pick<
  ShutterStartup,
  | 'readRuntime'
  | 'readAdmissionStatus'
  | 'setAdmissionEnabled'
  | 'readExecutionStatus'
  | 'requestMaintenanceRetry'
  | 'requestUserRollover'
  | 'forkForUI'
>
/** Transient observations are owned by an actual Session, never its reusable string ID. */
interface SessionObservation<T> {
  readonly session: Session
  readonly value: T
}
const identity = (value: string): string => {
  if (typeof value !== 'string' || value.length === 0)
    throw new TypeError('Session identity is required')
  return value
}
const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))
const unavailableCodes = [
  'SESSION_SOURCE_NOT_READY',
  'SESSION_NEEDS_RECOVERY',
  'SESSION_READ_NOT_INITIALIZED',
  'ERR_SHUTTER_TARGET_BUSY',
  'ENOENT',
] as const

/** Only live observations and one-shot answers are retained. SQL DTOs travel directly from
 * the actual public reader to its caller; no Session history or facts/statistics cache. */
export class MaintenanceUI extends TypertRemoteService {
  readonly release: () => Promise<void>
  private readonly cancellation = new AbortController()
  private readonly executions = new ExecutionOwner()
  private readonly active = new WeakMap<MaintenanceOperation, SessionObservation<Activity>>()
  private readonly running = new Map<string, SessionObservation<Activity>>()
  private readonly listeners = new Set<() => void>()
  private readonly errors = new Map<
    string,
    { session: Session; value: UIError; answer: (choice: MaintenanceErrorChoice) => void }
  >()
  private readonly priceWarnings = new Map<string, SessionObservation<UIPriceWarning>>()
  private readonly thresholds = new WeakMap<SessionRuntimeReaders, DecisionThresholdReading>()
  private readonly runtimeListeners = new Set<(notice: RuntimeReadChange) => void>()
  private sessionQuery: Context['sessionQuery'] | undefined
  private workspaceRegistry: Context['workspaceRegistry'] | undefined
  private agentPresets: Context['agentPresets'] | undefined
  private agentDefaultModel: Context['agentDefaultModel'] | undefined

  constructor(
    ctx: Context,
    private readonly startup: UIStartup,
  ) {
    super(ctx, 'shutterUI')
    ctx.inject(['sessionQuery'], (scope) => {
      this.sessionQuery = scope.sessionQuery
    })
    ctx.inject(['workspaceRegistry'], (scope) => {
      this.workspaceRegistry = scope.workspaceRegistry
    })
    ctx.inject(['agentPresets'], (scope) => {
      this.agentPresets = scope.agentPresets
    })
    ctx.inject(['agentDefaultModel'], (scope) => {
      this.agentDefaultModel = scope.agentDefaultModel
    })
    ctx.inject(['typert'], (scope) => {
      scope.effect(
        () =>
          scope.typert.register({
            package: 'dsh-shutter/ui',
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: uiDescriptors,
          }),
        'shutter.ui.remote()',
      )
    })
    const remove = [
      ctx.on('shutter/maintenance-state-changed', () => this.publish()),
      ctx.on('shutter/price-fallback', (notice) => this.recordPriceFallback(notice)),
      ...this.observeReaders(ctx),
      ctx.on('session/disposed', (session) => {
        for (const [id, warning] of this.priceWarnings)
          if (warning.session === session) this.priceWarnings.delete(id)
        for (const [id, activity] of this.running)
          if (activity.session === session) this.running.delete(id)
        this.publish()
      }),
      ctx.on('shutter/maintenance-started', (operation) => {
        if (!this.live(operation.session)) return
        const reference = MaintenanceReferenceSchema.parse(operation.reference)
        const id = activityId(operation.session.id, reference)
        if (this.running.get(id)?.session === operation.session)
          throw new Error('A live maintenance task was observed twice')
        const value: Activity = { id, owner: operation.session.id, reference, status: 'running' }
        const observation = { session: operation.session, value }
        this.active.set(operation, observation)
        this.running.set(id, observation) // Live observation, never completion.
        this.publish()
      }),
      ctx.on('shutter/maintenance-settled', (operation) => {
        const value = this.active.get(operation)
        if (value === undefined) return
        this.active.delete(operation)
        if (this.running.get(value.value.id) === value) this.running.delete(value.value.id)
        // Only this operation's observation retires; SQL end/after alone proves completion.
        this.publish()
      }),
      ctx.on('shutter/maintenance-error', async (request, next) => {
        if (this.listeners.size === 0 || !this.live(request.session)) return next()
        const id = randomUUID()
        const answer = Promise.withResolvers<MaintenanceErrorChoice>()
        const value: UIError = {
          id,
          owner: request.session.id,
          reference: request.reference,
          stage: request.reference === null ? request.stage : request.reference.kind,
          message: message(request.cause),
        }
        this.errors.set(id, { session: request.session, value, answer: answer.resolve }) // One explicit answer owns this actual request.
        this.publish()
        try {
          return await waitForExecution(
            answer.promise,
            AbortSignal.any([request.signal, this.cancellation.signal]),
          )
        } finally {
          this.errors.delete(id)
          this.publish()
        }
      }),
    ]
    this.release = ctx.effect(
      () => async () => {
        try {
          await this.close()
        } finally {
          for (const release of remove.toReversed()) release()
        }
      },
      'shutter.ui()',
    )
  }

  private observeReaders(ctx: Context) {
    return [
      // Live comparison belongs to the actual reader. A first receipt already changes its input.
      ctx.on('shutter/decision-threshold', (readers, reading) => {
        if (reading === null) {
          if (!this.thresholds.delete(readers)) return
        } else this.thresholds.set(readers, reading)
        this.publish()
      }),
      ctx.on('shutter/runtime-read-change', (notice) => {
        for (const listener of this.runtimeListeners) listener(notice)
        if (
          notice.kind !== 'committed' ||
          (notice.change.kind === 'replacement-receipt' && this.thresholds.delete(notice.readers))
        )
          this.publish()
      }),
    ]
  }
  /** UI waits/subscriptions only. Issued SQL and offline scopes retain their original owner. */
  async close(): Promise<void> {
    const firstClose = !this.cancellation.signal.aborted
    this.cancellation.abort(new Error('Shutter UI is disposed'))
    if (firstClose)
      this.ctx.logger.info('Shutter UI owner is closing; its live subscriptions are stopping')
    this.publish()
    await this.executions.drain()
  }
  private live(session: Session): boolean {
    return this.ctx.sessions.get(session.id) === session
  }
  private publish(): void {
    for (const listener of this.listeners) listener()
  }
  private signal(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any(
      signal === undefined ? [this.cancellation.signal] : [signal, this.cancellation.signal],
    )
  }
  /** The real admission producer supplies messageId; no first-message/history search. */
  private recordPriceFallback(notice: PriceFallbackNotice): void {
    if (!this.live(notice.session)) return
    identity(notice.messageId)
    const id = JSON.stringify([notice.session.id, notice.provider, notice.model, notice.messageId])
    this.priceWarnings.set(id, {
      session: notice.session,
      value: {
        id,
        owner: notice.session.id,
        messageId: notice.messageId,
        provider: notice.provider,
        model: notice.model,
        message: `${notice.reason ?? '模型配置不存在'}，此对话将不受管理（provider：${notice.provider}，模型：${notice.model}）`,
      },
    })
    this.publish()
  }
  /** Pure LIVE baseline. Publication IDs are projected from current reader objects afresh.
   * No SQL, cold Session, completion history, fees or block statistics are read here. */
  snapshot(): UISnapshot {
    const footers: UIFooter[] = []
    const admissions: UIAdmission[] = []
    const publishedSessionIds: string[] = []
    for (const session of this.ctx.sessions.list()) {
      const admission = this.startup.readAdmissionStatus(session)
      const execution = this.startup.readExecutionStatus(session)
      const readers = this.startup.readRuntime(session.id)
      if (readers !== undefined) publishedSessionIds.push(session.id)
      const pending = [...this.errors.values()].find((value) => value.session === session)
      if (admission?.kind === 'pending')
        admissions.push({ owner: session.id, enabled: admission.enabled })
      const disabled = execution?.failure
        ? message(execution.failure.cause)
        : execution?.previousSchema
          ? '数据库版本不匹配，Shutter已禁用'
          : undefined
      if (disabled !== undefined) {
        footers.push({
          owner: session.id,
          statistics: null,
          stale: false,
          state: 'disabled',
          retryActive: false,
          retryable: false,
          message: disabled,
        })
      } else if (admission !== undefined && admission.kind !== 'managed') {
        footers.push({
          owner: session.id,
          statistics: null,
          stale: false,
          state:
            admission.kind === 'ordinary'
              ? 'unavailable'
              : admission.kind === 'enrolling'
                ? 'enrolling'
                : 'waiting',
          retryActive: false,
          retryable: false,
        })
      } else {
        const comparison = readers && this.thresholds.get(readers)
        const retryActive = execution?.retryActive === true
        const working = [...this.running.values()].some((value) => value.session === session)
        const detail = execution?.retryWaitingForRequest
          ? '已登记恢复，将在下一次请求开始时执行'
          : (pending?.value.message ?? execution?.retryFailure ?? undefined)
        if (
          retryActive ||
          pending !== undefined ||
          working ||
          detail !== undefined ||
          comparison !== undefined
        )
          footers.push({
            owner: session.id,
            statistics: null,
            stale: false,
            state: retryActive
              ? 'retrying'
              : pending !== undefined
                ? 'silenced'
                : working
                  ? 'working'
                  : detail !== undefined
                    ? 'silenced'
                    : 'normal',
            ...(comparison === undefined ? {} : { comparison }),
            retryActive,
            retryable: !retryActive && (pending !== undefined || detail !== undefined),
            ...(detail === undefined ? {} : { message: detail }),
          })
      }
    }
    return UISnapshotSchema.parse({
      activities: [...this.running.values()]
        .filter((value) => this.live(value.session))
        .map((value) => value.value),
      errors: [...this.errors.values()]
        .filter((value) => this.live(value.session))
        .map((value) => value.value),
      priceWarnings: [...this.priceWarnings.values()]
        .filter((value) => this.live(value.session))
        .map((value) => value.value),
      footers,
      admissions,
      publishedSessionIds,
    })
  }
  /** Capture exact readers synchronously. A withdrawal always ends THIS stream, even if a
   * replacement object has the same session ID. No resource or publication authority is lent. */
  watchSession(
    sessionId: string,
    original: UIWatchSelection,
    signal?: AbortSignal,
  ): AsyncGenerator<UIReadNotice, void, unknown> {
    identity(sessionId)
    UIWatchSelectionSchema.parse(original)
    const readers = this.startup.readRuntime(sessionId)
    if (readers === undefined)
      throw new RemoteError('shutter/ui-not-ready', 'Session has no published reader occurrence', {
        sessionId,
      })
    return this.watchPublished(sessionId, readers, this.signal(signal))
  }
  private async *watchPublished(
    sessionId: string,
    readers: SessionRuntimeReaders,
    signal: AbortSignal,
  ): AsyncGenerator<UIReadNotice, void, unknown> {
    let invalidation: Extract<UIReadNotice, { kind: 'invalidated' }> | undefined
    let failure: Error | undefined
    let wake: (() => void) | undefined
    const notify = (notice: RuntimeReadChange) => {
      if (notice.sessionId !== sessionId) return
      if (
        (notice.kind === 'withdrawn' && notice.readers === readers) ||
        (notice.kind === 'published' && notice.readers !== readers)
      )
        failure = new RemoteError(
          'shutter/ui-source-changed',
          'Published Session readers were withdrawn or replaced',
          { sessionId },
        )
      // A commit is only a hint to re-read current DTOs, so one latest real hint suffices.
      else if (notice.kind === 'committed' && notice.readers === readers)
        invalidation = { kind: 'invalidated', change: notice.change }
      wake?.()
    }
    const abort = () => {
      wake?.()
    }
    this.runtimeListeners.add(notify)
    signal.addEventListener('abort', abort)
    try {
      if (this.startup.readRuntime(sessionId) !== readers)
        throw new RemoteError(
          'shutter/ui-source-changed',
          'Session readers changed before subscription',
          { sessionId },
        )
      signal.throwIfAborted()
      yield { kind: 'ready' }
      for (;;) {
        if (failure !== undefined) throw failure
        signal.throwIfAborted()
        if (invalidation === undefined)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        wake = undefined
        if (failure !== undefined) throw failure
        signal.throwIfAborted()
        const next = invalidation
        invalidation = undefined
        if (next !== undefined) yield next
      }
    } finally {
      this.runtimeListeners.delete(notify)
      signal.removeEventListener('abort', abort)
      invalidation = undefined
    }
  }
  /** Sole public by-ID methods fix their actual online/offline reader before first await.
   * The UI forwards no SQL/Binding authority and retains no response history. */
  readOverview(sessionId: string, signal?: AbortSignal) {
    return this.product(sessionId, () =>
      this.ctx.shutter.readOverview(sessionId, this.signal(signal)),
    )
  }
  readBlocks(sessionId: string, original: BlockPageInput, signal?: AbortSignal) {
    const input = BlockPageInputSchema.parse(original)
    return this.product(sessionId, () =>
      this.ctx.shutter.readBlocks(sessionId, input, this.signal(signal)),
    )
  }
  readSummaryTasks(sessionId: string, original: SummaryTaskSelection, signal?: AbortSignal) {
    const input = LoadedTaskSelectionSchema.parse(original)
    return this.product(sessionId, () =>
      this.ctx.shutter.readSummaryTasks(sessionId, input, this.signal(signal)),
    )
  }
  readDecisionTasks(sessionId: string, original: DecisionTaskSelection, signal?: AbortSignal) {
    const input = LoadedTaskSelectionSchema.parse(original)
    return this.product(sessionId, () =>
      this.ctx.shutter.readDecisionTasks(sessionId, input, this.signal(signal)),
    )
  }
  readCallDetails(sessionId: string, original: CallDetailSelection, signal?: AbortSignal) {
    const input = CallDetailSelectionSchema.parse(original)
    return this.product(sessionId, () =>
      this.ctx.shutter.readCallDetails(sessionId, input, this.signal(signal)),
    )
  }
  private product<T>(sessionId: string, issue: () => Promise<T>): Promise<T> {
    identity(sessionId)
    const actual = (async () => {
      try {
        return await issue()
      } catch (cause: unknown) {
        if (
          cause !== null &&
          typeof cause === 'object' &&
          'code' in cause &&
          unavailableCodes.includes(cause.code as (typeof unavailableCodes)[number])
        ) {
          throw new RemoteError(
            cause.code as (typeof unavailableCodes)[number],
            message(cause),
            { sessionId },
            { cause },
          )
        }
        throw cause // Unknown corruption/permissions/cleanup keep their actual hard failure.
      }
    })()
    return this.executions.track(actual)
  }
  /** Pure live first-input intent. The actual current Session is resolved at this boundary. */
  setEnabled(sessionId: string, enabled: boolean): true {
    identity(sessionId)
    if (typeof enabled !== 'boolean') throw new TypeError('Admission choice must be boolean')
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) throw new TypeError('Admission choice requires a live session')
    this.startup.setAdmissionEnabled(session, enabled)
    return true
  }
  /** One transient intent on the published occurrence. The next request owns eligibility. */
  async requestRollover(sessionId: string): Promise<true> {
    this.cancellation.signal.throwIfAborted()
    const session = this.ctx.sessions.get(SessionId(identity(sessionId)))
    if (session === undefined) throw new TypeError('手动压缩需要正在运行的受管会话')
    const error = await this.startup.requestUserRollover(session, this.cancellation.signal)
    if (error !== undefined) throw new TypeError(error)
    return true
  }
  /** Existing pending answers work before SQL publication. No-pending retry requires actual
   * M2 by-ID work; no dummy failure/success or old Session-shaped command is provided. */
  async retry(sessionId: string): Promise<true> {
    identity(sessionId)
    this.cancellation.signal.throwIfAborted()
    const session = this.ctx.sessions.get(SessionId(sessionId))
    const pending = [...this.errors.values()].find((value) => value.session === session)
    if (pending !== undefined) return this.respond(sessionId, pending.value.id, 'retry')
    const registration = this.startup.requestMaintenanceRetry(sessionId)
    await waitForExecution(registration.accepted, this.cancellation.signal)
    return true
  }
  async forkSession(sessionId: string, messageSeq: number): Promise<{ sessionId: string }> {
    this.cancellation.signal.throwIfAborted()
    const sourceSessionId = identity(sessionId)
    if (!Number.isSafeInteger(messageSeq) || messageSeq < 0)
      throw new TypeError('Fork boundary must be an actual message sequence')
    const sessionQuery = this.sessionQuery
    if (sessionQuery === undefined) throw new Error('DSH session query is not available for Fork')
    const observation = await sessionQuery.observeSession(SessionId(sourceSessionId), {
      projectionMode: 'all',
    })
    try {
      const header = observation.header
      // A click creates one unique child; fork-execution commits its per-target completion
      // record atomically. Reissuing a lost RPC is a distinct fork, so the client disables
      // its button while this one request is in flight.
      const childSessionId = SessionId(`session-${randomUUID()}`)
      const projectedPreset = observation.projections?.values.agentPreset
      const sourcePreset =
        projectedPreset === undefined ? header.agentPreset : (projectedPreset ?? undefined)
      const agentPresets = this.agentPresets
      if (sourcePreset !== undefined && agentPresets === undefined)
        throw new Error(
          'The source Agent preset cannot be preserved because its registry is unavailable',
        )
      const preset =
        agentPresets === undefined ? undefined : await agentPresets.resolve(sourcePreset)
      const setup: ForkTargetSetup = async (agentCtx) => {
        installModelSelection(agentCtx)
        if (agentPresets !== undefined) await agentPresets.mount(agentCtx, preset!.id)
      }
      const selection = this.agentDefaultModel?.currentSelection()
      const options: ForkAgentOptions = {
        sessionId: childSessionId,
        ...(selection === undefined ? {} : { agentOptions: selection }),
        meta: {
          ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
          ...(preset === undefined ? {} : { agentPreset: preset.id }),
        },
      }
      const workspaces = this.workspaceRegistry?.list() ?? []
      let workspace = workspaces.find((value) =>
        value.sessionIds.includes(SessionId(sourceSessionId)),
      )
      if (workspace === undefined && header.origin === 'subagent') {
        const lineage = await sessionQuery.traceSession(SessionId(sourceSessionId))
        for (const ancestor of lineage.ancestors) {
          workspace = workspaces.find((value) => value.sessionIds.includes(ancestor.header.id))
          if (workspace !== undefined) break
        }
      }
      const child = await this.startup.forkForUI(
        this.ctx,
        sourceSessionId,
        messageSeq,
        options,
        setup,
        this.cancellation.signal,
      )
      // DSH Workspace attachment is idempotent for a child already in this workspace.
      if (workspace !== undefined) await workspace.attachSession(child.id)
      return { sessionId: child.id }
    } finally {
      observation[Symbol.dispose]()
    }
  }
  /** Global live interactions only; per-session range streams have independent ownership. */
  async *watch(signal: AbortSignal): AsyncGenerator<UISnapshot, void, unknown> {
    const cancellation = this.signal(signal)
    let dirty = true
    let wake: (() => void) | undefined
    const notify = () => {
      dirty = true
      wake?.()
    }
    this.listeners.add(notify)
    cancellation.addEventListener('abort', notify)
    try {
      while (!cancellation.aborted) {
        if (!dirty)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        wake = undefined
        if (cancellation.aborted) return
        dirty = false
        yield this.snapshot()
      }
    } finally {
      this.listeners.delete(notify)
      cancellation.removeEventListener('abort', notify)
    }
  }
  /** One UUID owns one explicit answer; no SQL completion or admission decision is inferred. */
  respond(sessionId: string, id: string, choice: MaintenanceErrorChoice): true {
    const selected = ErrorChoiceSchema.parse(choice)
    const pending = this.errors.get(id)
    if (
      pending === undefined ||
      pending.value.owner !== identity(sessionId) ||
      !this.live(pending.session)
    )
      throw new RemoteError(
        'gateway/bad-request',
        'Maintenance error request is stale or foreign',
        {},
      )
    this.errors.delete(id)
    pending.answer(selected)
    this.publish()
    return true
  }
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    shutterUI: MaintenanceUI
  }
}
