import { z } from 'zod'

/** A rating describes only the current representation's retention period. */
export const BlockRatingSchema = z
  .strictObject({ retentionLevel: z.number().int().min(0).max(4) })
  .readonly()
export type BlockRating = z.infer<typeof BlockRatingSchema>

/** Pure representation vocabulary; actual Block facts belong to storage/types.ts. */
export type PreparedKind = 'reduced' | 'minimal'
export type BlockRepresentation = 'raw' | PreparedKind | 'hidden'

export const representationRank = { raw: 3, reduced: 2, minimal: 1, hidden: 0 } as const

// New proposals only. Already accepted decisions keep their historical choices.
export function decisionTransitionError(
  current: BlockRepresentation,
  selected: BlockRepresentation,
): string | undefined {
  if (representationRank[selected] > representationRank[current])
    return 'A decision cannot increase representation detail.'
  if (current === 'raw' && selected !== 'raw' && selected !== 'reduced')
    return 'For a raw block, choose raw or reduced. Supply a rating for the chosen representation.'
  return undefined
}

/** Applies to the selected representation of a new decision, never to initial raw ratings. */
export const minimumDecisionLevel = { raw: 1, reduced: 2, minimal: 3 } as const
export const RepresentationChoiceSchema = z.discriminatedUnion('representation', [
  z
    .strictObject({
      representation: z.enum(['raw', 'reduced', 'minimal']),
      rating: BlockRatingSchema,
    })
    .refine(
      ({ representation, rating }) => rating.retentionLevel >= minimumDecisionLevel[representation],
    ),
  z.strictObject({ representation: z.literal('hidden') }),
])
export type RepresentationChoice = z.infer<typeof RepresentationChoiceSchema>

/** Pure economic target; no future action or future rating is stored on a block. */
export function nextRepresentation(
  representation: Exclude<BlockRepresentation, 'hidden'>,
): PreparedKind | 'hidden' {
  return { raw: 'reduced', reduced: 'minimal', minimal: 'hidden' }[representation] as
    PreparedKind | 'hidden'
}
