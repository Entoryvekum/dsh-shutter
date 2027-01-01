import { correctedDelta } from '../economics/token-correction.js'
import { checkpointForLevel } from '../economics/retention-lifetime.js'
import type { BlockPage, CurrentBlock } from '../storage/maintenance/block-types.js'
import type { HistoryAnchorReference } from '../storage/core/source-types.js'
import type { BlockSample } from '../storage/accounting/economic-model.js'
import type { Overview } from '../storage/reads/overview.js'
import type { SummaryTaskPage } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskPage } from '../storage/reads/decision-task-reads.js'
import type { CallDetails } from '../storage/reads/call-detail-reads.js'

/** Selected SQL views, not a rebuilt whole-session snapshot or a cross-read transaction. */
export interface ShutterStatus {
  readonly overview: Overview
  readonly blocks: BlockPage
  readonly summaryTasks: SummaryTaskPage | null
  readonly decisionTasks: DecisionTaskPage | null
  readonly detail: CallDetails | null
}

export interface StatusPages {
  readonly blocks: ShutterStatus['blocks'] | null
  readonly summaryTasks: ShutterStatus['summaryTasks']
  readonly decisionTasks: ShutterStatus['decisionTasks']
  readonly more?: () => Promise<StatusPages>
}

export interface StatusLifecycle {
  readonly level: number
  readonly remainingRatio: number
  readonly expired: boolean
}
export interface StatusBlock {
  readonly number: number
  readonly prepared: boolean
  readonly representation: CurrentBlock['representation']
  readonly lifecycle: StatusLifecycle | undefined
  readonly rawTokens: number | undefined
  readonly reducedTokens: number | undefined
  readonly distilledTokens: number | undefined
  readonly minimalTokens: number | undefined
  readonly sample: BlockSample | null
}

/** Pure current display budget from this page's accepted ORIGINAL history clock. No quality
 * input length or threshold comparison creates an expiry; the actual expiry reference does. */
export function projectBlockLifecycle(
  block: CurrentBlock,
  history: HistoryAnchorReference | null,
  correction?: number,
): StatusLifecycle | undefined {
  if (block.rating === null || history === null) return undefined
  const rated = block.rating.ratedAtTokens
  const current = history.reading.tokens
  const level = block.rating.retentionLevel
  if (!Number.isSafeInteger(rated) || rated < 0 || !Number.isSafeInteger(current) || current < 0)
    throw new Error('Invalid original lifecycle clock')
  const threshold = checkpointForLevel(level)
  const left = BigInt(threshold) - BigInt(correctedDelta(current - rated, correction))
  const remainingRatio =
    threshold === 0 || left <= 0n ? 0 : left >= BigInt(threshold) ? 1 : Number(left) / threshold
  return Object.freeze({ level, remainingRatio, expired: block.expiryActivityId !== null })
}
function difference(left: number, hidden: number): number {
  if (!Number.isSafeInteger(left) || left < 0 || !Number.isSafeInteger(hidden) || hidden < 0)
    throw new Error('Invalid accepted absolute block reading')
  return left - hidden // Signed differences are real observations, not clamped estimates.
}
/** Pure R04 projection of one selected Block sample. Summary completion and current waiting
 * membership never erase original evidence; absent four-tier fields remain unavailable. */
export function projectStatusBlock(
  block: CurrentBlock,
  history: HistoryAnchorReference | null,
  correction?: number,
): StatusBlock {
  const raw = block.sample
  const full =
    raw !== null && raw.reducedContextTokens !== null && raw.minimalContextTokens !== null
      ? raw
      : null
  if (
    full !== null &&
    (full.blockNumber !== block.blockNumber ||
      full.reducedContextTokens === null ||
      full.minimalContextTokens === null)
  )
    throw new Error('Complete block sample lost its four actual readings')
  if (raw !== null && raw.blockNumber !== block.blockNumber)
    throw new Error('Block sample belongs to a different block')
  return Object.freeze({
    number: block.blockNumber,
    prepared: block.summary !== null,
    representation: block.representation,
    lifecycle: projectBlockLifecycle(block, history, correction),
    rawTokens: raw === null ? undefined : difference(raw.rawContextTokens, raw.hiddenContextTokens),
    reducedTokens:
      full === null ? undefined : difference(full.reducedContextTokens!, full.hiddenContextTokens),
    distilledTokens: block.distillation
      ? difference(block.distillation.contextTokens, block.distillation.hiddenTokens)
      : undefined,
    minimalTokens:
      full === null ? undefined : difference(full.minimalContextTokens!, full.hiddenContextTokens),
    sample: raw,
  })
}
