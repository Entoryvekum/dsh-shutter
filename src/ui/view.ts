import type { UIFooter, UISnapshot } from './protocol.js'
import type { Overview } from '../storage/reads/overview.js'
import type { RawRefRange } from '../storage/core/source-types.js'
import type { SummaryTaskReference } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskReference } from '../storage/reads/decision-task-reads.js'
import { correctedTokens } from '../economics/token-correction.js'
import { readStatistics } from './statistics.js'

/** Pure gateway classification. Only loss of an established subscription
 * permits the SDK's bounded carrier retry. A missing baseline is terminal. */
export function subscriptionEnded(name: string, accepted: boolean): Error {
  if (!accepted) return new Error(name + '在收到初始状态前结束')
  return Object.assign(new Error(name + '意外结束'), { code: 'gateway/carrier-lost' })
}

/** Only a validation or permission refusal proves non-acceptance. The gateway also
 * uses gateway/internal for a lost reply after the host accepted the choice. */
export function submissionFailure(cause: unknown): string {
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined
  const refused = code === 'gateway/bad-request' || code === 'remote-access/denied'
  const reason = cause instanceof Error ? cause.message : String(cause)
  return (refused ? '操作未提交：' : '操作结果尚未确认：') + reason
}

// Preserve the strict comparison even when rounding puts either side at 100.00%.
export function formatDecisionThreshold(comparison: UIFooter['comparison']): string {
  if (!comparison) return '—'
  const { benefit, threshold } = comparison
  if (benefit === null || threshold === null) return '未知'
  if (threshold === 0) return benefit > 0 ? '已超过' : '未超过'
  const percentage = (benefit / threshold) * 100
  if (!Number.isFinite(percentage)) return benefit > threshold ? '已超过' : '未超过'
  const value = percentage.toFixed(2)
  const relation =
    value === '100.00' && benefit !== threshold ? (benefit > threshold ? '>' : '<') : ''
  return relation + value + '%'
}

export interface SessionReadSnapshot {
  readonly subscription: UISubscription
  readonly overview: Overview | null
  readonly rawRange: RawRefRange | null
  readonly summaryTasks: readonly SummaryTaskReference[]
  readonly decisionTasks: readonly DecisionTaskReference[]
  readonly offline: boolean
  /** Actual reader occurrence signal, scopes selections and transient action diagnostics. */
  readonly sourceSignal: AbortSignal | undefined
}

/** Browser-only transport health; it neither changes admission nor enters the wire schema. */
export type UISubscription =
  | { readonly state: 'loading' | 'ready' | 'reconnecting' }
  | { readonly state: 'unavailable' | 'waiting'; readonly message: string }
  | { readonly state: 'failed'; readonly message: string }
export type UIFooterView = Omit<UIFooter, 'state'> & {
  readonly contextTokens?: number
  readonly exhausted?: boolean
  readonly canRequestRollover?: boolean
  readonly state: UIFooter['state'] | 'loading' | 'reconnecting' | 'subscription-error'
  /** The real current instruction scopes an action across separate silence cycles. */
  readonly maintenanceInstructionActivityId?: number | undefined
}

/** Pure projection: only an explicit host footer can report ordinary-session unavailability. */
export function readFooter(
  snapshot: UISnapshot,
  subscription: UISubscription,
  sessionId: string,
  read: SessionReadSnapshot,
): UIFooterView {
  const observed = snapshot.footers.find((value) => value.owner === sessionId)
  if (
    subscription.state === 'ready' &&
    observed !== undefined &&
    ['disabled', 'unavailable', 'waiting', 'enrolling'].includes(observed.state)
  )
    return observed
  const transport = subscription.state !== 'ready' ? subscription : read.subscription
  if (transport.state !== 'ready' || read.overview === null)
    return {
      owner: sessionId,
      state:
        transport.state === 'failed'
          ? 'subscription-error'
          : transport.state === 'unavailable' || transport.state === 'waiting'
            ? transport.state
            : transport.state === 'reconnecting'
              ? 'reconnecting'
              : 'loading',
      statistics: null,
      stale: false,
      retryActive: false,
      retryable: false,
      ...('message' in transport ? { message: transport.message } : {}),
    }
  const overview = read.overview
  const current = overview.quality.current
  const exhausted = overview.quality.firstExhaustion !== null
  const pending = snapshot.errors.find((error) => error.owner === sessionId)
  const retryActive = observed?.retryActive === true
  const mode = overview.maintenance.mode
  const working =
    !read.offline &&
    snapshot.activities.some((value) => value.owner === sessionId && value.status === 'running')
  const state = exhausted
    ? 'silenced'
    : retryActive
      ? 'retrying'
      : mode === 'silenced' || pending !== undefined
        ? 'silenced'
        : working
          ? 'working'
          : 'normal'
  const detail = exhausted
    ? '上下文管理已触顶'
    : retryActive || mode === 'silenced' || pending !== undefined
      ? (observed?.message ?? pending?.message)
      : read.offline
        ? '离线只读结果；没有活运行订阅'
        : undefined
  return {
    owner: sessionId,
    statistics: readStatistics(overview),
    ...(current === null
      ? {}
      : { contextTokens: correctedTokens(current.inputTokens, current.tokenCorrection) }),
    ...(!read.offline &&
    (state === 'normal' || state === 'working') &&
    current?.kind === 'context' &&
    observed?.comparison?.contextMeasurementActivityId === current.activityId
      ? { comparison: observed.comparison }
      : {}),
    stale: false,
    state,
    retryActive,
    exhausted,
    canRequestRollover: !read.offline && (state === 'normal' || state === 'working'),
    maintenanceInstructionActivityId: overview.maintenance.instruction?.activityId,
    retryable:
      !read.offline &&
      state === 'silenced' &&
      !exhausted &&
      !retryActive &&
      (mode === 'silenced' || pending !== undefined),
    ...(detail === undefined ? {} : { message: detail }),
  }
}
