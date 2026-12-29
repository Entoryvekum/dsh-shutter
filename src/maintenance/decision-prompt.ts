import { decisionPrefix, decisionSuffix } from '../authored-prompts.js'
import { z } from 'zod'
import {
  BlockRatingSchema,
  decisionTransitionError,
  minimumDecisionLevel,
  RepresentationChoiceSchema,
} from './block.js'
import type { BlockRepresentation, RepresentationChoice } from './block.js'

/** Pure model guidance only. The SQL task/source owns full identity, interval and eligibility. */
export interface DecisionPromptTarget {
  readonly number: number
  readonly hash: string
  readonly representation: Exclude<BlockRepresentation, 'hidden'>
}
export const DecisionSubmissionSchema = z.strictObject({
  id: z.number().int().positive(),
  hash: z.string().regex(/^[A-Za-z0-9_-]{8}$/),
  representation: z.enum(['raw', 'reduced', 'minimal', 'hidden']),
  rating: BlockRatingSchema.optional(),
})

export class InvalidDecisionChoice extends Error {}

/** Pure sole proposal gate for the current JSON response protocol. No amount, Block mutation,
 * task completion or authorization follows from a model's syntactically valid choice. */
export function readDecisionRepresentation(
  value: z.infer<typeof DecisionSubmissionSchema>,
  current: BlockRepresentation,
): RepresentationChoice {
  const issue = decisionTransitionError(current, value.representation)
  if (issue) throw new InvalidDecisionChoice(issue)
  const choice = RepresentationChoiceSchema.safeParse({
    representation: value.representation,
    ...(value.rating === undefined ? {} : { rating: value.rating }),
  })
  if (!choice.success)
    throw new InvalidDecisionChoice(
      value.representation === 'hidden'
        ? 'Omit rating for hidden.'
        : `For ${value.representation}, set rating.retentionLevel to an integer from ${minimumDecisionLevel[value.representation]} through 4.`,
    )
  return choice.data
}

function decisionTargetIndex(targets: readonly DecisionPromptTarget[]) {
  return targets.map((target) => ({
    id: target.number,
    hash: target.hash.slice(0, 8),
    representation: target.representation,
  }))
}

/** Only task instructions differ; the complete registered tool prefix stays unchanged. */
export function decisionPrompt(targets: readonly DecisionPromptTarget[]): string {
  return decisionPrefix + JSON.stringify(decisionTargetIndex(targets)) + decisionSuffix
}
