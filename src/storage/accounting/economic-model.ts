import type {
  ActivityId,
  ActivityBasis,
  BlockNumber,
  BlockRepresentation,
  RouteId,
} from '../primitives.js'

/** Original economic facts and aggregate values, shared by SQL and pure calculations. */
export interface PriceTier {
  readonly tierOrdinal: number
  readonly lowerBoundTokens: number
  /** Same currency per token. Config, SQL and pure calculations do not apply a per-million conversion. */
  readonly hitPrice: number
  readonly missPrice: number
  readonly outputPrice: number
}

export interface PriceRuleInput {
  /** Model token estimate per local recipe token; omission means one. */
  readonly tokenCorrection?: number
  /** Same currency, once per whole authorized batch; it is not a real provider bill. */
  readonly fixedCost: number
  readonly tiers: readonly PriceTier[]
}

export interface PriceRule extends PriceRuleInput {
  readonly activityId: ActivityId
  readonly routeId: RouteId
}

export interface VolumeSummary {
  /** U1-V: signed sum of each first raw-hidden sample, including protected blocks. */
  readonly pendingTokens: number
  readonly pendingMeasurements: number
}

export interface SessionStatistics {
  readonly sealedBlocks: number
  readonly summarizedBlocks: number
  readonly reducedBlocks: number
  readonly minimalBlocks: number
  readonly hiddenBlocks: number
  readonly completedCompressions: number
  /** Signed current known-candidate Q; never clamped at the measurement boundary. */
  readonly compressibleTokens: number
  /** U1-W only: sum of max(0, raw-hidden) for unprotected unprepared intervals. */
  readonly unpreparedWaitingTokens: number
}

export interface BlockSample {
  readonly activityId: ActivityId
  readonly blockNumber: BlockNumber
  readonly contextMeasurementActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly ratingActivityId: ActivityId | null
  readonly sourceRepresentation: BlockRepresentation
  readonly rawContextTokens: number
  readonly reducedContextTokens: number | null
  readonly minimalContextTokens: number | null
  readonly hiddenContextTokens: number
  /** Independent prefix reading; this is never a cache coordinate in the full input. */
  readonly prefixContextTokens: number
}

export interface EconomicInterval {
  readonly sample: BlockSample
  /** The theoretical entry is sample.basis; installation is sample.activityId. */
  readonly exitActivityId: ActivityId | null
}

export interface WaitingGroupTail {
  readonly activityId: ActivityId | null
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId
  readonly tierOrdinal: number
  readonly compressibleTokens: number
  readonly unpreparedWaitingTokens: number
  readonly compressibleTokenCalls: number
  readonly unpreparedTokenCalls: number
}

/** An endpoint is an acceptance position, not necessarily a surviving activity FK after fork. */
export interface EvidenceBound {
  readonly position: ActivityBasis
  readonly comparison: '<' | '<='
}

export interface SettlementEvidence {
  readonly eventActivityId: ActivityId
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly tierOrdinal: number | null
  readonly routeEvidenceOrdinal: number | null
  readonly priceEvidenceOrdinal: number | null
  readonly groupEvidenceOrdinal: number | null
}

export interface ProviderQuantities {
  readonly uncachedInput: number
  readonly cacheRead: number
  readonly cacheWrite: number
  /** Includes reasoning; do not add reasoning a second time. */
  readonly output: number
}

export interface QualityUsageGroup extends ProviderQuantities {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly tierOrdinal: number | null
  readonly unresolvedCalls: number
}

export interface CacheAlternative {
  readonly qualification: 'observed' | 'uncertain' | 'none'
  readonly referenceInputHash: string | null
  readonly sharedPrefixTokens: number | null
}

export interface NormalHotEvidence {
  readonly status: 'no-prior' | 'known' | 'unsupported-prefix' | 'unknown'
  readonly referenceInputHash: string | null
  readonly referenceInputTokens: number | null
  readonly normalMissTokens: number | null
}

export interface TierBoundary {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId
  readonly resetActivityId: ActivityId
  readonly tierOrdinal: number
  readonly crossingSettlementActivityId: ActivityId
  readonly inputTokens: number
  readonly normalMissTokens: number | null
  readonly hotReferenceInputHash: string | null
  /** R-01: unknown still occupies the first-real-crossing key. */
  readonly supportStatus: 'hot-append' | 'unsupported-prefix' | 'unknown'
}

export interface RouteIdentity {
  readonly provider: string
  readonly model: string
}
