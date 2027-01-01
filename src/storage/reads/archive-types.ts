import type {
  BlockNumber,
  ActivityId,
  RawCut,
  BlockRepresentation,
  ActivityBasis,
} from '../primitives.js'
import type { RawRef } from '../core/source-types.js'
import type { PreparedSummaryReference } from '../maintenance/block-types.js'

/** Same-cut archive SQL selection and explicitly requested immutable source references. No IO. */
/** Stable wire rejection for a healthy but ambiguous archive selector; never a storage fault. */
export const ARCHIVE_HASH_AMBIGUOUS = 'ARCHIVE_HASH_AMBIGUOUS' as const

/** Cache identity only: actual SQL facts remain the archive's authority. */
export interface ArchiveIndexIdentity {
  readonly blockNumber: BlockNumber
  readonly hash: string
  readonly sealActivityId: ActivityId
}

export interface ReadArchiveSelection {
  /** An explicit cut verifies fixed source alignment. null selects this transaction's
   * committed prefix, so a normal archive reader never waits for unrelated pending raw. */
  readonly rawEnd: RawCut | null
  readonly selection:
    | {
        readonly kind: 'fetch'
        readonly number?: BlockNumber
        readonly hash?: string
        readonly detail: 'raw' | 'reduced' | 'minimal' | 'distilled'
      }
    | { readonly kind: 'search'; readonly indexed: readonly ArchiveIndexIdentity[] }
}

/** Not requested is explicit, never an unknown/empty original source. Raw refs contain the
 * complete append-origin membership including gap/null/tag events, not just start..end. */
export type ArchiveOriginalSources =
  { readonly kind: 'raw'; readonly refs: readonly RawRef[] } | { readonly kind: 'not-requested' }

export interface ArchiveBlock extends ArchiveIndexIdentity {
  readonly startRaw: RawRef
  readonly endRaw: RawRef
  readonly representation: BlockRepresentation
  readonly distilledPayloadId?: string
  readonly summary: PreparedSummaryReference | null
  readonly sources: ArchiveOriginalSources
}

/** One short SQL view. A missing fetch is a healthy no-match, not a recovery/IO fallback. */
export type ArchiveSelection = {
  readonly basisActivityId: ActivityBasis
  readonly rawEnd: RawCut
} & (
  | { readonly kind: 'fetch'; readonly block: ArchiveBlock | null }
  | { readonly kind: 'search'; readonly blocks: readonly ArchiveBlock[] }
)
