import type { PreparationRecordTarget } from './preparation-records.js'
import { preparationTemplate } from './preparation-template.js'

export type PreparationPromptTarget = PreparationRecordTarget & {
  readonly startExcerpt: string
  readonly endExcerpt: string
}

/** Pure prompt construction from the same frozen source index used by validation. */
export function preparationPrompt(targets: readonly PreparationPromptTarget[]): string {
  const marker = '${JSON.stringify(block_index)}'
  if (preparationTemplate.split(marker).length !== 2)
    throw new Error('Preparation template requires exactly one source index')
  const index = targets.map((target) => ({
    id: target.number,
    hash: target.hash.slice(0, 8),
    start_excerpt: target.startExcerpt,
    end_excerpt: target.endExcerpt,
    source_units: target.sources.map((unit) => unit.hint),
  }))
  return preparationTemplate.replace(marker, () => JSON.stringify(index))
}
