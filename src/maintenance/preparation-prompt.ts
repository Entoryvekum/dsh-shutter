import type { diagnosePreparationBatch } from './preparation-diagnostics.js'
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
  let parameters: unknown[][] = []
  for (const { source, excerpts, continuation, argument, ...hint } of target.sources) {
    const id = target.number + '.' + source
    if (!excerpts) index.push({ source: id, ...hint })
    else if (argument !== undefined) {
      if (hint.before_excerpt !== undefined) {
        parameters = []
        index.push({ ...hint, arguments: parameters })
      }
      if (!continuation) {
        group = [argument]
        parameters.push(group)
      }
      group.push([id, ...excerpts])
    } else {
      if (!continuation) {
        group = hint.tool === undefined ? [hint.kind] : [hint.kind, hint.tool]
        index.push(group)
      }
      group.push([id, ...excerpts])
    }
  }
  return index
}

/** Pure projection of the same task-local slots used to merge the next reply.
 * Never replay a truncated body or suggest a made-up ID, rating or summary. */
export function supplementPrompt(
  result: ReturnType<typeof diagnosePreparationBatch>,
  limited: boolean,
): string {
  const instructions: string[] = []
  const records: string[] = []
  let needsReduced = false
  for (const block of result.recovered) {
    const missing: string[] = []
    const kept: string[] = []
    const damaged = block.slots.filter((item) => item.text === undefined)
    if (!block.slots.length) missing.push('reduced (all entries)')
    else if (damaged.length) {
      const entries = damaged.map(({ source }) =>
        source
          ? JSON.stringify({ source })
          : 'one entry with a lost ID (supply its original source and text)',
      )
      missing.push('reduced (only ' + entries.join(', ') + ')')
      if (block.entries.length) kept.push('all other entries')
    } else kept.push('reduced')
    if (missing.length) {
      needsReduced = true
      records.push(`{"kind":"reduced","block":${block.number},"entries":ENTRIES}`)
    }
    for (const kind of ['minimal', 'rating'] as const) {
      if (block[kind] === undefined) {
        missing.push(kind)
        const field = kind === 'minimal' ? '"text":TEXT' : '"retentionLevel":LEVEL'
        records.push(`{"kind":"${kind}","block":${block.number},${field}}`)
      } else kept.push(kind)
    }
    if (!missing.length) continue
    if (limited && block.entries.length)
      kept.push('entry IDs ' + JSON.stringify(block.entries.map((item) => item.source)))
    instructions.push(
      'Block ' +
        block.number +
        ' — submit ' +
        missing.join(', ') +
        (kept.length ? '. Already saved: ' + kept.join(', ') : '') +
        '.',
    )
  }
  const lines = [
    '# Supplementary submission',
    'The three-record rule applies to the completed batch. For this reply, submit only the missing records listed below. All other data is already saved. Do not rewrite it.',
    ...instructions,
  ]
  if (!needsReduced) lines.push('Do not submit any reduced records.')
  else
    lines.push('Replace ENTRIES with an array of the requested entries, each with source and text.')
  lines.push(
    `Return exactly ${records.length} ${records.length === 1 ? 'record' : 'records'} in this order.`,
    'In the template below, replace TEXT with a nonempty JSON string and LEVEL with an integer from 0 through 4 wherever they appear.',
    '{"records":[' + records.join(',') + ']}',
  )
  lines.push(
    'Escape newlines, quotation marks and backslashes inside JSON strings. Output only JSON. Do not call tools.',
  )
  return lines.join('\n')
}
