import type {
  ActivityId,
  ActivityBasis,
  JsonValue,
  BlockNumber,
  RawCut,
  RouteId,
  RetentionLevel,
  BlockRepresentation,
} from '../primitives.js'
import type { RawRef, HistoryAnchorReference } from '../core/source-types.js'
import type {
  Distillation,
  TaskPreparationBlock,
  PreparedSummaryReference,
  CurrentBlockRating,
} from './block-types.js'
import type {
  AcceptedQualityMeasurement,
  ContextSourceInput,
  HistorySource,
} from '../accounting/context-types.js'
import type {
  RouteIdentity,
  BlockSample,
  EconomicInterval,
  PriceRule,
  NormalHotEvidence,
} from '../accounting/economic-model.js'
import type { PreparationAudit } from '../../maintenance/preparation-records.js'
import type { FixedContextPlanReading } from '../../measurement/fixed-context-types.js'
import type {
  QualityMeasurement,
  QualityContributionInput,
  QualityContribution,
} from '../../economics/quality.js'
import type { CacheRoute, CacheEconomics } from '../../economics/cache.js'
import type {
  TierPreviewEvidence,
  TierCorrectionInput,
  TierCorrectionEvidence,
  TierCorrectionResult,
} from '../../economics/tier-correction.js'
import type { ActualHotReference, CallInputSource } from '../accounting/call-types.js'
import type { SelectedWaitingInput, WaitingAmounts } from '../../economics/history.js'
import type { EconomicComparison } from '../../economics/comparison.js'
import type { RequestControlOverrides } from '../../call/request-controls.js'

/** Summary/decision and authorized application contracts. Completion is an accepted fact, never a stage flag. */
/** A retry names immutable original sources; its still-missing subset is selected once in begin. */
export type BeginSummaryBatch =
  | {
      readonly kind: 'fresh'
      readonly sourceEndActivityId: ActivityId
      readonly basisActivityId: ActivityBasis
      readonly instruction: JsonValue
      readonly blockNumbers: readonly BlockNumber[]
    }
  | { readonly kind: 'retry'; readonly retryOfBatchStartActivityId: ActivityId }

export interface SummaryBatchStart {
  readonly batchStartActivityId: ActivityId
  readonly sourceEndActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly instructionPayloadId: string
  readonly blockNumbers: readonly BlockNumber[]
}

export interface ReadMaintenanceTaskPreparation {
  readonly taskStartActivityId: ActivityId
}

interface TaskPreparationSource {
  readonly taskStartActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
}

export interface SummaryTaskPreparation extends TaskPreparationSource {
  readonly purpose: 'summary'
  readonly sourceEndActivityId: ActivityId
  readonly sourceEndRaw: RawRef
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly instructionPayloadId: string
  readonly targets: readonly TaskPreparationBlock[]
}

export interface DecisionTaskPreparation extends TaskPreparationSource {
  readonly openBlock: BlockNumber | null
  readonly latestUserBlock: BlockNumber | null
  readonly purpose: 'decision'
  readonly context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  readonly history: HistoryAnchorReference
  readonly schedulingRoute: RouteIdentity & { readonly routeId: RouteId }
  readonly force: boolean
  /** This rating is bound to sample.ratingActivityId, never today's block rating or task clock. */
  readonly targets: readonly (TaskPreparationBlock & {
    readonly sample: BlockSample
    readonly summary: PreparedSummaryReference
    readonly rating: CurrentBlockRating
  })[]
}

/** Sources for a new real execution; an already completed task is rejected. A cold unfinished
 * task alone does not grant execution ownership. Large bodies remain addressed cold reads. */
export type MaintenanceTaskPreparation = SummaryTaskPreparation | DecisionTaskPreparation

export type SummaryValidationStatus = 'accepted' | 'partial' | 'rejected' | 'retry-batch'

export interface RecordSummaryValidation {
  readonly callEndActivityId: ActivityId
  readonly diagnostic: JsonValue
  readonly targets: readonly {
    readonly blockNumber: BlockNumber
    readonly status: SummaryValidationStatus
    readonly reason: JsonValue | null
  }[]
}

export interface SummaryValidation {
  readonly validationActivityId: ActivityId
}

export interface CompleteSummary {
  readonly batchStartActivityId: ActivityId
  readonly results: readonly {
    readonly blockNumber: BlockNumber
    readonly acceptedAtValidationActivityId: ActivityId
    readonly reduced: string
    readonly minimal: string
    readonly retentionLevel: RetentionLevel
    readonly audit: PreparationAudit
  }[]
}

export interface SummaryCompletion {
  readonly completionActivityId: ActivityId
  readonly foregroundHistoryMeasurementActivityId: ActivityId
}

/** One actual decision task selects existing continuous samples; it never resamples them. */
export interface BeginDecisionTask {
  readonly contextMeasurementActivityId: ActivityId
  readonly schedulingRoute: RouteIdentity
  readonly force: boolean
  readonly targets: readonly {
    readonly blockNumber: BlockNumber
    readonly measurementActivityId: ActivityId
  }[]
}

export interface DecisionTaskStart {
  readonly taskStartActivityId: ActivityId
  readonly contextMeasurementActivityId: ActivityId
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly schedulingRouteId: RouteId
  readonly force: boolean
  readonly targets: BeginDecisionTask['targets']
}

/** Complete final model choices, never an authorization or a caller-selected economic subset. */
export type DecisionChoice<T = Distillation> = {
  readonly blockNumber: BlockNumber
  readonly hash: string
  readonly distillation?: T | undefined
} & (
  | { readonly targetRepresentation: 'hidden'; readonly retentionLevel: null }
  | {
      readonly targetRepresentation: Exclude<BlockRepresentation, 'hidden'>
      readonly retentionLevel: 1 | 2 | 3 | 4
    }
)

/** The sole Native producer's actual same-I plan reading; no second input/measurement wrapper. */
export type DecisionPlanReading = FixedContextPlanReading

export interface ReadDecisionTaskSource {
  readonly taskStartActivityId: ActivityId
  readonly callEndActivityId: ActivityId
  readonly choices: readonly DecisionChoice[]
}

export interface DecisionTargetSource {
  readonly choice: DecisionChoice
  readonly interval: EconomicInterval
}

/** Pure current read of an unfinished task's immutable original sources. New ordinary readings
 * do not replace context; current mutable quality totals must still belong to this baseline. */
export interface DecisionTaskSource extends Omit<DecisionTaskStart, 'targets'> {
  readonly sessionId: string
  readonly enrollmentActivityId: ActivityId
  readonly schedulingRoute: RouteIdentity
  readonly context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  readonly rawEnd: RawCut
  readonly callEndActivityId: ActivityId
  readonly targets: readonly DecisionTargetSource[]
  readonly quality: {
    readonly current: QualityMeasurement
    readonly baseline: QualityMeasurement
    readonly firstExhaustion: QualityMeasurement | null
  }
}

/** Synchronous actual execution-owner knowledge, not persisted participation or exclusion state. */
export interface DecisionLiveReference {
  readonly startActivityId: ActivityId
  readonly participation: 'pulled' | 'unpulled'
}

export interface CaptureDecisionEconomics extends ReadDecisionTaskSource {
  readonly planInputTokens: number
  readonly liveReferences: readonly DecisionLiveReference[]
}

export type DecisionReferenceSource =
  | { readonly kind: 'none' }
  | { readonly kind: 'call'; readonly callStartActivityId: ActivityId }
  | { readonly kind: 'unassociated'; readonly raw: RawRef }

export type DecisionCacheAlternativeSource =
  | { readonly qualification: 'none'; readonly source: { readonly kind: 'none' } }
  | {
      readonly qualification: 'observed' | 'uncertain'
      readonly source: { readonly kind: 'call'; readonly callStartActivityId: ActivityId }
    }
  | {
      readonly qualification: 'uncertain'
      readonly source: { readonly kind: 'unassociated'; readonly raw: RawRef }
    }

export interface DecisionCacheRouteSource {
  readonly routeId: RouteId
  readonly route: RouteIdentity
  readonly price: PriceRule | null
  readonly referenceStatus: CacheRoute['referenceStatus']
  readonly alternatives: readonly DecisionCacheAlternativeSource[]
}

/** Only the preview's actual hot comparison remains external. All identity/endpoints belong
 * to this SQL source; its context is still m_I/b_I even when the economic bound b_E is newer. */
export interface DecisionPreviewSource extends Omit<
  TierPreviewEvidence,
  | 'hotStatus'
  | 'normalMissTokens'
  | 'hotReferenceInputHash'
  | 'previousInputTokens'
  | 'previousForegroundActivityId'
> {
  readonly reference: ActualHotReference
}

/** Internal input for the delegated same-transaction SQL reader, not a persistent read shell. */
export interface DecisionEconomicSelection {
  readonly basisActivityId: ActivityBasis
  readonly task: DecisionTaskSource
  readonly planInputTokens: number
  readonly liveReferences: readonly DecisionLiveReference[]
}

export interface DecisionEconomicSources {
  readonly basisActivityId: ActivityBasis
  readonly task: DecisionTaskSource
  readonly waiting: SelectedWaitingInput
  readonly tier: {
    readonly input: TierCorrectionInput
    readonly evidence: Omit<TierCorrectionEvidence, 'preview'>
    readonly previewSource: DecisionPreviewSource | null
  }
  readonly cache: { readonly routes: readonly DecisionCacheRouteSource[] }
  readonly inputs: readonly CallInputSource[]
  readonly quality: QualityContributionInput
}

/** Fixed ordinary-input economics uses actual m_I and original intervals, never a task/end
 * placeholder. A missing registered scheduling route is a SQL absence proof, not route 0. */
export interface CapturePrecheckEconomics {
  readonly contextMeasurementActivityId: ActivityId
  readonly schedulingRoute: RouteIdentity
  readonly targets: BeginDecisionTask['targets']
  readonly planInputTokens: number
  readonly liveReferences: readonly DecisionLiveReference[]
}

export interface PrecheckEconomicSources {
  readonly basisActivityId: ActivityBasis
  readonly context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  readonly rawEnd: RawCut
  readonly schedulingRoute: RouteIdentity & { readonly routeId: RouteId | null }
  readonly targets: readonly {
    readonly interval: EconomicInterval
    readonly targetRepresentation: Exclude<BlockRepresentation, 'raw'>
    readonly distilledReduction?: number
    readonly distilledText?: string
  }[]
  readonly waiting: WaitingAmounts
  readonly tier: {
    readonly input: Omit<TierCorrectionInput, 'routeId'> & { readonly routeId: RouteId | null }
    readonly evidence: Omit<TierCorrectionEvidence, 'preview'>
    readonly previewSource: DecisionPreviewSource | null
  }
  readonly cache: DecisionEconomicSources['cache']
  readonly inputs: readonly CallInputSource[]
  readonly quality: QualityContributionInput
}

/** Same-I Native readings only. Qualification, fixed prices and waiting amounts are sources. */
export interface PrecheckEconomicReading {
  readonly plan: DecisionPlanReading
  readonly routes: DecisionEconomicEvidence['routes']
  readonly preview: NormalHotEvidence | null
}

export interface PrecheckEconomicEvaluation {
  readonly H: WaitingAmounts
  readonly tier: TierCorrectionResult
  readonly cache: CacheEconomics
  readonly quality: QualityContribution
  readonly comparison: EconomicComparison
}

/** New-acceptance Native comparison witnesses. Qualification, original prices and amounts
 * belong to the fixed SQL sources, never these caller-supplied measurements. */
export interface DecisionEconomicEvidence {
  readonly basisActivityId: ActivityBasis
  readonly liveReferences: readonly DecisionLiveReference[]
  readonly routes: readonly {
    readonly routeId: RouteId
    readonly comparisons: readonly {
      readonly source: DecisionReferenceSource
      readonly referenceInputHash: string | null
      readonly sharedPrefixTokens: number | null
    }[]
  }[]
  readonly preview: NormalHotEvidence | null
}

export interface CompleteDecision extends ReadDecisionTaskSource {
  readonly plan: DecisionPlanReading | null
  readonly economics: DecisionEconomicEvidence | null
}

/** The accepted completion and permanent authorization facts; pending/application state may
 * already have advanced when a caller joins or replays this same completed task. */
export interface DecisionCompletion {
  readonly decisionActivityId: ActivityId
  readonly planMeasurementActivityId: ActivityId | null
  readonly authorizedBlockNumbers: readonly BlockNumber[]
}

/** Actual context adoption, kept distinct from the already-complete decision/plan. */
export type AdoptBefore = {
  readonly decisionActivityId: ActivityId
  readonly source:
    | { readonly kind: 'existing'; readonly measurementActivityId: ActivityId }
    | ({ readonly kind: 'reading' } & ContextSourceInput)
}

export interface BeforeAdoption {
  readonly decisionActivityId: ActivityId
  readonly measurementActivityId: ActivityId
  readonly adoptionActivityId: ActivityId
}

/** Explicit execution source only. Controls are cold material, never a normal status projection. */
export interface AdoptedBeforeSource {
  readonly measurement: AcceptedQualityMeasurement & { readonly kind: 'context' }
  readonly adoptionActivityId: ActivityId
  readonly rawEnd: RawCut
  readonly controlOverrides: RequestControlOverrides
}

export interface ApplicationTarget {
  readonly choice: DecisionChoice
  readonly originalSample: BlockSample
  readonly summary: PreparedSummaryReference
  readonly original: readonly RawRef[]
  readonly receipt: RawRef | null
}

export interface ApplicationSource {
  readonly decisionActivityId: ActivityId
  readonly decisionKey: string
  readonly taskStartActivityId: ActivityId
  readonly rateAtHistoryMeasurementActivityId: ActivityId
  readonly before: AdoptedBeforeSource | null
  readonly targets: readonly ApplicationTarget[]
}

export interface ReadPendingApplications {
  readonly decisionActivityId: ActivityId | null
}

export interface PendingApplications {
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
  readonly applications: readonly ApplicationSource[]
}

/** The last physical event has not entered SQL yet. SQL derives the actual after basis/FK;
 * controls come only from before, not from a copied delta interpreted at the new header. */
export interface AfterReading {
  readonly beforeMeasurementActivityId: ActivityId
  readonly rawEnd: RawCut
  readonly inputTokens: number
  readonly history: HistorySource
}

export interface AcceptReplacement {
  readonly decisionActivityId: ActivityId
  readonly blockNumber: BlockNumber
  readonly event: unknown
  readonly after: AfterReading | null
}

export interface ReplacementAcceptance {
  readonly raw: RawRef
  readonly decisionActivityId: ActivityId
  readonly blockNumber: BlockNumber
  readonly afterMeasurementActivityId: ActivityId | null
}

/** Real after identity and its original-before control path; after.NULL never means latest defaults. */
export interface ApplicationAfterReference {
  readonly measurement: AcceptedQualityMeasurement & { readonly kind: 'after' }
  readonly rawEnd: RawCut
  readonly decisionActivityId: ActivityId
  readonly decisionKey: string
  readonly before: Omit<AdoptedBeforeSource, 'controlOverrides'>
}

export type MaintenanceInstruction =
  | {
      readonly activityId: ActivityId
      readonly kind: 'silence'
      readonly resumesActivityId: null
      readonly referenceTaskStartActivityId: ActivityId | null
      readonly reasonJson: string | null
    }
  | {
      readonly activityId: ActivityId
      readonly kind: 'resume'
      readonly resumesActivityId: ActivityId
      readonly referenceTaskStartActivityId: null
      readonly reasonJson: string | null
    }

/** User admission only; quality/exhaustion and overall target readiness are separate later-domain facts. */
export interface MaintenanceMode {
  readonly mode: 'normal' | 'silenced'
  readonly instruction: MaintenanceInstruction | null
}

/** Each first silence is one real accepted choice; matching content must not merge independent choices. */
export interface AcceptSilence {
  readonly referenceTaskStartActivityId: ActivityId | null
  readonly reason: JsonValue | null
}

/** The actual silence identifies one successful resume; repeat acceptance must verify identical content. */
export interface AcceptResume {
  readonly resumesActivityId: ActivityId
  readonly reason: JsonValue | null
}
