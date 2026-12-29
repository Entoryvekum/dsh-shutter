import type { PreparationRecordTarget } from './preparation-records.js'
import { preparationTemplate } from '../authored-prompts.js'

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
    source_units: sourceIndex(target),
  }))
  return preparationTemplate.replace(marker, () => JSON.stringify(index))
}

/** Pure grouping by original message part. Block-qualified numbers are display references. */
function sourceIndex(target: PreparationPromptTarget) {
  const index: unknown[] = []
  let group: unknown[] = []
  for (const { source, excerpts, continuation, ...hint } of target.sources) {
    const id = target.number + '.' + source
    if (!excerpts) index.push({ source: id, ...hint })
    else {
      if (!continuation) {
        group = hint.tool === undefined ? [hint.kind] : [hint.kind, hint.tool]
        index.push(group)
      }
      group.push([id, ...excerpts])
    }
  }
  return index
}
