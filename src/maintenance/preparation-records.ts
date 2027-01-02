import { isRecord } from '../validation.js'
import { z } from 'zod'
import type { PreparationSource } from './preparation-source.js'

const text = z.string().refine((value) => value.isWellFormed())
const block = z.number().int().positive().safe()
const level = z.number().int().min(0).max(4)
const entry = z.strictObject({ source: text, text })
// Only the frozen target supplies the short hash. The wire protocol carries block numbers.
export const PreparationAuditSchema = z
  .tuple([
    z.strictObject({
      kind: z.literal('reduced'),
      block,
      hash: z.string().regex(/^[A-Za-z0-9_-]{8}$/),
      entries: z.array(entry).min(1),
    }),
    z.strictObject({
      kind: z.literal('minimal'),
      block,
      text: text.refine((value) => value.length > 0),
    }),
    z.strictObject({ kind: z.literal('rating'), block, retentionLevel: level }),
  ])
  .refine(
    (rows) => rows.every((row) => row.block === rows[0].block),
    'Summary records belong to different blocks',
  )
export type PreparationAudit = z.infer<typeof PreparationAuditSchema>
export interface PreparationIssue {
  readonly block?: number
  readonly source?: string
  readonly path: readonly (string | number)[]
  readonly message: string
}
export interface PreparationRecordTarget {
  readonly number: number
  readonly hash: string
  readonly sources: readonly PreparationSource[]
}
export interface ValidatedPreparation {
  readonly number: number
  readonly reduced: string
  readonly minimal: string
  readonly rating: { readonly retentionLevel: number }
  readonly audit: PreparationAudit
}
export interface PreparationContent {
  readonly number: number
  readonly entries: readonly z.infer<typeof entry>[]
}
type Item = { source: string; text: string | undefined }
interface RecoveredContent extends PreparationContent {
  readonly slots: readonly Item[]
  readonly minimal: string | undefined
  readonly rating: number | undefined
}

/** Pure replay of the canonical, source-ordered record. Empty entries contribute no separator. */
export function inspectPreparationAudit(audit: PreparationAudit) {
  return {
    reduced: audit[0].entries
      .map((item) => item.text)
      .filter(Boolean)
      .join('\n\n'),
    minimal: audit[1].text,
    rating: { retentionLevel: audit[2].retentionLevel },
  }
}

/** Only readable JSON scalar bodies survive. Never render a damaged Unicode string. */
function body(value: unknown) {
  if (typeof value === 'string' && value.isWellFormed()) return value
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return String(value)
  return undefined
}

type RecordRow = Record<string, unknown>
/** Parse one reply. Within that reply keep duplicates in a single emission,
 * resolving a later reduced record by occurrence of the same ID.
 * A truncated entry with neither ID nor text cannot be addressed. Keep it pending
 * until the next readable submission, without inventing a source for it. */
function readEntries(rows: RecordRow[]) {
  let values: Item[] = []
  for (const row of rows) {
    if (row.kind !== 'reduced' || !Array.isArray(row.entries)) continue
    const incoming: Item[] = row.entries.map((item: unknown) => ({
      source:
        isRecord(item) && typeof item.source === 'string' && item.source.isWellFormed()
          ? item.source
          : '',
      text: isRecord(item) ? body(item.text) : undefined,
    }))
    if (incoming.some((item) => item.text !== undefined)) {
      values = values.filter((item) => item.source !== '' || item.text !== undefined)
    }
    // Match each occurrence once. For unnumbered entries, only an identical body
    // can be recognized on replay. Never displace unrelated unnumbered text.
    const key = (item: Item) => (item.source ? 'id:' + item.source : 'body:' + item.text)
    const positions = new Map<string, number[]>()
    for (let i = values.length - 1; i >= 0; i--) {
      const id = key(values[i]!)
      const matches = positions.get(id)
      if (matches) matches.push(i)
      else positions.set(id, [i])
    }
    for (const item of incoming) {
      const index = positions.get(key(item))?.pop()
      if (index === undefined) values.push(item)
      else values[index] = item
    }
  }
  return values
}

/** Pure merge across replies. Only unreadable slots can be filled, once per
 * occurrence. An entry truncated before its ID needs a fresh source from
 * the model. A replay of an already readable source cannot fill that hole. */
function fillEntries(prior: readonly Item[], incoming: Item[], monitor: (message: string) => void) {
  if (!prior.length) return incoming
  const slots = [...prior]
  const holes = new Map<string, number[]>()
  const known = new Set(prior.map((item) => item.source))
  for (let i = prior.length - 1; i >= 0; i--) {
    const item = prior[i]!
    if (item.text !== undefined) continue
    const indices = holes.get(item.source) ?? []
    indices.push(i)
    holes.set(item.source, indices)
  }
  let ignored = false
  for (const item of incoming) {
    if (item.text === undefined) continue
    const key = known.has(item.source) ? item.source : ''
    const index = item.source ? holes.get(key)?.pop() : undefined
    if (index === undefined) ignored = true
    else {
      slots[index] = item
      known.add(item.source)
    }
  }
  if (ignored) monitor('Ignored entries outside the requested repair')
  return slots
}

function recover(
  target: PreparationRecordTarget,
  rows: RecordRow[],
  issues: PreparationIssue[],
  diagnostics: PreparationIssue[],
  prior: RecoveredContent | undefined,
) {
  const number = target.number
  const order = new Map(target.sources.map((unit) => [number + '.' + unit.source, unit.source]))
  let minimal: string | undefined
  let rating: number | undefined
  const monitor = (message: string) =>
    diagnostics.push({ block: number, path: ['records'], message })
  const expected = []
  if (!prior?.slots.length || prior.slots.some((item) => item.text === undefined))
    expected.push('reduced')
  if (prior?.minimal === undefined) expected.push('minimal')
  if (prior?.rating === undefined) expected.push('rating')
  if (
    rows
      .map((row) => row.kind)
      .filter((value) => typeof value === 'string')
      .join(',') !== expected.join(',')
  )
    monitor('Unexpected record order or count')
  for (const row of rows) {
    if (row.kind === 'minimal' && Object.hasOwn(row, 'text')) minimal = body(row.text) || undefined
    if (row.kind === 'rating' && Object.hasOwn(row, 'retentionLevel'))
      rating = level.safeParse(row.retentionLevel).data
  }
  if (prior?.minimal !== undefined) minimal = prior.minimal
  if (prior?.rating !== undefined) rating = prior.rating
  const values = fillEntries(prior?.slots ?? [], readEntries(rows), monitor)
  if (
    values.length !== order.size ||
    values.some((item, index) => order.get(item.source) !== index + 1)
  )
    monitor('Missing, repeated, foreign or unordered source IDs')
  // Unknown references have no trustworthy position. Preserve their emission order.
  if (values.every((item) => order.has(item.source)))
    values.sort((a, b) => order.get(a.source)! - order.get(b.source)!)
  const entries: PreparationAudit[0]['entries'] = []
  for (const [index, item] of values.entries()) {
    if (item.text === undefined)
      issues.push({
        block: number,
        source: item.source,
        path: ['entries', index, 'text'],
        message: 'Supply unreadable entry text',
      })
    else entries.push({ source: item.source, text: item.text })
  }
  if (!values.length)
    issues.push({ block: number, path: ['reduced'], message: 'Supply reduced entries' })
  if (minimal === undefined)
    issues.push({ block: number, path: ['minimal'], message: 'Supply nonempty minimal text' })
  if (rating === undefined)
    issues.push({
      block: number,
      path: ['rating'],
      message: 'Supply retentionLevel from 0 through 4',
    })
  const content = {
    number,
    entries,
    slots: values,
    minimal,
    rating,
  }
  if (
    !entries.length ||
    entries.length !== values.length ||
    minimal === undefined ||
    rating === undefined
  )
    return { content }
  const audit = PreparationAuditSchema.parse([
    { kind: 'reduced', block: number, hash: target.hash.slice(0, 8), entries },
    { kind: 'minimal', block: number, text: minimal },
    { kind: 'rating', block: number, retentionLevel: rating },
  ])
  return { content, value: { number, audit, ...inspectPreparationAudit(audit) } }
}

/** Pure task-local grouping. Never inspect a previously accepted block's response body. */
export function validatePreparationRecords(
  records: readonly unknown[],
  targets: readonly PreparationRecordTarget[],
  accepted: ReadonlySet<number>,
  previous: readonly RecoveredContent[] = [],
) {
  const prior = new Map(previous.map((block) => [block.number, block]))
  const issues: PreparationIssue[] = []
  const diagnostics: PreparationIssue[] = []
  const blocks: ValidatedPreparation[] = []
  const contents: RecoveredContent[] = []
  const groups = new Map<number, RecordRow[]>(targets.map((target) => [target.number, []]))
  if (!targets.length || groups.size !== targets.length)
    throw new Error('Preparation requires distinct nonempty targets')
  let previousBlock = 0
  for (const [index, row] of records.entries()) {
    const id = isRecord(row) ? row.block : undefined
    if (!isRecord(row) || typeof id !== 'number' || !groups.has(id) || accepted.has(id)) {
      diagnostics.push({ path: ['records', index], message: 'Record outside pending targets' })
      continue
    }
    if (id < previousBlock)
      diagnostics.push({ block: id, path: ['records', index], message: 'Unexpected block order' })
    previousBlock = id
    groups.get(id)!.push(row)
  }
  for (const target of targets) {
    if (!target.sources.length || target.sources.some((unit, i) => unit.source !== i + 1))
      throw new Error('Preparation source index is incomplete or unordered')
    if (accepted.has(target.number)) continue
    const { content, value } = recover(
      target,
      groups.get(target.number)!,
      issues,
      diagnostics,
      prior.get(target.number),
    )
    contents.push(content)
    if (value) blocks.push(value)
  }
  return { issues, diagnostics, blocks, contents }
}
