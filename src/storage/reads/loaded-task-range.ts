import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readRawReferenceRow } from './reads.js'
import { DomainCommandRejected, integer } from '../core/sql-domain.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../primitives.js'
import type { ActivityBasis, ActivityId, RawCut } from '../primitives.js'
import type { RawRefRange } from '../core/source-types.js'

export interface LoadedTaskSelection {
  readonly rawRange: RawRefRange
  readonly afterStartActivityId: ActivityId | null
  readonly limit: number
  readonly openTaskStartActivityIds: readonly ActivityId[]
}

/** Pure identical external window/refresh ingress for the two explicit task domains.
 * This does not introduce a generic activity-page command or infer execution state. */
export function prepareLoadedTaskSelection(
  original: LoadedTaskSelection,
  domain: 'summary' | 'decision',
): LoadedTaskSelection {
  const input = JSON.parse(canonicalJson(original)) as LoadedTaskSelection
  const exact = (value: unknown, keys: string) => {
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== keys
    )
      throw new TypeError(`Invalid ${domain} task selection shape`)
  }
  exact(input, 'afterStartActivityId,limit,openTaskStartActivityIds,rawRange')
  exact(input.rawRange, 'fromSeq,toSeq')
  rawSeq(input.rawRange.fromSeq)
  rawCut(input.rawRange.toSeq)
  if (input.rawRange.fromSeq > input.rawRange.toSeq)
    throw new TypeError(`${domain} task raw range is reversed`)
  if (input.afterStartActivityId !== null) activityId(input.afterStartActivityId)
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
    throw new TypeError(`${domain} task page limit is invalid`)
  if (
    !Array.isArray(input.openTaskStartActivityIds) ||
    input.openTaskStartActivityIds.length > 1000
  )
    throw new TypeError(`${domain} task refresh must name a bounded page`)
  const seen = new Set<number>()
  for (const id of input.openTaskStartActivityIds) {
    activityId(id)
    if (seen.has(id)) throw new TypeError(`${domain} task refresh repeats an identity`)
    seen.add(id)
  }
  return input
}

/** One task-domain read's requested window and its explicit accepted-SQL intersection.
 * This is query metadata only, never a persisted checkpoint or publication authority. */
export interface LoadedTaskRange {
  readonly basisActivityId: ActivityBasis
  readonly requestedRawRange: RawRefRange
  readonly rawRange: RawRefRange
  readonly acceptedRawEnd: RawCut
}

/** Pure same-view range proof shared by summary and decision pages. The caller owns its
 * short read transaction and has already detached/validated the external selection. A
 * displayed synthetic closer may exceed SQL intake; it is clipped explicitly, not adopted.
 * Only the actual tail is checked here, not public raw bodies or the whole historical log. */
export function readLoadedTaskRange(
  database: DatabaseSync,
  requested: RawRefRange,
): LoadedTaskRange {
  if (!database.isTransaction)
    throw new Error('Loaded task range requires its consistent read transaction')
  const enrollment = database
    .prepare(
      `SELECT actual.kind FROM enrollments AS enrollment
    LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1`,
    )
    .get()
  if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
  if (enrollment.kind !== 'enrollment') throw new Error('Task page lost its actual enrollment')
  const tail = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (tail === undefined) throw new Error('Managed task page lost its accepted basis')
  const basisActivityId = activityBasis(integer(tail.activityId))
  const row = database
    .prepare(
      `SELECT raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS activityKind
    FROM raw_events AS raw LEFT JOIN activities AS actual ON actual.activityId=raw.activityId ORDER BY raw.seq DESC` +
        ' LIMIT 1',
    )
    .get()
  const last = row === undefined ? null : readRawReferenceRow(row)
  if (last !== null && last.activityId > basisActivityId)
    throw new Error('Task page raw tail exceeds its actual accepted basis')
  const acceptedRawEnd = rawCut(last === null ? 0 : last.seq + 1)
  return {
    basisActivityId,
    requestedRawRange: requested,
    acceptedRawEnd,
    rawRange: {
      fromSeq: rawSeq(Math.min(requested.fromSeq, acceptedRawEnd)),
      toSeq: rawCut(Math.min(requested.toSeq, acceptedRawEnd)),
    },
  }
}

/** Translate a contiguous raw window to the inclusive activity positions following
 * those events. This is an indexed read of two endpoints in the page transaction. */
export function taskActivityBounds(database: DatabaseSync, range: LoadedTaskRange) {
  const { fromSeq, toSeq } = range.rawRange
  if (fromSeq >= toSeq) return null
  const raw = database.prepare('SELECT activityId FROM raw_events WHERE seq=?')
  const lower = integer(raw.get(fromSeq)?.activityId)
  const upper =
    toSeq === range.acceptedRawEnd ? range.basisActivityId : integer(raw.get(toSeq)?.activityId) - 1
  if (lower > upper) throw new Error('Task page lost its raw window ordering')
  return { lower, upper }
}

export function inTaskRange(seq: number, range: RawRefRange): boolean {
  return seq >= range.fromSeq && seq < range.toSeq
}
