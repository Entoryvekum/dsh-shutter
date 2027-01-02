import {
  decisionPrefix,
  decisionMiddle,
  decisionBeforeCount,
  decisionBeforeRows,
  decisionSuffix,
} from '../authored-prompts.js'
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
  representation: z.enum(['raw', 'reduced', 'minimal', 'distilled', 'hidden']),
  text: z.string().optional(),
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
  const entering = requiresText(current, value.representation)
  if (entering && (!value.text?.trim() || !value.text.isWellFormed()))
    throw new InvalidDecisionChoice(
      'For minimal to distilled, supply nonempty Unicode text and L4.',
    )
  if (!entering && value.text !== undefined)
    throw new InvalidDecisionChoice('Supply text only when moving from minimal to distilled.')
  const choice = RepresentationChoiceSchema.safeParse({
    representation: value.representation,
    ...(entering ? { text: value.text } : {}),
    ...(value.rating === undefined ? {} : { rating: value.rating }),
  })
  if (!choice.success)
    throw new InvalidDecisionChoice(
      value.representation === 'hidden'
        ? 'Omit rating for hidden.'
        : value.representation === 'distilled'
          ? 'For distilled, set rating.retentionLevel to 4.'
          : `For ${value.representation}, set rating.retentionLevel to an integer from ${minimumDecisionLevel[value.representation]} through 4.`,
    )
  return choice.data
}

function requiresText(current: BlockRepresentation, selected: BlockRepresentation) {
  return current === 'minimal' && selected === 'distilled'
}

/** Pure guidance derived from the same rules that validate a new proposal. */
function allowedChoices(current: DecisionPromptTarget['representation']) {
  return DecisionSubmissionSchema.shape.representation.options
    .filter((selected) => decisionTransitionError(current, selected) === undefined)
    .map((selected) => {
      if (selected === 'hidden') return selected
      const minimum = minimumDecisionLevel[selected]
      const levels = minimum === 4 ? '4' : minimum + '–4'
      const text = requiresText(current, selected) ? ', text' : ''
      return selected + '(' + levels + text + ')'
    })
    .join(', ')
}

type IndexedTarget = DecisionPromptTarget & { readonly minimal: string }

function decisionTargetIndex(targets: readonly IndexedTarget[]) {
  return targets.map((target) => ({
    id: target.number,
    hash: target.hash.slice(0, 8),
    representation: target.representation,
    minimal: target.minimal,
  }))
}

/** Only task instructions differ; the complete registered tool prefix stays unchanged. */
export function decisionPrompt(
  targets: readonly IndexedTarget[],
  {
    openBlock,
    latestUserBlock,
  }: { readonly openBlock: number | null; readonly latestUserBlock: number | null },
): string {
  const positions = { openBlock, latestUserBlock }
  const index = decisionTargetIndex(targets)
  const rows = index.map(
    ({ id, representation, hash }) =>
      `${id} ${representation} ${hash} -> ${allowedChoices(representation)}`,
  )
  return (
    decisionPrefix +
    JSON.stringify(positions) +
    decisionMiddle +
    JSON.stringify(index) +
    decisionBeforeCount +
    index.length +
    decisionBeforeRows +
    rows.join('\n') +
    decisionSuffix
  )
}
