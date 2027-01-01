import type { StoreCommit } from '../core/store-types.js'
import type { ActivityId, ActivityBasis, RawCut, BlockNumber } from '../primitives.js'
import type { RequestControlOverrides } from '../../call/request-controls.js'
import type { HistoryReading, HistoryAnchorReference, RawRef } from '../core/source-types.js'
import type {
  BlockSample,
  EconomicInterval,
  VolumeSummary,
  SessionStatistics,
} from './economic-model.js'
import type { CapturedBlock } from '../maintenance/block-types.js'

/** Fixed ordinary context/history measurements and one-view precheck selections. No implicit recapture. */
export interface ContextReading {
  readonly dependsOnActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly controlOverrides: RequestControlOverrides
  readonly inputTokens: number
}

export type HistorySource =
  | { readonly dependsOnActivityId: ActivityId; readonly reading: HistoryReading }
  | { readonly measurementActivityId: ActivityId }

export type BlockReading = Omit<
  BlockSample,
  'activityId' | 'contextMeasurementActivityId' | 'basisActivityId' | 'distilledContextTokens'
>

export interface ContextSourceInput {
  readonly context: ContextReading
  readonly history: HistorySource
}

export interface AcceptPrecheck extends ContextSourceInput {
  readonly blocks: readonly BlockReading[]
}

export interface PrecheckAcceptance {
  readonly contextMeasurementActivityId: ActivityId
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly samples: readonly BlockSample[]
  readonly intervals: readonly EconomicInterval[]
}

export interface AcceptVolumeSamples {
  readonly contextMeasurementActivityId: ActivityId
  readonly blocks: readonly BlockReading[]
}

export interface VolumeAcceptance {
  readonly samples: readonly BlockSample[]
  readonly volume: VolumeSummary
}

export interface AcceptedQualityMeasurement {
  readonly tokenCorrection?: number
  readonly activityId: ActivityId
  readonly kind: 'context' | 'after'
  readonly basisActivityId: ActivityBasis
  readonly dependsOnActivityId: ActivityId
  readonly inputTokens: number
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly baselineMeasurementActivityId: ActivityId
}

export interface CurrentQuality {
  readonly current: AcceptedQualityMeasurement | null
  readonly baseline: AcceptedQualityMeasurement | null
  /** NULL proves this same consistent view has no accepted first exhaustion fact. */
  readonly firstExhaustion: AcceptedQualityMeasurement | null
}

export interface CaptureContextInput {
  /** Real synchronously fixed DSH prefix; a different SQL intake cut rejects instead of drifting forward. */
  readonly rawEnd: RawCut
  /** Business-selected narrow targets/model blocks, never a request to scan all historical blocks. */
  readonly blockNumbers: readonly BlockNumber[]
}

/** A closed execution-domain selection after accepting this actual ordinary context/history.
 * It does not select a new input or grant task/model execution permission. */
export interface ReadPrecheckTargets {
  readonly contextMeasurementActivityId: ActivityId
  readonly purpose: 'samples' | 'economic' | 'summary' | 'batches'
  /** Exclusive lower seal already owned by this session's live summary queue. */
  readonly afterSeal?: ActivityId
}

export interface SummarySelection {
  readonly context: Pick<ContextReading, 'basisActivityId'>
  readonly sourceEndActivityId: ActivityId | null
  readonly blockNumbers: readonly BlockNumber[]
}

export interface MissingRecoveryVolume {
  readonly captured: CapturedBlock
  readonly context: AcceptedQualityMeasurement
  readonly rawEnd: RawCut
  readonly controlOverrides: RequestControlOverrides
}

export interface SummaryBatchTargets {
  readonly initial: SummarySelection | null
  readonly pending: readonly {
    readonly blockNumber: BlockNumber
    readonly sealActivityId: ActivityId
    readonly volume: number | MissingRecoveryVolume
  }[]
}

interface PrecheckTargetView {
  /** This read's accepted tail, distinct from context.basisActivityId (original b_I). */
  readonly basisActivityId: ActivityBasis
  readonly context: AcceptedQualityMeasurement & { readonly kind: 'context' }
  /** Current accepted quality period in this same view, distinct from original I's period. */
  readonly quality: CurrentQuality
  readonly rawEnd: RawCut
  readonly statistics: SessionStatistics
  readonly volume: VolumeSummary
}

export type PrecheckTargets = PrecheckTargetView &
  (
    | { readonly purpose: 'samples'; readonly blocks: readonly CapturedBlock[] }
    | {
        readonly purpose: 'economic'
        readonly retryAfterEconomicRefusal: boolean
        readonly missing: readonly CapturedBlock[]
        readonly candidates: readonly {
          readonly block: CapturedBlock
          readonly interval: EconomicInterval
          readonly distilledText?: string
          readonly targetRepresentation: 'reduced' | 'minimal' | 'distilled' | 'hidden'
        }[]
      }
    | ({ readonly purpose: 'summary' } & SummarySelection)
    | ({ readonly purpose: 'batches' } & SummaryBatchTargets)
  )

/** A detached read DTO for this ordered operation only. It is never persisted as a snapshot,
 * completion shell, publication watermark or new task identity. */
export interface ContextCapture {
  readonly quality: CurrentQuality
  /** Content view b_I; later economic capture b_E has a different explicit owner. */
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
  readonly dependsOnActivityId: ActivityId | null
  readonly firstManagedRawBoundary: RawCut
  readonly blocks: readonly CapturedBlock[]
  /** Current last genuinely started open block; no placeholder or future marker is borrowed. */
  readonly openBlock: CapturedBlock | null
  readonly historyAnchor: HistoryAnchorReference | null
  /** Complete K1..rawEnd verification window; first history measurement needs its real full initial prefix. */
  readonly historyWindow: readonly RawRef[]
  readonly statistics: SessionStatistics
  readonly volume: VolumeSummary
}

/** The last real new source from the single precheck transaction; a replay has no change. */
export type PrecheckChange = StoreCommit & {
  readonly kind:
    'local-measurement' | 'foreground-history-measurement' | 'block-measurement' | 'block-expiry'
}
