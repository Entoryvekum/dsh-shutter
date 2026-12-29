import { hasSortedEnumerableKeys, isSafeInteger } from '../../validation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { parseRequestControlOverrides } from '../../call/request-controls.js'
import type { RequestControlOverrides } from '../../call/request-controls.js'
import { canonicalJson } from '../core/canonical-json.js'
import { acceptHistory, validateHistory } from '../maintenance/seal.js'
import {
  initializeQualityBaseline,
  adoptQualityMeasurement,
  readCurrentQualityBaseline,
  readInputQualityBaseline,
} from './quality-period.js'
import { DomainCommandRejected, integer, text } from '../core/sql-domain.js'
import { activityBasis, activityId, rawCut } from '../primitives.js'
import type { ActivityId, RawCut } from '../primitives.js'
import type { ContextSourceInput, HistorySource } from './context-types.js'

type Row = Record<string, SQLOutputValue>
function count(value: unknown): void {
  if (!isSafeInteger(value, 0, 'allow'))
    throw new TypeError('Invalid absolute precheck token reading')
}
function exact(value: unknown, keys: string, subject: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasSortedEnumerableKeys(value, keys)
  )
    throw new TypeError('Invalid exact ' + subject + ' shape')
}
/** Pure reusable field validation; callers already detached their enclosing command once.
 * This deliberately validates only readings, so precheck and before retain their own exact shape. */
export function validateContextReadings(input: ContextSourceInput): void {
  exact(
    input.context,
    'basisActivityId,controlOverrides,dependsOnActivityId,inputTokens',
    'context reading',
  )
  activityBasis(input.context.basisActivityId)
  activityId(input.context.dependsOnActivityId)
  count(input.context.inputTokens)
  parseRequestControlOverrides(input.context.controlOverrides)
  validateHistorySource(input.history)
}
/** Pure history ingress shared by after and context. Its FK/coverage proof remains transactional. */
export function prepareHistorySource(original: HistorySource): HistorySource {
  const history = JSON.parse(canonicalJson(original)) as HistorySource
  validateHistorySource(history)
  return history
}
function validateHistorySource(history: HistorySource): void {
  if (history === null || typeof history !== 'object' || Array.isArray(history))
    throw new TypeError('History source requires exactly one complete source')
  const keys = Object.keys(history).sort().join(',')
  if ('measurementActivityId' in history) {
    if (keys !== 'measurementActivityId')
      throw new TypeError('History source requires exactly one complete source')
    activityId(history.measurementActivityId)
  } else {
    if (keys !== 'dependsOnActivityId,reading')
      throw new TypeError('History source requires exactly one complete source')
    activityId(history.dependsOnActivityId)
    exact(
      history.reading,
      'anchorOffset,anchorStartSeq,conversionBoundarySeq,tokens',
      'history reading',
    )
    validateHistory(history.reading)
  }
}

/** Pure source-cut proof. Basis is an inclusive position; only the real last raw is a FK. */
function readContextRawEnd(database: DatabaseSync, input: ContextSourceInput): number {
  const raw = database
    .prepare(
      'SELECT raw.activityId,raw.seq,activity.kind FROM raw_events AS raw ' +
        `LEFT JOIN activities AS activity ON activity.activityId=raw.activityId
    WHERE raw.activityId<=? ORDER BY raw.activityId DESC LIMIT 1`,
    )
    .get(input.context.basisActivityId)
  if (raw !== undefined && raw.kind !== 'raw-event')
    throw new Error('Fixed precheck raw has a missing or invalid parent activity')
  const tail = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (
    raw === undefined ||
    integer(raw.activityId) !== input.context.dependsOnActivityId ||
    tail === undefined ||
    input.context.basisActivityId > integer(tail.activityId)
  )
    throw new DomainCommandRejected('Precheck has no matching accepted fixed raw source/basis')
  return integer(raw.seq) + 1
}

/** Pure proof that an older clock still covers this input's original content. Only actual
 * manager tags may advance append membership without advancing the raw-content clock. */
export function readHistoryCoverage(database: DatabaseSync, id: ActivityId, cut: number): Row {
  if (!database.isTransaction)
    throw new Error('History coverage requires its consistent source transaction')
  const row = database
    .prepare(
      'SELECT history.*,raw.seq,actual.kind AS historyKind,source.kind AS sourceKind' +
        ` FROM foreground_history_measurements AS history
    LEFT JOIN activities AS actual ON actual.activityId=history.activityId ` +
        `LEFT JOIN raw_events AS raw ON raw.activityId=history.dependsOnActivityId
    LEFT JOIN activities AS source ON source.activityId=raw.activityId WHERE history.activityId=?`,
    )
    .get(id)
  if (row === undefined) throw new Error('Precheck history FK has no actual reading')
  if (row.historyKind !== 'foreground-history-measurement' || row.sourceKind !== 'raw-event')
    throw new Error('Precheck history has a missing or invalid actual source activity')
  const end = integer(row.seq) + 1
  if (
    end > cut ||
    integer(row.anchorStartSeq) > integer(row.conversionBoundarySeq) ||
    integer(row.conversionBoundarySeq) > end
  )
    throw new DomainCommandRejected('Precheck history source escapes its fixed original prefix')
  const newer = database
    .prepare(
      `SELECT source.seq FROM block_sources AS source
    LEFT JOIN blocks AS start ON start.startTagSeq=source.seq LEFT JOIN blocks AS finish ON finish.endTagSeq=source.seq
    WHERE source.seq>=? AND source.seq<? AND start.number IS NULL AND finish.number IS NULL ORDER BY source.seq LIMIT 1`,
    )
    .get(end, cut)
  if (newer !== undefined)
    throw new DomainCommandRejected(
      'Existing history reading does not cover the newer original content',
    )
  return row
}

/** Exact kind/source/basis/control/history/baseline prove reuse. New readings with different
 * quality provenance keep their own fact. Late old inputs can use their real older baseline;
 * the source-ordered current query cannot switch the session back to that period. */
function acceptContextReading(
  database: DatabaseSync,
  input: ContextSourceInput,
  history: ActivityId,
): ActivityId {
  const reading = input.context
  const controls =
    reading.controlOverrides === null ? null : canonicalJson(reading.controlOverrides)
  const prior = readInputQualityBaseline(database, reading.basisActivityId)
  const any = prior ?? readCurrentQualityBaseline(database)
  const baseline = prior?.activityId ?? null
  const adopted = prior !== null || any === null
  const found = database
    .prepare(
      'SELECT reading.*,activity.kind AS activityKind FROM local_measurements AS reading ' +
        `LEFT JOIN activities AS activity ON activity.activityId=reading.activityId
    WHERE reading.kind='context' AND reading.dependsOnActivityId=? AND reading.basisActivityId=?` +
        ` AND reading.controlOverridesJson IS ?
    AND reading.foregroundHistoryMeasurementActivityId IS ? AND reading.baselineMeasurementActivityId IS ?` +
        ' ORDER BY reading.activityId LIMIT 2',
    )
    .all(
      reading.dependsOnActivityId,
      reading.basisActivityId,
      controls,
      adopted ? history : null,
      baseline,
    )
  if (found.length > 1) throw new Error('Duplicate exact noncall context identity')
  if (found[0] !== undefined) {
    if (found[0].activityKind !== 'local-measurement')
      throw new Error('Context reuse has a missing or invalid actual activity')
    if (integer(found[0].inputTokens) !== reading.inputTokens)
      throw new Error('Same actual context source/control has conflicting complete measurement')
    return activityId(integer(found[0].activityId))
  }
  const id = activityId(
    integer(
      BigInt(
        database.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run()
          .lastInsertRowid,
      ),
    ),
  )
  const initial = adopted && baseline === null
  database
    .prepare(
      'INSERT INTO ' +
        ('local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,controlOverridesJson,' +
          'inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId)') +
        `
    VALUES (?,'context',?,?,?,?,?,?)`,
    )
    .run(
      id,
      reading.dependsOnActivityId,
      reading.basisActivityId,
      controls,
      reading.inputTokens,
      adopted ? history : null,
      adopted ? (baseline ?? id) : null,
    )
  if (initial) initializeQualityBaseline(database, id)
  if (adopted) adoptQualityMeasurement(database, id)
  return id
}

/** The actual source/history/context facts own reuse; this helper joins an existing source
 * transaction and creates no stage, expiry, block sample, interval or independent notification. */
export function acceptHistorySource(
  database: DatabaseSync,
  input: HistorySource,
  cut: RawCut,
): { readonly activityId: ActivityId; readonly tokens: number } {
  if (!database.isTransaction) throw new Error('History source requires its enclosing transaction')
  validateHistorySource(input)
  rawCut(cut)
  const id =
    'measurementActivityId' in input
      ? input.measurementActivityId
      : acceptHistory(database, input.dependsOnActivityId, input.reading)
  const row = readHistoryCoverage(database, id, cut)
  return { activityId: id, tokens: integer(row.tokens) }
}
export interface ContextSourceAcceptance {
  readonly contextMeasurementActivityId: ActivityId
  readonly foregroundHistoryMeasurementActivityId: ActivityId
  readonly rawEnd: RawCut
  readonly historyTokens: number
}
/** Same source acceptance used by precheck and before. The enclosing owner supplies prepared
 * detached readings; all source writes participate in its transaction, never a nested commit. */
export function acceptContextSource(
  database: DatabaseSync,
  input: ContextSourceInput,
): ContextSourceAcceptance {
  if (!database.isTransaction) throw new Error('Context source requires its enclosing transaction')
  const enrollment = database
    .prepare(
      'SELECT actual.kind FROM enrollments AS enrollment ' +
        'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
    )
    .get()
  if (enrollment === undefined)
    throw new DomainCommandRejected('Context reading requires an enrolled target')
  if (enrollment.kind !== 'enrollment') throw new Error('Context reading lost its real enrollment')
  const cut = rawCut(readContextRawEnd(database, input))
  const history = acceptHistorySource(database, input.history, cut)
  const id = acceptContextReading(database, input, history.activityId)
  return {
    contextMeasurementActivityId: id,
    foregroundHistoryMeasurementActivityId: history.activityId,
    rawEnd: cut,
    historyTokens: history.tokens,
  }
}

/** Pure historical control delta at the adopted measurement, independent of live model settings. */
export function readContextControls(
  database: DatabaseSync,
  id: ActivityId,
): RequestControlOverrides {
  const row = database
    .prepare('SELECT controlOverridesJson FROM local_measurements WHERE activityId=?')
    .get(id)
  if (row === undefined) throw new Error('Adopted context lost its actual control source')
  let controls: RequestControlOverrides
  try {
    controls =
      row.controlOverridesJson === null
        ? null
        : (JSON.parse(text(row.controlOverridesJson)) as RequestControlOverrides)
    parseRequestControlOverrides(controls)
    if (row.controlOverridesJson !== null && canonicalJson(controls) !== row.controlOverridesJson)
      throw new Error('Noncanonical persisted context delta')
  } catch (cause: unknown) {
    throw new Error('Adopted context lost its actual control difference', { cause })
  }
  return controls
}
