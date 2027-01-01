import type {
  BlockNumber,
  ActivityId,
  RetentionLevel,
  RawSeq,
  BlockRepresentation,
  ActivityBasis,
  RawCut,
} from '../primitives.js'
import type { RawRef, HistoryReading, HistoryAnchorReference } from '../core/source-types.js'
import type { BlockSample } from '../accounting/economic-model.js'

/** Sealed block sources and current block projections; historical samples keep their own identities. */
/** A block starts at its true tag and ends at its true end. These are immutable original
 * source references, not a current surface or an input. */
export interface TaskPreparationBlock {
  readonly blockNumber: BlockNumber
  readonly hash: string
  readonly startRaw: RawRef
  readonly endRaw: RawRef
  readonly sealActivityId: ActivityId
  readonly original: readonly RawRef[]
}

export interface SealBlock {
  readonly blockNumber: BlockNumber
  /** A real matching end already checkpointed by the caller; no durability boolean substitutes for it. */
  readonly endEvent: unknown
  readonly history: HistoryReading
}

export interface BlockSeal {
  readonly blockNumber: BlockNumber
  readonly sealActivityId: ActivityId
  readonly foregroundHistoryMeasurementActivityId: ActivityId
}

export type Distillation = {
  readonly text: string
  readonly contextTokens: number
  readonly hiddenTokens: number
}
export type StoredDistillation = Omit<Distillation, 'text'> & { readonly payloadId: string }

/** A cold dictionary identity, not a copy of text/audit in an ordinary status or context read. */
export interface PreparedSummaryReference {
  readonly completionActivityId: ActivityId
  readonly reducedPayloadId: string
  readonly minimalPayloadId: string
  readonly auditPayloadId: string
}

export interface CurrentBlockRating {
  readonly activityId: ActivityId
  readonly retentionLevel: RetentionLevel
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly ratedAtTokens: number
}

export interface CurrentBlockProtection {
  readonly latestUserInputActivityId: ActivityId | null
  readonly openToolCallIds: readonly string[]
}

/** Current properties in one explicit SQL view; these must not substitute for a sample's historical source. */
export interface CurrentBlock {
  readonly blockNumber: BlockNumber
  readonly hash: string
  readonly startTagSeq: RawSeq
  readonly endTagSeq: RawSeq | null
  readonly sealActivityId: ActivityId | null
  readonly foregroundHistoryMeasurementActivityId: ActivityId | null
  readonly distillation?:
    (StoredDistillation & { readonly taskStartActivityId: ActivityId }) | undefined
  readonly representation: BlockRepresentation
  readonly summary: PreparedSummaryReference | null
  readonly rating: CurrentBlockRating | null
  readonly expiryActivityId: ActivityId | null
  readonly protection: CurrentBlockProtection
  readonly candidateMeasurementActivityId: ActivityId | null
  readonly volumeMeasurementActivityId: ActivityId | null
  /** Permanent Block evidence, independent of current statistical membership. Prefer the latest
   * complete four-tier sample, otherwise the latest original sample; never combine contexts. */
  readonly sample: BlockSample | null
}

export interface BlockSourceReferences {
  readonly blockNumber: BlockNumber
  /** Complete original append-message members, in original seq order, including manager tags. */
  readonly raw: readonly RawRef[]
  /** Last actual Shutter receipt in this raw prefix, including a hidden carrier; this is not the current public surface. */
  readonly receipt: RawRef | null
}

export interface CapturedBlock {
  readonly block: CurrentBlock
  readonly sources: BlockSourceReferences
}

export type BlockSelector = { readonly number: BlockNumber } | { readonly hash: string }

export interface BlockPageInput {
  readonly afterNumber: BlockNumber | null
  readonly limit: number
}

export interface BlockPage {
  /** Local age estimate at this same page boundary. Raw positions remain unscaled. */
  readonly tokenCorrection?: number
  readonly basisActivityId: ActivityBasis
  readonly foregroundHistory: HistoryAnchorReference | null
  readonly blocks: readonly CurrentBlock[]
  readonly nextAfterNumber: BlockNumber | null
}

export interface SourceReferencesInput {
  readonly blockNumbers: readonly BlockNumber[]
  /** Explicit original prefix only; does not expand to later accepted messages or tags. */
  readonly rawEnd: RawCut
}

export interface SourceReferences {
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
  readonly blocks: readonly BlockSourceReferences[]
}
