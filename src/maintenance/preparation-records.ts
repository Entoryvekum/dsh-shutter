import { isRecord } from '../validation.js'
import { z } from 'zod'
import type { PreparationSource } from './preparation-source.js'

const text = z.string()
const positive = z.number().int().positive().safe()
const fragmentId = z.string().min(1)
const identity = { id: positive, hash: z.string().regex(/^[A-Za-z0-9_-]{8}$/) }
const content = { anchor: text, text }
const fragment = z.object({ id: fragmentId, ...content })
const change = z.discriminatedUnion('op', [
  z.object({ op: z.literal('modify'), id: fragmentId, reason: text, ...content }),
  z.object({ op: z.literal('delete'), id: fragmentId, reason: text }),
  z.object({ op: z.literal('add'), id: fragmentId, reason: text, ...content }),
])
const empty = z.discriminatedUnion('reason', [
  z.object({ reason: z.literal('duplicate'), covered_by: z.array(fragmentId) }),
  z.object({ reason: z.literal('no_substantive_information'), note: text }),
])
const check = z.object({
  check_source: positive,
  changes: z.array(change),
  empty: empty.optional(),
})
const inventory = z.object({
  type: z.literal('inventory'),
  ...identity,
  entries: z.array(z.union([fragment, check])),
})
const reduced = z.object({
  type: z.literal('reduced'),
  ...identity,
  paragraphs: z.array(z.array(fragmentId)),
})
const minimal = z.object({ type: z.literal('minimal'), ...identity, text })
const rating = z.object({
  type: z.literal('rating'),
  ...identity,
  rating: z.object({ retentionLevel: z.number().int().min(0).max(4) }),
})
const submit = z.object({ type: z.literal('submit'), ...identity })

export const PreparationRecordSchema = z.discriminatedUnion('type', [
  inventory,
  reduced,
  minimal,
  rating,
  submit,
])
export type PreparationRecord = z.infer<typeof PreparationRecordSchema>
const auditTuple = z.tuple([inventory, reduced, minimal, rating, submit]).transform((audit) => {
  // Detached canonical completion data; freezing changes transient ownership only.
  const pending: unknown[] = [audit]
  while (pending.length) {
    const value = pending.pop()
    if (value === null || typeof value !== 'object') continue
    for (const child of Object.values(value)) pending.push(child)
    Object.freeze(value)
  }
  return audit
})
export type PreparationAudit = z.infer<typeof auditTuple>
export interface PreparationIssue {
  readonly block?: number
  readonly source?: number
  readonly fragment?: string
  readonly path: readonly (string | number)[]
  readonly message: string
}
interface RetainedFragment {
  id: string
  anchor: string
  text: string
  source: number
}

type AuditNote = (
  path: (string | number)[],
  message: string,
  extra?: { source?: number; fragment?: string },
) => void

type InventoryEntries = PreparationAudit[0]['entries']
type AuditEdit = z.infer<typeof change>

function sourceOf(id: string): number {
  const n = Number(id.split('.')[0])
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** Pure procedure monitoring precedes replay; it never rejects readable content. */
function monitorEmission(
  entries: InventoryEntries,
  sourceNumbers: readonly number[],
  note: AuditNote,
): void {
  let unitIndex = 0
  let nextFragment = 1
  for (const [index, entry] of entries.entries()) {
    if ('id' in entry) {
      if (entry.id !== `${sourceNumbers[unitIndex]}.${nextFragment}`) {
        note(
          [0, 'entries', index],
          'Fragment/check emission order differs from the requested procedure',
          {
            fragment: entry.id,
          },
        )
      }
      nextFragment++
    } else if (entry.check_source === sourceNumbers[unitIndex]) {
      unitIndex++
      nextFragment = 1
    } else {
      note([0, 'entries', index], 'Source check order differs from the requested procedure', {
        source: entry.check_source,
      })
    }
  }
}

interface AuditReplay {
  readonly retained: Map<string, RetainedFragment>
  readonly checked: Set<number>
  readonly allocated: Set<string>
  readonly note: AuditNote
}

/** Replay mutates only the current pure invocation's fragment indexes in emission order. */
function replayEdit(
  edit: AuditEdit,
  path: (string | number)[],
  source: number,
  replay: AuditReplay,
): void {
  const { retained, allocated, note } = replay
  const previous = retained.get(edit.id)
  if (previous !== undefined && previous.source !== source) {
    note(path, 'Edit references another source', { source, fragment: edit.id })
  }
  if (edit.op === 'delete') {
    if (!retained.delete(edit.id)) {
      note(path, 'Delete references an absent fragment', { fragment: edit.id })
    }
  } else {
    if (edit.op === 'add' && allocated.has(edit.id)) {
      note(path, 'Added fragment reuses an allocated id', { fragment: edit.id })
    }
    allocated.add(edit.id)
    if (edit.op === 'modify' && previous === undefined) {
      note(path, 'Modification supplies text for an absent fragment', { fragment: edit.id })
    }
    if (previous?.anchor === edit.anchor && previous.text === edit.text) {
      note(path, 'Modification leaves the fragment unchanged', { fragment: edit.id })
    }
    retained.set(edit.id, {
      id: edit.id,
      anchor: edit.anchor,
      text: edit.text,
      source: sourceOf(edit.id),
    })
  }
}

/** A check affects only the supplied replay locals; empty-source issues remain monitoring. */
function replayCheck(
  entry: Extract<InventoryEntries[number], { check_source: number }>,
  path: (string | number)[],
  replay: AuditReplay,
): void {
  const { retained, checked, note } = replay
  const source = entry.check_source
  if (checked.has(source)) note(path, 'Repeated source check', { source })
  checked.add(source)
  for (const [i, edit] of entry.changes.entries()) {
    replayEdit(edit, [...path, 'changes', i], source, replay)
  }
  const current = [...retained.values()].filter((value) => value.source === source)
  if (current.length === 0 && entry.empty === undefined) {
    note(path, 'Empty source has no explicit reason', { source })
  }
  if (current.length > 0 && entry.empty !== undefined) {
    note(path, 'Empty reason accompanies retained fragments', { source })
  }
  if (
    entry.empty?.reason === 'duplicate' &&
    entry.empty.covered_by.some((id) => !retained.has(id) || retained.get(id)!.source >= source)
  ) {
    note(path, 'Duplicate reason references an absent fragment', { source })
  }
}

/** IDs supply identity independently of check ordering, including later reply continuations. */
function replayInventory(entries: InventoryEntries, note: AuditNote): AuditReplay {
  const replay: AuditReplay = {
    retained: new Map(),
    checked: new Set(),
    allocated: new Set(),
    note,
  }
  for (const [index, entry] of entries.entries()) {
    const path: (string | number)[] = [0, 'entries', index]
    if ('id' in entry) {
      if (replay.retained.has(entry.id)) {
        note(path, 'Repeated fragment id; using its last emitted definition', {
          fragment: entry.id,
        })
      }
      replay.retained.set(entry.id, { ...entry, source: sourceOf(entry.id) })
      replay.allocated.add(entry.id)
      continue
    }
    replayCheck(entry, path, replay)
  }
  return replay
}

/** Pure monitoring of the final replay facts runs before paragraph assembly. */
function monitorRetained(replay: AuditReplay, sourceNumbers: readonly number[]): void {
  const { checked, retained, note } = replay
  for (const source of sourceNumbers) {
    if (!checked.has(source)) note([0, 'entries'], 'Missing source check', { source })
  }
  for (const value of retained.values()) {
    if (Array.from(value.anchor).length > 32) {
      note([0, 'entries'], 'Anchor exceeds 32 characters', { fragment: value.id })
    }
    if (!sourceNumbers.includes(value.source)) {
      note([0, 'entries'], 'Fragment has no matching source number', { fragment: value.id })
    }
  }
}

/** The seen set is invocation-local; incomplete grouping retains all text in emission order. */
function assembleParagraphs(
  grouping: readonly (readonly string[])[],
  retained: ReadonlyMap<string, RetainedFragment>,
  note: AuditNote,
): string {
  const seen = new Set<string>()
  const paragraphs: string[] = []
  for (const ids of grouping) {
    const texts: string[] = []
    for (const id of ids) {
      const value = retained.get(id)
      if (value === undefined) {
        note([1, 'paragraphs'], 'Unknown or deleted fragment reference', { fragment: id })
        continue
      }
      if (seen.has(id)) {
        note([1, 'paragraphs'], 'Repeated assembly reference', { fragment: id })
        continue
      }
      seen.add(id)
      texts.push(value.text)
    }
    if (texts.length) paragraphs.push(texts.join('\n'))
  }
  // This is a declared, observable recovery, not newly generated content.
  for (const value of retained.values()) {
    if (!seen.has(value.id)) {
      note([1, 'paragraphs'], 'Unreferenced fragment appended in emission order', {
        fragment: value.id,
      })
      paragraphs.push(value.text)
    }
  }
  return paragraphs.join('\n\n')
}

/** Pure replay/assembly. Every issue here is monitoring, never a rejection. */
export function inspectPreparationAudit(audit: PreparationAudit, sourceNumbers: readonly number[]) {
  const [inventory, reduced, minimal, rating] = audit
  const issues: PreparationIssue[] = []
  const note: AuditNote = (path, message, extra = {}) => {
    issues.push({ block: inventory.id, path, message, ...extra })
  }
  monitorEmission(inventory.entries, sourceNumbers, note)
  const replay = replayInventory(inventory.entries, note)
  monitorRetained(replay, sourceNumbers)
  const text = assembleParagraphs(reduced.paragraphs, replay.retained, note)
  return {
    issues,
    fragments: [...replay.retained.values()],
    reduced: text,
    minimal: minimal.text,
    rating: rating.rating,
  }
}

/** Storage checks readable completion data, never model quality/procedure. */
export const PreparationAuditSchema = auditTuple.superRefine((audit, ctx) => {
  // Canonical completion identity is an internal storage invariant. External
  // model metadata has already been recovered from the frozen targets.
  for (const [index, record] of audit.entries()) {
    if (record.id !== audit[0].id || record.hash !== audit[0].hash) {
      ctx.addIssue({
        code: 'custom',
        path: [index],
        message: 'Canonical audit records must share one block identity',
      })
    }
  }
})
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
/** Readable current text, including blocks that still need required data. */
interface RecoveredContent extends PreparationContent {
  readonly inventory: boolean
  readonly minimal: boolean
  readonly rating: boolean
}
export interface PreparationContent {
  readonly number: number
  readonly fragments: readonly {
    readonly id: string
    readonly anchor: string
    readonly text: string
  }[]
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined
const scalarText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : undefined
/** Pure external text recovery for future model-visible summary bodies. JSON can decode isolated
 * UTF-16 surrogates that our fixed UTF-8 meter cannot render. Treat these supplied bodies as
 * unreadable data, preserving the existing missing/repair path and all unrelated audit monitoring. */
const bodyText = (value: unknown): string | undefined => {
  const result = scalarText(value)
  return result?.isWellFormed() === true ? result : undefined
}

/** Pure response telemetry: fraction of emitted fragment anchors that locate their assigned source. */
export function preparationAnchorAccuracy(
  records: readonly unknown[],
  targets: readonly PreparationRecordTarget[],
): number | undefined {
  let total = 0
  let valid = 0
  for (const raw of records) {
    const value = object(raw)
    const entries = value?.entries
    if (value === undefined || !Array.isArray(entries)) continue
    const id =
      typeof value.id === 'number' || typeof value.id === 'string' ? Number(value.id) : undefined
    const hash = typeof value.hash === 'string' ? value.hash : undefined
    const target = targets.find(
      (candidate) =>
        candidate.number === id || candidate.hash === hash || candidate.hash.slice(0, 8) === hash,
    )
    if (target === undefined) continue
    for (const rawEntry of entries) {
      const entry = object(rawEntry)
      if (entry === undefined || (!Object.hasOwn(entry, 'id') && !Object.hasOwn(entry, 'text')))
        continue
      total++
      const fragmentId = scalarText(entry.id)
      const anchor = typeof entry.anchor === 'string' ? entry.anchor : undefined
      const sourceNumber = fragmentId === undefined ? undefined : Number(fragmentId.split('.')[0])
      const source = target.sources.find((candidate) => candidate.source === sourceNumber)
      if (
        anchor !== undefined &&
        anchor.length > 0 &&
        Array.from(anchor).length <= 32 &&
        source?.texts.some((text) => text.includes(anchor))
      ) {
        valid++
      }
    }
  }
  return total === 0 ? undefined : valid / total
}

type RecordNote = (message: string, path?: (string | number)[]) => void

interface RecoveredRecords {
  readonly entries: InventoryEntries
  readonly readableFragments: Map<string, { anchor: string; text: string }>
  readonly missingFragments: Set<string>
  hasInventory: boolean
  minimalText: string | undefined
  level: number | undefined
  grouping: string[][] | undefined
}

/** Pure internal target validation precedes every external record read. */
function validateTargets(targets: readonly PreparationRecordTarget[]): void {
  if (
    targets.length === 0 ||
    new Set(targets.map((target) => target.number)).size !== targets.length
  ) {
    throw new Error('Preparation requires distinct nonempty targets')
  }
  for (const target of targets) {
    if (
      target.sources.length === 0 ||
      target.sources.some(
        (unit, index) =>
          unit.source !== index + 1 ||
          unit.texts.length === 0 ||
          unit.texts.some((text) => typeof text !== 'string'),
      )
    ) {
      throw new Error('Preparation source index is incomplete or unordered')
    }
  }
}

/** Grouping uses the frozen targets and skips accepted bodies before decoding them. */
function groupRecords(
  records: readonly unknown[],
  targets: readonly PreparationRecordTarget[],
  accepted: ReadonlySet<number>,
  diagnostics: PreparationIssue[],
): ReadonlyMap<number, readonly Record<string, unknown>[]> {
  const groups = new Map<number, Record<string, unknown>[]>()
  for (const [offset, raw] of records.entries()) {
    const value = object(raw)
    if (value === undefined) {
      diagnostics.push({ path: ['records', offset], message: 'Non-object record ignored' })
      continue
    }
    const id = typeof value.id === 'string' && /^\d+$/.test(value.id) ? Number(value.id) : value.id
    const matchingHashes = targets.filter(
      (target) => target.hash === value.hash || target.hash.slice(0, 8) === value.hash,
    )
    const target =
      targets.find((target) => target.number === id) ??
      (matchingHashes.length === 1 ? matchingHashes[0] : undefined) ??
      (value.id === undefined && value.hash === undefined && targets.length === 1
        ? targets[0]
        : undefined)
    if (target === undefined) {
      diagnostics.push({
        path: ['records', offset],
        message: 'Record has no identifiable requested block',
      })
      continue
    }
    if (accepted.has(target.number)) continue
    if (value.id !== target.number || value.hash !== target.hash.slice(0, 8)) {
      diagnostics.push({
        block: target.number,
        path: ['records', offset],
        message: 'Identity metadata normalized from the frozen target',
      })
    }
    const own = groups.get(target.number) ?? []
    own.push(value)
    groups.set(target.number, own)
  }
  return groups
}

/** Fragment recovery mutates only this target's local readable/missing indexes. */
function recoverFragment(
  entry: Record<string, unknown>,
  fallbackId: string,
  state: RecoveredRecords,
  note: RecordNote,
): void {
  const { entries, readableFragments, missingFragments } = state
  const id = scalarText(entry.id) || fallbackId
  const fragmentText = bodyText(entry.text)
  if (fragmentText === undefined) {
    // An explicitly damaged new value cannot silently reuse older text.
    // Task-local missing-data tracking is resolved only by supplied text.
    if (Object.hasOwn(entry, 'text') || !readableFragments.has(id)) missingFragments.add(id)
    return
  }
  if (scalarText(entry.id) !== id) {
    note('Fragment text retained with a locally assigned reference id')
  }
  if (Object.keys(entry).join(',') !== 'id,anchor,text') {
    note('Fragment field order differs from the requested procedure')
  }
  const anchor = scalarText(entry.anchor) ?? ''
  entries.push({ id, anchor, text: fragmentText })
  readableFragments.set(id, { anchor, text: fragmentText })
  missingFragments.delete(id)
}

/** An edit can replace/delete only local recovered content; unreadable explicit text stays missing. */
function recoverEdit(
  rawEdit: unknown,
  fallbackId: string,
  state: RecoveredRecords,
  note: RecordNote,
): AuditEdit | undefined {
  const edit = object(rawEdit)
  if (edit === undefined) {
    note('Unreadable edit ignored')
    return undefined
  }
  const { readableFragments, missingFragments } = state
  const id = scalarText(edit.id) || fallbackId
  const reason = scalarText(edit.reason) ?? ''
  if (edit.op === 'delete') {
    const change: AuditEdit = { op: 'delete', id, reason }
    missingFragments.delete(id)
    readableFragments.delete(id)
    return change
  }
  const previous = readableFragments.get(id)
  const supplied = bodyText(edit.text)
  const editText = Object.hasOwn(edit, 'text')
    ? supplied
    : edit.op === 'modify'
      ? previous?.text
      : undefined
  if (editText === undefined) {
    if (edit.op === 'modify' || edit.op === 'add') missingFragments.add(id)
    else note('Unrecognized edit without readable text ignored')
    return undefined
  }
  const anchor = scalarText(edit.anchor) ?? previous?.anchor ?? ''
  const op = edit.op === 'modify' ? 'modify' : 'add'
  if (op !== edit.op || scalarText(edit.id) !== id) {
    note('Readable edit text retained with normalized metadata')
  }
  if (scalarText(edit.text) === undefined) {
    note('Partial modification retains the existing fragment text')
  }
  const change: AuditEdit = { op, id, reason, anchor, text: editText }
  readableFragments.set(id, { anchor, text: editText })
  if (supplied !== undefined) missingFragments.delete(id)
  return change
}

/** Check metadata recovery preserves every readable edit in its original emission order. */
function recoverCheck(
  entry: Record<string, unknown>,
  recordIndex: number,
  entryIndex: number,
  target: PreparationRecordTarget,
  state: RecoveredRecords,
  note: RecordNote,
): void {
  const changes: AuditEdit[] = []
  for (const [j, rawEdit] of (Array.isArray(entry.changes) ? entry.changes : []).entries()) {
    const edit = recoverEdit(
      rawEdit,
      `recovered-${recordIndex}-${entryIndex}-edit-${j}`,
      state,
      note,
    )
    if (edit !== undefined) changes.push(edit)
  }
  const rawSource = Number(scalarText(entry.check_source))
  const source =
    Number.isSafeInteger(rawSource) && rawSource > 0
      ? rawSource
      : (changes
          .map((edit) => Number(edit.id.split('.')[0]))
          .find((n) => Number.isSafeInteger(n) && n > 0) ?? target.sources[0]!.source)
  if (source !== rawSource) {
    note('Unreadable check metadata recovered without discarding its edits', [
      0,
      'entries',
      entryIndex,
    ])
  }
  const parsedEmpty = empty.safeParse(entry.empty)
  state.entries.push({
    check_source: source,
    changes,
    ...(parsedEmpty.success ? { empty: parsedEmpty.data } : {}),
  })
}

/** Only target-local decode state changes; model rows remain untouched. */
function recoverInventory(
  rawEntries: readonly unknown[],
  recordIndex: number,
  target: PreparationRecordTarget,
  state: RecoveredRecords,
  note: RecordNote,
): void {
  state.hasInventory = true
  for (const [i, raw] of rawEntries.entries()) {
    const entry = object(raw)
    if (entry === undefined) {
      note('Unreadable inventory entry ignored')
      continue
    }
    if ('id' in entry || 'text' in entry) {
      recoverFragment(entry, `recovered-${recordIndex}-${i}`, state, note)
    } else {
      recoverCheck(entry, recordIndex, i, target, state, note)
    }
  }
}

/** Pure rating recovery preserves missing/invalid versus legitimate L0. */
function recoverRating(value: Record<string, unknown>, note: RecordNote): number | undefined {
  const raw = object(value.rating)?.retentionLevel
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4) return n
  note('Unreadable retention level; no default rating is invented')
  return undefined
}

/** All state is the original single target's decode locals, discarded after extraction. */
function recoverRecords(
  own: readonly Record<string, unknown>[],
  target: PreparationRecordTarget,
  note: RecordNote,
): RecoveredRecords {
  const state: RecoveredRecords = {
    entries: [],
    readableFragments: new Map(),
    missingFragments: new Set(),
    hasInventory: false,
    minimalText: undefined,
    level: undefined,
    grouping: undefined,
  }
  for (const [recordIndex, value] of own.entries()) {
    const kind =
      value.type ??
      (Array.isArray(value.entries)
        ? 'inventory'
        : Array.isArray(value.paragraphs)
          ? 'reduced'
          : 'text' in value
            ? 'minimal'
            : 'rating' in value
              ? 'rating'
              : undefined)
    if (kind !== value.type) note('Record type recovered from its content fields')
    if (kind === 'inventory' && Array.isArray(value.entries)) {
      recoverInventory(value.entries, recordIndex, target, state, note)
    } else if (kind === 'reduced' && Array.isArray(value.paragraphs)) {
      state.grouping = value.paragraphs.map((ids) =>
        (Array.isArray(ids) ? ids : [ids]).flatMap((id) => {
          const text = scalarText(id)
          if (!text) {
            note('Unreadable assembly reference ignored')
            return []
          }
          return [text]
        }),
      )
    } else if (kind === 'minimal' && Object.hasOwn(value, 'text')) {
      state.minimalText = bodyText(value.text)
      // Required content cannot be empty; an empty replacement also invalidates stale text.
      if (state.minimalText === '') state.minimalText = undefined
    } else if (kind === 'rating') {
      state.level = recoverRating(value, note)
    }
  }
  return state
}

/** Pure source-anchor monitoring follows canonical replay; it never discards readable content. */
function monitorAnchors(
  target: PreparationRecordTarget,
  fragments: readonly RetainedFragment[],
  diagnostics: PreparationIssue[],
): void {
  for (const value of fragments) {
    const source = target.sources.find((unit) => unit.source === value.source)
    if (!source?.texts.some((text) => text.includes(value.anchor)) || value.anchor === '') {
      diagnostics.push({
        block: target.number,
        source: value.source,
        fragment: value.id,
        path: ['inventory', value.id, 'anchor'],
        message: 'Anchor is not a verbatim excerpt of the assigned source unit',
      })
    }
  }
}

/** Each target contributes only local extraction outputs; no stored completion is minted here. */
function extractTarget(
  target: PreparationRecordTarget,
  own: readonly Record<string, unknown>[],
  issues: PreparationIssue[],
  diagnostics: PreparationIssue[],
  blocks: ValidatedPreparation[],
  contents: RecoveredContent[],
): void {
  const meta = { id: target.number, hash: target.hash.slice(0, 8) }
  const note: RecordNote = (message, path = []) => {
    diagnostics.push({ block: target.number, path, message })
  }
  const unreadable = (message: string) => {
    issues.push({ block: target.number, path: ['records'], message })
  }
  const state = recoverRecords(own, target, note)
  const {
    entries,
    readableFragments,
    missingFragments,
    hasInventory,
    minimalText,
    level,
    grouping,
  } = state
  // Derived task-local views allow batch diagnosis before missing-data repair.
  // A damaged replacement cannot expose stale prior text as current content.
  contents.push({
    number: target.number,
    inventory: hasInventory,
    minimal: minimalText !== undefined,
    rating: level !== undefined,
    fragments: [...readableFragments].flatMap(([id, value]) =>
      missingFragments.has(id) ? [] : [{ id, ...value }],
    ),
  })
  if (!hasInventory) unreadable('Cannot extract inventory entries')
  if (minimalText === undefined) unreadable('Cannot extract minimal text')
  if (level === undefined) unreadable('Cannot extract retentionLevel in 0..4')
  for (const id of missingFragments) {
    issues.push({
      block: target.number,
      fragment: id,
      path: ['inventory', id, 'text'],
      message: 'Cannot extract fragment text',
    })
  }
  if (
    !hasInventory ||
    minimalText === undefined ||
    level === undefined ||
    missingFragments.size > 0
  )
    return
  if (grouping === undefined) note('Missing assembly recovered in fragment emission order')
  const audit = auditTuple.parse([
    { type: 'inventory', ...meta, entries },
    { type: 'reduced', ...meta, paragraphs: grouping ?? [] },
    { type: 'minimal', ...meta, text: minimalText },
    { type: 'rating', ...meta, rating: { retentionLevel: level } },
    { type: 'submit', ...meta },
  ])
  const result = inspectPreparationAudit(
    audit,
    target.sources.map((source) => source.source),
  )
  diagnostics.push(...result.issues)
  monitorAnchors(target, result.fragments, diagnostics)
  blocks.push({
    number: target.number,
    reduced: result.reduced,
    minimal: result.minimal,
    rating: result.rating,
    audit,
  })
}

/**
 * Pure extraction of current-format data. Only missing/unreadable required
 * content enters issues; recoveries and quality checks enter diagnostics.
 * Canonical metadata comes from the frozen targets, never inferred source facts.
 */
export function validatePreparationRecords(
  records: readonly unknown[],
  targets: readonly PreparationRecordTarget[],
  accepted: ReadonlySet<number>,
): {
  readonly blocks: readonly ValidatedPreparation[]
  readonly contents: readonly RecoveredContent[]
  readonly issues: readonly PreparationIssue[]
  readonly diagnostics: readonly PreparationIssue[]
} {
  validateTargets(targets)
  const issues: PreparationIssue[] = []
  const diagnostics: PreparationIssue[] = []
  const blocks: ValidatedPreparation[] = []
  const contents: RecoveredContent[] = []
  const groups = groupRecords(records, targets, accepted, diagnostics)
  for (const target of targets) {
    if (accepted.has(target.number)) continue
    extractTarget(target, groups.get(target.number) ?? [], issues, diagnostics, blocks, contents)
  }
  return { blocks, contents, issues, diagnostics }
}
