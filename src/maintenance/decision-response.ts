import { createScanner } from 'jsonc-parser'
import { z } from 'zod'
import { scanIssue, strictValue, SyntaxKind } from './maintenance-json.js'
import type { MaintenanceBodyBlock } from './maintenance-response.js'
import { blockNumber } from '../storage/primitives.js'
import type { DecisionChoice } from '../storage/maintenance/maintenance-types.js'
import {
  DecisionSubmissionSchema,
  InvalidDecisionChoice,
  readDecisionRepresentation,
} from './decision-prompt.js'
import type { DecisionPromptTarget } from './decision-prompt.js'

const DecisionBatchSchema = z.strictObject({ decisions: z.array(z.unknown()) })

export type DecisionProposal = DecisionChoice & { readonly text?: string }

export interface DecodedDecisionResponse {
  readonly entries: readonly unknown[]
  readonly issue?: string
}

/** Task-local proposals only. Repeated ids in a reply are ambiguous, and later
 * replies cannot overwrite previously accepted choices or change Block state. */
export function acceptDecisionEntries(
  entries: readonly unknown[],
  targets: readonly DecisionPromptTarget[],
  accepted: Map<number, DecisionProposal>,
): readonly string[] {
  const counts = new Map<number, number>()
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || !('id' in entry)) continue
    const id = entry.id
    if (typeof id === 'number' && Number.isSafeInteger(id))
      counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const feedback: string[] = []
  for (const [index, entry] of entries.entries()) {
    const parsed = DecisionSubmissionSchema.safeParse(entry)
    if (!parsed.success) {
      feedback.push(`Entry ${index + 1}: invalid decision fields.`)
      continue
    }
    const value = parsed.data
    const target = targets.find((candidate) => candidate.number === value.id)
    if (target === undefined) {
      feedback.push(`Entry ${index + 1}: unknown block ${value.id}.`)
      continue
    }
    if (value.hash !== target.hash.slice(0, 8)) {
      feedback.push(`Block ${value.id}: hash does not match the requested block.`)
      continue
    }
    if (counts.get(value.id) !== 1) {
      feedback.push(
        `Block ${value.id}: it appears more than once. None of its entries were accepted.`,
      )
      continue
    }
    if (accepted.has(value.id)) {
      feedback.push(`Block ${value.id}: already accepted. Do not resubmit it.`)
      continue
    }
    try {
      const choice = readDecisionRepresentation(value, target.representation)
      accepted.set(
        value.id,
        Object.freeze(
          choice.representation === 'hidden'
            ? {
                blockNumber: blockNumber(value.id),
                hash: target.hash,
                targetRepresentation: 'hidden',
                retentionLevel: null,
              }
            : {
                blockNumber: blockNumber(value.id),
                hash: target.hash,
                targetRepresentation: choice.representation,
                ...(value.text === undefined ? {} : { text: value.text }),
                retentionLevel: choice.rating.retentionLevel as 1 | 2 | 3 | 4,
              },
        ),
      )
    } catch (cause: unknown) {
      if (!(cause instanceof InvalidDecisionChoice)) throw cause
      feedback.push(`Block ${value.id}: ${cause.message}`)
    }
  }
  return feedback
}

// Only the top-level array and its wrapper may be closed on an output limit.
// The lexer skips braces inside strings. Strict parsing still checks every byte
// through the last complete object, including separators and duplicate keys.
function completePrefix(text: string): string | undefined {
  const scanner = createScanner(text, true)
  let depth = 0
  let end: number | undefined
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) depth++
    if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) {
      depth--
      if (depth === 0) return undefined
      if (depth === 2 && token === SyntaxKind.CloseBraceToken) end = scanner.getPosition()
    }
  }
  return end === undefined ? undefined : text.slice(0, end) + ']}'
}

/** Only normal text carries proposals. Reasoning and tool arguments are never inputs. */
export function readDecisionSubmissions(
  blocks: readonly MaintenanceBodyBlock[],
  limited: boolean,
): DecodedDecisionResponse {
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  const value = strictValue(text)
  const prefix = value === undefined && limited ? completePrefix(text) : undefined
  const parsed = DecisionBatchSchema.safeParse(prefix === undefined ? value : strictValue(prefix))
  if (!parsed.success || scanIssue(prefix ?? text) !== undefined)
    return {
      entries: [],
      issue:
        'Return one valid JSON object containing only a decisions array, with no duplicate keys.',
    }
  return prefix === undefined
    ? { entries: parsed.data.decisions }
    : { entries: parsed.data.decisions, issue: 'The JSON response was incomplete.' }
}
