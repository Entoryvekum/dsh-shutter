import { inspectPreparationAudit, validatePreparationRecords } from './preparation-records.js'
import type {
  PreparationContent,
  PreparationIssue,
  PreparationRecordTarget,
  ValidatedPreparation,
} from './preparation-records.js'

type Action = 'retry-batch' | 'supplement' | 'monitor'
interface RuleIssue extends PreparationIssue {
  readonly details?: Readonly<Record<string, unknown>>
}
export interface PreparationDiagnostic extends RuleIssue {
  readonly code: string
  readonly action: Action
}
interface RuleInput {
  readonly contents: readonly PreparationContent[]
  readonly missing: readonly PreparationIssue[]
  readonly monitoring: readonly PreparationIssue[]
}
interface Rule {
  readonly code: string
  readonly action: Action
  readonly inspect: (input: RuleInput) => readonly RuleIssue[]
}

/** Pure JSON-content comparison; source text and model judgement are not used. */
function crossBlockRepetition({ contents }: RuleInput): readonly RuleIssue[] {
  const blocks = contents.map((block) => {
    const texts = new Map<string, { characters: number; ids: string[] }>()
    let characters = 0
    for (const fragment of block.fragments) {
      let entry = texts.get(fragment.text)
      if (entry === undefined) {
        entry = { characters: Array.from(fragment.text).length, ids: [] }
        texts.set(fragment.text, entry)
      }
      entry.ids.push(fragment.id)
      characters += entry.characters
    }
    return { number: block.number, texts, characters }
  })
  const issues: RuleIssue[] = []
  for (let i = 0; i < blocks.length; i++)
    for (let j = i + 1; j < blocks.length; j++) {
      const left = blocks[i]!
      const right = blocks[j]!
      const smallerCharacters = Math.min(left.characters, right.characters)
      if (smallerCharacters < 1000) continue
      let repeatedCharacters = 0
      const matches: { fragments: [string, string]; characters: number }[] = []
      for (const [text, entry] of left.texts) {
        const other = right.texts.get(text)
        if (other === undefined || entry.characters === 0) continue
        // Multiset intersection counts each fragment at most once per block pair.
        for (let k = 0; k < Math.min(entry.ids.length, other.ids.length); k++) {
          repeatedCharacters += entry.characters
          matches.push({ fragments: [entry.ids[k]!, other.ids[k]!], characters: entry.characters })
        }
      }
      if (repeatedCharacters < 1000 || repeatedCharacters * 10 < smallerCharacters * 9) continue
      const ratio = repeatedCharacters / smallerCharacters
      issues.push({
        path: ['batch'],
        message:
          `Blocks ${left.number} and ${right.number} repeat ${repeatedCharacters} characters (${(ratio * 100).toFixed(1)}% of ` +
          "the shorter block). Keep each block's information separate and use its own source_units.",
        details: {
          blocks: [left.number, right.number],
          repeatedCharacters,
          smallerCharacters,
          ratio,
          matches,
        },
      })
    }
  return issues
}

// Rules describe findings; the collector owns every retry or acceptance effect.
// Extend this list to add checks without changing the action-priority machinery.
const rules: readonly Rule[] = [
  { code: 'cross-block-repetition', action: 'retry-batch', inspect: crossBlockRepetition },
  { code: 'required-data', action: 'supplement', inspect: (input) => input.missing },
  { code: 'record-monitoring', action: 'monitor', inspect: (input) => input.monitoring },
]

/** Pure recovery/diagnosis: severe batch findings take priority over missing data. */
export function diagnosePreparationBatch(
  records: readonly unknown[],
  targets: readonly PreparationRecordTarget[],
  accepted: readonly Pick<ValidatedPreparation, 'number' | 'audit'>[],
): {
  readonly action: 'retry-batch' | 'supplement' | 'accept'
  readonly blocks: readonly ValidatedPreparation[]
  readonly recovered: ReturnType<typeof validatePreparationRecords>['contents']
  readonly diagnostics: readonly PreparationDiagnostic[]
} {
  if (new Set(accepted.map((block) => block.number)).size !== accepted.length)
    throw new Error('Accepted preparation repeats a block')
  const recovered = validatePreparationRecords(
    records,
    targets,
    new Set(accepted.map((block) => block.number)),
  )
  const contents: PreparationContent[] = accepted.map((block) => {
    const target = targets.find((target) => target.number === block.number)
    if (target === undefined) throw new Error('Accepted preparation has no frozen target')
    return {
      number: block.number,
      fragments: inspectPreparationAudit(
        block.audit,
        target.sources.map((source) => source.source),
      ).fragments,
    }
  })
  contents.push(...recovered.contents)
  const input: RuleInput = {
    contents,
    missing: recovered.issues,
    monitoring: recovered.diagnostics,
  }
  const inspect = (action: Action): PreparationDiagnostic[] =>
    rules
      .filter((rule) => rule.action === action)
      .flatMap((rule) =>
        rule.inspect(input).map((issue) => ({ ...issue, code: rule.code, action })),
      )
  for (const action of ['retry-batch', 'supplement'] as const) {
    const diagnostics = inspect(action)
    if (diagnostics.length)
      return {
        action,
        blocks: recovered.blocks,
        recovered: recovered.contents,
        diagnostics: [...diagnostics, ...inspect('monitor')],
      }
  }
  return {
    action: 'accept',
    blocks: recovered.blocks,
    recovered: recovered.contents,
    diagnostics: inspect('monitor'),
  }
}
