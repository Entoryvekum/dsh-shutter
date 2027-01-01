import type { StoredDistillation } from '../maintenance/block-types.js'
import type { RequestControlOverrides } from '../../call/request-controls.js'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  ForegroundGenerationOptions,
  MaintenanceGenerationOptions,
} from '../accounting/call-types.js'
import type {
  ActivityBasis,
  ActivityId,
  ActivityKind,
  BlockNumber,
  EconomicStatus,
  JsonValue,
  RawCut,
  RetentionLevel,
  RouteId,
} from '../primitives.js'
import type {
  BlockSample,
  NormalHotEvidence,
  PriceRule,
  TierBoundary,
  WaitingGroupTail,
} from '../accounting/economic-model.js'
import type { CallCacheInput, MaintenanceResponse } from '../accounting/call-types.js'
import type { DecisionChoice, MaintenanceInstruction } from '../maintenance/maintenance-types.js'
import type { InitialRoute, SessionIdentity, SessionPaths } from '../core/store-types.js'
import type { PayloadValue, RawRef, RawRefRange, ReadPayloads } from '../core/source-types.js'
import type { StoreClosure } from '../core/file-resource.js'

/** Fixed source positions, not FK identities or a persisted reconstruction checkpoint. */
export interface ReconstructionBoundary {
  readonly source: SessionIdentity & { readonly enrollmentActivityId: ActivityId }
  readonly S: ActivityBasis
  readonly C: RawCut
  readonly T: ActivityBasis
  readonly allocationFloor: ActivityBasis
}
type CompletingKind =
  'foreground-request-end' | 'summary-batch-end' | 'maintenance-call-end' | 'decision'
export type SourceActivity<K extends ActivityKind> = {
  readonly kind: K
  readonly activityId: ActivityId
  readonly resultOfActivityId: K extends CompletingKind
    ? ActivityId
    : K extends 'raw-event'
      ? ActivityId | null
      : null
}
export interface RouteSource {
  readonly routeId: RouteId
  readonly provider: string
  readonly model: string
}
export interface InheritanceOwnerSource {
  readonly ownerSessionId: string
  readonly rawEnd: RawCut
}
export interface RatingSource {
  readonly blockNumber: BlockNumber
  readonly retentionLevel: RetentionLevel
  readonly foregroundHistoryMeasurementActivityId: ActivityId
}
export interface ForegroundEndSource {
  readonly startActivityId: ActivityId
  readonly endKind: 'committed' | 'abandoned'
  readonly pullObserved: boolean | null
  readonly endPayloadId: string | null
}
/** Original qualification and classification are facts. Target ordinals are deliberately absent. */
export interface SettlementSource {
  readonly routeId: RouteId
  readonly hasBillingEvidence: boolean
  readonly priceActivityId: ActivityId | null
  readonly tierOrdinal: number | null
}
export type StoredInputPart = { readonly ordinal: number } & (
  | { readonly sourceEventActivityId: ActivityId }
  | { readonly payloadId: string }
  | { readonly responseEndActivityId: ActivityId }
)
export interface FrozenDecisionSource {
  readonly decisionKey: string
  readonly Hkv: number | null
  readonly Hquality: number | null
  readonly J: number | null
  readonly Bnow: number | null
  readonly Kcache: number | null
  readonly HStatus: EconomicStatus
  readonly qualityStatus: EconomicStatus
  readonly JStatus: EconomicStatus
  readonly BStatus: EconomicStatus
  readonly KStatus: EconomicStatus
  readonly modelRule: string
  readonly netMeasurementActivityId: ActivityId | null
}
export interface DecisionCacheEvidenceSource {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly postTierOrdinal: number | null
  readonly referenceStatus: 'none' | 'observed' | 'uncertain'
  readonly referenceInputHash: string | null
  readonly sharedPrefixTokens: number | null
  readonly rewritePosition: number
  readonly rebuildTokens: number | null
  readonly intersectionStatus: 'none' | 'known' | 'unknown'
  readonly referenceAlternativesJson: string | null
}
export interface DecisionTierTermSource {
  readonly tierOrdinal: number
  readonly boundarySettlementActivityId: ActivityId | null
  readonly previewMeasurementActivityId: ActivityId | null
  readonly supportStartActivityId: ActivityBasis
  readonly priorEvidenceCalls: number
  readonly inputTokens: number
  readonly normalMissTokens: number | null
  readonly hotReferenceInputHash: string | null
  readonly outputMeasurementActivityId: ActivityId | null
  readonly termStatus: EconomicStatus | 'unsupported-prefix'
}
export interface DecisionUncachedTargetSource {
  readonly blockNumber: BlockNumber
  readonly classification: 'uncached' | 'cached' | 'excluded-boundary' | 'unknown'
  readonly rangeStart: number
  readonly rangeEnd: number
}
export interface LocalMeasurementSource {
  readonly kind: 'call' | 'context' | 'plan' | 'after'
  readonly dependsOnActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly controlOverrides: RequestControlOverrides
  readonly inputTokens: number
  readonly reasoningTokens: number | null
  readonly visibleOutputTokens: number | null
  readonly cacheRead: number | null
  readonly cacheWrite: number | null
  readonly priceActivityId: ActivityId | null
  readonly tierOrdinal: number | null
  readonly foregroundHistoryMeasurementActivityId: ActivityId | null
  readonly baselineMeasurementActivityId: ActivityId | null
  readonly decisionTaskStartActivityId: ActivityId | null
}
export type EnrollmentSource = SourceActivity<'enrollment'>
export type PriceSource = SourceActivity<'price-adoption'> & { readonly rule: PriceRule }

/** Each actual kind owns only its immutable source group. Starts never export the parent's
 * mutable end columns, so overlapping prefix/summary batches retain byte-identical facts. */
export type ReconstructionFact =
  | (SourceActivity<'raw-event'> & {
      readonly raw: RawRef
      readonly original: { readonly blockNumber: BlockNumber } | null
      readonly userInput: { readonly eventActivityId: ActivityId } | null
      readonly openedTools: readonly { readonly toolCallId: string }[]
      readonly closedTools: readonly {
        readonly eventActivityId: ActivityId
        readonly toolCallId: string
      }[]
      readonly foregroundEnd: ForegroundEndSource | null
      readonly settlement: SettlementSource | null
      readonly receipt: {
        readonly decisionActivityId: ActivityId
        readonly blockNumber: BlockNumber
      } | null
      readonly ratings: readonly RatingSource[]
      readonly tierBoundaries: readonly TierBoundary[]
    })
  | EnrollmentSource
  | (SourceActivity<'block-seal'> & {
      readonly blockNumber: BlockNumber
      readonly endRaw: RawRef
      readonly foregroundHistoryMeasurementActivityId: ActivityId
    })
  | (SourceActivity<'foreground-request-start'> & {
      readonly routeId: RouteId
      readonly inputBasisActivityId: ActivityBasis
      readonly generationOptions: ForegroundGenerationOptions
      readonly inputOverridePayloadId: string | null
      readonly cache: CallCacheInput
      readonly hot: NormalHotEvidence
    })
  | (SourceActivity<'foreground-request-end'> & { readonly end: ForegroundEndSource })
  | (SourceActivity<'summary-batch-start'> & {
      readonly sourceEndActivityId: ActivityId
      readonly basisActivityId: ActivityBasis
      readonly instructionPayloadId: string
      readonly blockNumbers: readonly BlockNumber[]
    })
  | (SourceActivity<'summary-batch-end'> & {
      readonly batchStartActivityId: ActivityId
      readonly results: readonly {
        readonly blockNumber: BlockNumber
        readonly reducedPayloadId: string
        readonly minimalPayloadId: string
        readonly auditPayloadId: string
        readonly acceptedAtValidationActivityId: ActivityId
      }[]
      readonly ratings: readonly RatingSource[]
    })
  | (SourceActivity<'maintenance-call-start'> & {
      readonly taskStartActivityId: ActivityId
      readonly routeId: RouteId
      readonly generationOptions: MaintenanceGenerationOptions
      readonly baseCallStartActivityId: ActivityId | null
      readonly parts: readonly StoredInputPart[]
      readonly cache: CallCacheInput
    })
  | (SourceActivity<'maintenance-call-end'> & {
      readonly startActivityId: ActivityId
      readonly endKind: 'complete' | 'error' | 'cancelled'
      readonly pullObserved: boolean | null
      readonly response: MaintenanceResponse
    })
  | (SourceActivity<'summary-validation'> & {
      readonly callEndActivityId: ActivityId
      readonly diagnostic: JsonValue
      readonly targets: readonly {
        readonly blockNumber: BlockNumber
        readonly status: 'accepted' | 'partial' | 'rejected' | 'retry-batch'
        readonly reason: JsonValue | null
      }[]
    })
  | (SourceActivity<'decision-task-start'> & {
      readonly contextMeasurementActivityId: ActivityId
      readonly foregroundHistoryMeasurementActivityId: ActivityId
      readonly schedulingRouteId: RouteId
      readonly force: boolean
      readonly targets: readonly {
        readonly blockNumber: BlockNumber
        readonly measurementActivityId: ActivityId
      }[]
    })
  | (SourceActivity<'decision'> & {
      readonly taskStartActivityId: ActivityId
      readonly record: FrozenDecisionSource
      readonly choices: readonly DecisionChoice<StoredDistillation>[]
      readonly authorizedBlockNumbers: readonly BlockNumber[]
      readonly cacheEvidence: readonly DecisionCacheEvidenceSource[]
      readonly tierTerms: readonly DecisionTierTermSource[]
      readonly uncachedTargets: readonly DecisionUncachedTargetSource[]
      readonly ratings: readonly RatingSource[]
    })
  | (SourceActivity<'local-measurement'> & {
      readonly measurement: LocalMeasurementSource
      readonly completion: {
        readonly receiptActivityId: ActivityId
        readonly decisionActivityId: ActivityId
      } | null
    })
  | (SourceActivity<'foreground-history-measurement'> & {
      readonly dependsOnActivityId: ActivityId
      readonly tokens: number
      readonly anchorStartSeq: number
      readonly conversionBoundarySeq: number
      readonly anchorOffset: number
    })
  | (SourceActivity<'block-measurement'> & {
      readonly sample: BlockSample
      readonly interval: {
        readonly measurementActivityId: ActivityId
        readonly exitActivityId: ActivityId | null
      } | null
    })
  | (SourceActivity<'provider-measurement'> & {
      readonly dependsOnActivityId: ActivityId
      readonly priceActivityId: ActivityId | null
      readonly tierOrdinal: number | null
      readonly uncachedInput: number | null
      readonly cacheRead: number | null
      readonly cacheWrite: number | null
      readonly output: number | null
    })
  | (SourceActivity<'block-expiry'> & {
      readonly blockNumber: BlockNumber
      readonly ratingActivityId: ActivityId
      readonly foregroundHistoryMeasurementActivityId: ActivityId
    })
  | PriceSource
  | (SourceActivity<'maintenance-instruction'> & { readonly instruction: MaintenanceInstruction })
  | (SourceActivity<'before-adoption'> & {
      readonly decisionActivityId: ActivityId
      readonly measurementActivityId: ActivityId
    })

export interface InitializationRootSource {
  readonly enrollment: EnrollmentSource
  readonly price: PriceSource
  readonly route: RouteSource
  readonly zeroGroups: readonly WaitingGroupTail[]
}
export type ReadReconstructionSourceBatch =
  | {
      readonly kind: 'prefix'
      readonly boundary: ReconstructionBoundary
      readonly afterActivityId: ActivityBasis
      readonly limit: number
    }
  | {
      readonly kind: 'summary-continuation'
      readonly boundary: ReconstructionBoundary
      readonly batchStartActivityIds: readonly ActivityId[]
    }
  | {
      readonly kind: 'original-prices'
      readonly boundary: ReconstructionBoundary
      readonly callStartActivityIds: readonly ActivityId[]
    }
  | { readonly kind: 'initialization-root'; readonly boundary: ReconstructionBoundary }
export type CallPriceBinding = {
  readonly callStartActivityId: ActivityId
  readonly priceActivityId: ActivityId
}
export type ReconstructionSourceBatch =
  | {
      readonly kind: 'prefix'
      readonly boundary: ReconstructionBoundary
      readonly facts: readonly ReconstructionFact[]
      readonly routes: readonly RouteSource[]
      readonly nextAfterActivityId: ActivityBasis
      readonly hasMore: boolean
    }
  | {
      readonly kind: 'summary-continuation'
      readonly boundary: ReconstructionBoundary
      readonly facts: readonly ReconstructionFact[]
      readonly routes: readonly RouteSource[]
    }
  | {
      readonly kind: 'original-prices'
      readonly boundary: ReconstructionBoundary
      readonly bindings: readonly CallPriceBinding[]
      readonly prices: readonly PriceSource[]
      readonly routes: readonly RouteSource[]
    }
  | {
      readonly kind: 'initialization-root'
      readonly boundary: ReconstructionBoundary
      readonly root: InitializationRootSource
      readonly inheritanceOwners: readonly InheritanceOwnerSource[]
    }

/** These signatures describe actual source IO only; no construction permission or publication. */
export interface ReconstructionSourceResource {
  readonly paths: SessionPaths
  readonly ready: Promise<ReconstructionBoundary['source']>
  readRawRefs(input: RawRefRange): Promise<readonly RawRef[]>
  readRecoveryAnchor(input: { readonly rawEnd: RawCut }): Promise<RawRef | null>
  captureReconstructionSource(input: { readonly rawEnd: RawCut }): Promise<ReconstructionBoundary>
  readReconstructionSourceBatch(
    input: ReadReconstructionSourceBatch,
  ): Promise<ReconstructionSourceBatch>
  readPayloads(input: ReadPayloads): Promise<readonly PayloadValue[]>
  readonly closed: Promise<StoreClosure>
  close(): Promise<StoreClosure>
}

/** Complete operation material, never a persistent dump/table protocol. The sole selector
 * determines which original facts are legal; a caller cannot replace derived projections. */
export interface TargetReconstructionInput {
  readonly mode: 'child' | 'same-session'
  readonly boundary: ReconstructionBoundary
  readonly facts: readonly ReconstructionFact[]
  readonly routes: readonly RouteSource[]
  readonly inheritanceOwners: readonly InheritanceOwnerSource[]
  readonly callPrices: readonly CallPriceBinding[]
  readonly initializationRoot: InitializationRootSource
  readonly payloads: readonly PayloadValue[]
  readonly rawPrefix: readonly unknown[]
  readonly initialRoutes: readonly InitialRoute[] | null
}
/** The sole pure selector's result. Source/target references remain actual identities;
 * selected facts replace the full material array rather than retaining a second snapshot. */
export interface SelectedReconstructionFacts {
  readonly facts: readonly ReconstructionFact[]
  readonly routes: readonly RouteSource[]
  readonly payloads: readonly PayloadValue[]
  readonly inheritanceOwners: readonly InheritanceOwnerSource[]
  readonly callPrices: readonly CallPriceBinding[]
  readonly enrollment:
    | { readonly kind: 'inherited'; readonly activityId: ActivityId }
    | { readonly kind: 'new-child'; readonly routes: readonly InitialRoute[] }
}
export interface PreparedTargetReconstruction extends SelectedReconstructionFacts {
  readonly mode: TargetReconstructionInput['mode']
  readonly boundary: ReconstructionBoundary
  readonly initializationRoot: InitializationRootSource
  /** Validated public events retain persisted object order; canonical encoding is only for identity. */
  readonly rawPrefix: readonly SessionEvent[]
}
export interface ConstructedTarget {
  readonly identity: ReconstructionBoundary['source']
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
  readonly sourceBoundary: ReconstructionBoundary
}
