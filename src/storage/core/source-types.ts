import type { RawSeq, BlockNumber, RawCut, JsonValue, ActivityId } from '../primitives.js'

/** Accepted raw identity, addressed payloads and original history-source references. No IO. */
export interface ReadRawRefsBySeqs {
  readonly seqs: readonly RawSeq[]
}

export type AcceptRaw =
  | { readonly kind: 'ordinary'; readonly event: unknown }
  | {
      readonly kind: 'unassociated-settlement'
      readonly event: unknown
      /** Complete real last request/header before this settlement; verified against its accepted raw hash. */
      readonly requestHeader: unknown
    }

export interface RawAcceptance {
  readonly raw: RawRef
  readonly blockNumber: BlockNumber | null
}

export interface HistoryReading {
  readonly tokens: number
  readonly anchorStartSeq: RawSeq
  readonly conversionBoundarySeq: RawCut
  readonly anchorOffset: number
}

/** Explicit cold dictionary addresses captured by the source owner, never a latest-summary selection. */
export interface ReadPayloads {
  readonly payloadIds: readonly string[]
}

export interface PayloadValue {
  readonly payloadId: string
  readonly value: JsonValue
}

export interface HistoryAnchorReference {
  readonly activityId: ActivityId
  readonly dependsOnActivityId: ActivityId
  readonly sourceRawEnd: RawCut
  readonly reading: HistoryReading
}

export interface RawRef {
  readonly activityId: ActivityId
  readonly seq: RawSeq
  readonly eventType: string
  readonly eventHash: string
}

export interface RawRefRange {
  readonly fromSeq: RawSeq
  readonly toSeq: RawCut
}
