import { isContextExhausted } from '../../economics/context-quality.js'
import type { ProviderQuantities } from './economic-model.js'
import type { DatabaseSync } from 'node:sqlite'
import { originalCallPrice } from './prices.js'
import { integer, safeInteger } from '../core/sql-domain.js'
import { activityId, activityBasis, routeId } from '../primitives.js'
import type { AcceptedQualityMeasurement, CurrentQuality } from './context-types.js'
import type { ActivityBasis, ActivityId, RouteId } from '../primitives.js'

/** An actual self-baseline measurement, not a separate period/state/completion record. */
export interface QualityBaseline {
  readonly activityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly dependsOnActivityId: ActivityId
  readonly inputTokens: number
  readonly kind: 'context' | 'after'
}
/** Position is real committed raw / abandoned end, and never a late entry's acceptance ID.
 * Original registration proves a lost old call must not decrement a newer period's group. */
export interface ForegroundQualitySource {
  readonly startActivityId: ActivityId | null
  readonly positionActivityId: ActivityId
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly registeredBaselineActivityId: ActivityId | null
}

function write(database: DatabaseSync): void {
  if (!database.isTransaction)
    throw new Error('Quality changes require their actual source transaction')
}

/** Pure bounded control projection. After inherits its actual adopted before controls;
 * it never borrows the current route or a later measurement's correction. */
export function readMeasurementCorrection(database: DatabaseSync, id: ActivityId): number {
  const row = database
    .prepare(
      `SELECT reading.kind,
    CASE WHEN reading.kind='after' THEN before.contextTokenCorrection ELSE reading.contextTokenCorrection END AS tokenCorrection,
    before.activityId AS beforeId
    FROM local_measurements AS reading
    LEFT JOIN compression_completions AS completion ON completion.afterMeasurementActivityId=reading.activityId
    LEFT JOIN decisions AS decision ON decision.activityId=completion.decisionActivityId
    LEFT JOIN local_measurements AS before ON before.activityId=decision.beforeMeasurementActivityId
    WHERE reading.activityId=?`,
    )
    .get(id)
  if (row === undefined || (row.kind === 'after' && row.beforeId === null))
    throw new Error('Quality measurement lost its actual correction source')
  return measurementCorrection(row.tokenCorrection)
}

/** Pure decoder of the generated scalar. The override text remains the only stored input. */
export function measurementCorrection(value: unknown): number {
  if (value === null) return 1
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error('Invalid measurement token correction')
  return value
}

/** Pure optional projection; the default is represented by absence throughout public reads. */
export function readMeasurementCorrectionFields(
  database: DatabaseSync,
  id: ActivityId,
): { readonly tokenCorrection?: number } {
  const tokenCorrection = readMeasurementCorrection(database, id)
  return tokenCorrection === 1 ? {} : { tokenCorrection }
}

/** The accepted context/after fact owns this projection in its source transaction.
 * Reuse never invokes this mutation; reconstruction replays surviving facts in acceptance order. */
export function adoptQualityMeasurement(database: DatabaseSync, id: ActivityId): void {
  write(database)
  const accepted = measurement(database, id)
  if (!isContextExhausted(accepted.inputTokens, accepted.tokenCorrection)) return
  if (database.prepare('SELECT 1 FROM quality_measurement_references').get() !== undefined) return
  database.prepare('INSERT INTO quality_measurement_references VALUES (?)').run(id)
}

/** Pure indexed source-period predecessor shared by baseline and adopted-reading proofs. */
function baselineAt(database: DatabaseSync, basis: ActivityBasis): ActivityId | null {
  const row = database
    .prepare(
      `SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId=activityId AND basisActivityId<=?
    ORDER BY basisActivityId DESC,dependsOnActivityId DESC,activityId DESC LIMIT 1`,
    )
    .get(basis)
  return row === undefined ? null : activityId(integer(row.activityId))
}

/** Pure bounded source proof. Full current L remains the source-ordered adopted-measurement
 * reader's responsibility; this narrow object only identifies the actual baseline boundary. */
function baseline(database: DatabaseSync, id: ActivityId): QualityBaseline {
  const row = database
    .prepare(
      'SELECT reading.kind,reading.dependsOnActivityId,reading.basisActivityId,reading.inputTokens,' +
        `reading.baselineMeasurementActivityId,
    activity.kind AS activityKind,source.kind AS sourceKind,history.activityId AS historyId,historySource.kind ` +
        `AS historyKind FROM local_measurements AS reading
    LEFT JOIN activities AS activity ON activity.activityId=reading.activityId ` +
        `LEFT JOIN activities AS source ON source.activityId=reading.dependsOnActivityId
    LEFT JOIN foreground_history_measurements AS history ON ` +
        `history.activityId=reading.foregroundHistoryMeasurementActivityId
    LEFT JOIN activities AS historySource ON historySource.activityId=history.activityId WHERE reading.activityId=?`,
    )
    .get(id)
  if (
    row === undefined ||
    row.activityKind !== 'local-measurement' ||
    (row.kind !== 'context' && row.kind !== 'after') ||
    row.sourceKind !== 'raw-event' ||
    integer(row.baselineMeasurementActivityId) !== id ||
    row.historyId === null ||
    row.historyKind !== 'foreground-history-measurement'
  )
    throw new Error('Missing or invalid actual quality baseline source')
  const basis = activityBasis(integer(row.basisActivityId))
  const depends = activityId(integer(row.dependsOnActivityId))
  if (depends > basis || basis >= id)
    throw new Error('Actual quality baseline has invalid source order')
  const raw = database
    .prepare(
      'SELECT activityId FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(basis)
  if (raw === undefined || integer(raw.activityId) !== depends)
    throw new Error('Actual quality baseline has no matching fixed raw boundary')
  if (row.kind === 'after') {
    const completion = database
      .prepare(
        `SELECT completion.activityId,receipt.activityId AS receiptId FROM compression_completions AS completion
      LEFT JOIN replacement_receipts AS receipt ON receipt.activityId=completion.activityId` +
          ` AND receipt.decisionActivityId=completion.decisionActivityId
      WHERE completion.afterMeasurementActivityId=? AND completion.activityId=?`,
      )
      .get(id, depends)
    if (completion === undefined || completion.receiptId === null)
      throw new Error('Quality after has no actual complete receipt source')
  }
  return {
    activityId: id,
    basisActivityId: basis,
    dependsOnActivityId: depends,
    inputTokens: integer(row.inputTokens),
    kind: row.kind,
  }
}

/** Pure last adopted baseline by its actual content source. This is not current-context L. */
export function readCurrentQualityBaseline(database: DatabaseSync): QualityBaseline | null {
  return adoptedBaseline(database)
}
/** Pure historical input-period lookup; accepted A may be later than its original basis.
 * No later after/current context is substituted into an older fixed input. */
export function readInputQualityBaseline(
  database: DatabaseSync,
  basis: ActivityBasis,
): QualityBaseline | null {
  return adoptedBaseline(database, basis)
}

/** Pure narrow adopted-measurement proof. Full controls/body are deliberately not selected;
 * quality current/baseline/first are read in the caller's same consistent SQL view. */
function measurement(database: DatabaseSync, id: ActivityId): AcceptedQualityMeasurement {
  const row = database
    .prepare(
      'SELECT reading.kind,reading.basisActivityId,reading.dependsOnActivityId,reading.inputTokens,' +
        `reading.foregroundHistoryMeasurementActivityId,reading.baselineMeasurementActivityId,
    activity.kind AS activityKind,raw.activityId AS rawId,source.kind AS sourceKind,history.activityId AS historyId,` +
        `historySource.kind AS historyKind FROM local_measurements AS reading
    LEFT JOIN activities AS activity ON activity.activityId=reading.activityId ` +
        'LEFT JOIN raw_events AS raw ON raw.activityId=reading.dependsOnActivityId ' +
        `LEFT JOIN activities AS source ON source.activityId=raw.activityId
    LEFT JOIN foreground_history_measurements AS history ON ` +
        'history.activityId=reading.foregroundHistoryMeasurementActivityId ' +
        'LEFT JOIN activities AS historySource ON historySource.activityId=history.activityId WHERE reading.activityId=?',
    )
    .get(id)
  if (
    row === undefined ||
    row.activityKind !== 'local-measurement' ||
    (row.kind !== 'context' && row.kind !== 'after') ||
    row.rawId === null ||
    row.sourceKind !== 'raw-event' ||
    row.historyId === null ||
    row.historyKind !== 'foreground-history-measurement' ||
    row.baselineMeasurementActivityId === null
  )
    throw new Error('Adopted quality measurement lost its actual source')
  const basis = activityBasis(integer(row.basisActivityId))
  const depends = activityId(integer(row.dependsOnActivityId))
  const base = activityId(integer(row.baselineMeasurementActivityId))
  const original = baseline(database, base)
  const last = database
    .prepare(
      'SELECT activityId FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(basis)
  if (
    depends > basis ||
    basis >= id ||
    original.basisActivityId > basis ||
    baselineAt(database, basis) !== base ||
    last === undefined ||
    integer(last.activityId) !== depends ||
    (row.kind === 'after' && base !== id)
  )
    throw new Error('Adopted quality measurement has invalid source/baseline order')
  return {
    activityId: id,
    kind: row.kind,
    basisActivityId: basis,
    dependsOnActivityId: depends,
    inputTokens: integer(row.inputTokens),
    ...readMeasurementCorrectionFields(database, id),
    foregroundHistoryMeasurementActivityId: activityId(
      integer(row.foregroundHistoryMeasurementActivityId),
    ),
    baselineMeasurementActivityId: base,
  }
}

/** Pure latest adopted measurement by content source, shared with paged retention reads. */
function currentQualityRow(database: DatabaseSync) {
  const row = database
    .prepare(
      `SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL
    ORDER BY basisActivityId DESC,dependsOnActivityId DESC,activityId DESC LIMIT 1`,
    )
    .get()
  return row
}

/** Pure current calibration for displaying ages in this page's consistent view. */
export function readAgeCorrection(database: DatabaseSync) {
  const row = currentQualityRow(database)
  return row === undefined
    ? {}
    : readMeasurementCorrectionFields(database, activityId(integer(row.activityId)))
}

/** Pure current/base/actual-first read. The existing unique period provenance algorithm is
 * reused; no hasBaseline/exhaustion state or fallback first fact is synthesized by this read. */
export function readCurrentQuality(database: DatabaseSync): CurrentQuality {
  const adopted = readCurrentQualityBaseline(database)
  const row = currentQualityRow(database)
  const first = database
    .prepare(
      'SELECT firstExhaustionMeasurementActivityId AS activityId FROM quality_measurement_references',
    )
    .get()
  if (adopted === null) {
    if (row !== undefined || first !== undefined)
      throw new Error('Quality adoption/first fact exists without its actual baseline')
    return { current: null, baseline: null, firstExhaustion: null }
  }
  if (row === undefined) throw new Error('Current quality baseline has no adopted measurement')
  const current = measurement(database, activityId(integer(row.activityId)))
  const base = measurement(database, adopted.activityId)
  const firstExhaustion =
    first === undefined ? null : measurement(database, activityId(integer(first.activityId)))
  if (
    current.baselineMeasurementActivityId !== base.activityId ||
    (isContextExhausted(current.inputTokens, current.tokenCorrection) &&
      firstExhaustion === null) ||
    (firstExhaustion !== null &&
      !isContextExhausted(firstExhaustion.inputTokens, firstExhaustion.tokenCorrection))
  )
    throw new Error('Current quality measurement contradicts its baseline/first exhaustion fact')
  return { current, baseline: base, firstExhaustion }
}

/** Pure indexed adopted-reading lookup. A surviving child with a broken baseline is an error,
 * never an apparently empty period that a later precheck may repair by inventing a new initial. */
function adoptedBaseline(database: DatabaseSync, upper?: ActivityBasis): QualityBaseline | null {
  const statement = database.prepare(
    'SELECT reading.kind,reading.basisActivityId,reading.baselineMeasurementActivityId,activity.kind AS activityKind,' +
      `history.activityId AS historyId FROM local_measurements AS reading
    LEFT JOIN activities AS activity ON activity.activityId=reading.activityId LEFT JOIN ` +
      `foreground_history_measurements AS history ON history.activityId=reading.foregroundHistoryMeasurementActivityId
    WHERE reading.baselineMeasurementActivityId IS NOT NULL ` +
      `${upper === undefined ? '' : 'AND reading.basisActivityId<=?'}
    ORDER BY reading.basisActivityId DESC,reading.dependsOnActivityId DESC,reading.activityId DESC LIMIT 1`,
  )
  const row = upper === undefined ? statement.get() : statement.get(upper)
  if (row === undefined) return null
  if (
    row.activityKind !== 'local-measurement' ||
    (row.kind !== 'context' && row.kind !== 'after') ||
    row.historyId === null
  )
    throw new Error('Adopted quality reading lost its actual source')
  const result = baseline(database, activityId(integer(row.baselineMeasurementActivityId)))
  const basis = integer(row.basisActivityId)
  if (
    result.basisActivityId > basis ||
    baselineAt(database, activityBasis(basis)) !== result.activityId
  )
    throw new Error('Adopted quality reading changed its actual source period')
  return result
}
/** Pure actual start-period registration. Baselines, unlike ordinary contexts, advance only
 * at initial adoption or a real last-receipt after, so this indexed actual-A predecessor is exact. */
export function readForegroundCallBaseline(
  database: DatabaseSync,
  start: ActivityId,
): QualityBaseline {
  const call = database
    .prepare(
      'SELECT call.startActivityId,activity.kind FROM foreground_requests AS call ' +
        'LEFT JOIN activities AS activity ON activity.activityId=call.startActivityId WHERE call.startActivityId=?',
    )
    .get(start)
  if (call === undefined || call.kind !== 'foreground-request-start')
    throw new Error('Quality provenance requires a real foreground start')
  const row = database
    .prepare(
      'SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId=activityId AND activityId<?' +
        ' ORDER BY activityId DESC LIMIT 1',
    )
    .get(start)
  if (row === undefined)
    throw new Error('Foreground start has no promised adopted quality baseline')
  return baseline(database, activityId(integer(row.activityId)))
}

/** Pure membership proof uses real settlement position. The original registration additionally
 * excludes a lost old call; its late result cannot borrow a newer period's unresolved group. */
function current(database: DatabaseSync, source: ForegroundQualitySource): boolean {
  const actual = readCurrentQualityBaseline(database)
  if (source.startActivityId !== null) {
    const original = readForegroundCallBaseline(database, source.startActivityId)
    if (
      source.registeredBaselineActivityId !== original.activityId ||
      source.priceActivityId === null
    )
      throw new Error('Linked quality source lost its actual registration')
    if (actual === null) throw new Error('Foreground call has no promised current quality baseline')
    if (original.activityId !== actual.activityId) return false
  } else if (source.registeredBaselineActivityId !== null || source.priceActivityId !== null)
    throw new Error('Unassociated quality source fabricated a registration or original price')
  return actual !== null && source.positionActivityId > actual.basisActivityId
}

/** The new initial self-baseline and source aggregates commit together. No separate initialization
 * phase exists; a repeated context reuses its real row and never invokes this mutation again. */
export function initializeQualityBaseline(database: DatabaseSync, id: ActivityId): void {
  write(database)
  const initial = baseline(database, id)
  if (
    initial.kind !== 'context' ||
    database
      .prepare(
        'SELECT 1 FROM local_measurements WHERE baselineMeasurementActivityId=activityId AND activityId!=? LIMIT 1',
      )
      .get(id) !== undefined
  )
    throw new Error('Initial quality baseline is not the sole actual initial adoption')
  if (database.prepare('SELECT 1 FROM quality_usage_totals LIMIT 1').get() !== undefined)
    throw new Error('Quality aggregates exist without an actual baseline')
  if (database.prepare('SELECT 1 FROM foreground_requests LIMIT 1').get() !== undefined)
    throw new Error('Managed foreground start has no real initial baseline')
  for (const row of database
    .prepare(
      'SELECT routeId,COUNT(*) AS unresolved FROM foreground_settlements AS settlement' +
        ` JOIN activities AS activity ON activity.activityId=settlement.eventActivityId
    WHERE settlement.eventActivityId>? AND activity.resultOfActivityId IS NULL GROUP BY routeId`,
    )
    .all(initial.basisActivityId)) {
    database
      .prepare('INSERT INTO quality_usage_totals VALUES (?,NULL,NULL,0,0,0,0,?)')
      .run(integer(row.routeId), integer(row.unresolved))
  }
}

/** The actual new start PK, original rule and enclosing start transaction own this increment;
 * equal request content is another call, never a reason to suppress registration. */
export function registerForegroundQualityStart(database: DatabaseSync, start: ActivityId): void {
  write(database)
  const original = originalCallPrice(database, start)
  const registered = readForegroundCallBaseline(database, start)
  const actual = readCurrentQualityBaseline(database)
  if (actual === null || actual.activityId !== registered.activityId)
    throw new Error('Foreground start did not register in its actual current quality period')
  const group = database
    .prepare(
      'SELECT routeId FROM quality_usage_totals WHERE priceActivityId=? AND tierOrdinal IS NULL',
    )
    .get(original.activityId)
  if (group !== undefined && integer(group.routeId) !== original.routeId)
    throw new Error('Original unresolved quality group changed its route')
  database
    .prepare(
      'INSERT INTO ' +
        `quality_usage_totals(routeId,priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls)
    VALUES (?,?,NULL,0,0,0,0,1) ON CONFLICT(priceActivityId) WHERE priceActivityId IS NOT NULL` +
        ' AND tierOrdinal IS NULL DO UPDATE SET unresolvedCalls=unresolvedCalls+1',
    )
    .run(original.routeId, original.activityId)
}

/** The new unassociated settlement owns this increment. Missing original price remains unresolved
 * even when an independent provider measurement has all four quantities. */
export function registerUnassociatedQuality(database: DatabaseSync, event: ActivityId): void {
  write(database)
  const row = database
    .prepare(
      'SELECT settlement.routeId,settlement.priceActivityId,activity.kind,activity.resultOfActivityId,raw.activityId ' +
        `AS rawId FROM foreground_settlements AS settlement
    LEFT JOIN activities AS activity ON activity.activityId=settlement.eventActivityId ` +
        'LEFT JOIN raw_events AS raw ON raw.activityId=settlement.eventActivityId WHERE settlement.eventActivityId=?',
    )
    .get(event)
  if (
    row === undefined ||
    row.kind !== 'raw-event' ||
    row.rawId === null ||
    row.resultOfActivityId !== null ||
    row.priceActivityId !== null
  )
    throw new Error('Unassociated quality registration has no matching actual settlement')
  const route = routeId(integer(row.routeId))
  const source: ForegroundQualitySource = {
    startActivityId: null,
    positionActivityId: event,
    routeId: route,
    priceActivityId: null,
    registeredBaselineActivityId: null,
  }
  if (!current(database, source)) return
  database
    .prepare(
      'INSERT INTO quality_usage_totals VALUES (?,NULL,NULL,0,0,0,0,1) ON CONFLICT(routeId) WHERE priceActivityId IS NULL' +
        ` AND tierOrdinal IS NULL
    DO UPDATE SET unresolvedCalls=unresolvedCalls+1`,
    )
    .run(route)
}

/** Only a newly accepted real end/entry invokes this decrement inside its completion transaction.
 * The original unknown group must already exist; no result-tier row is decremented or fabricated. */
function removeUnresolved(database: DatabaseSync, source: ForegroundQualitySource): void {
  if (source.priceActivityId === null)
    throw new Error('Unassociated quality cost cannot become resolved')
  const row = database
    .prepare(
      'SELECT * FROM quality_usage_totals WHERE routeId=? AND priceActivityId=? AND tierOrdinal IS NULL',
    )
    .get(source.routeId, source.priceActivityId)
  if (row === undefined || integer(row.unresolvedCalls) < 1)
    throw new Error('Current call lost its original unresolved quality group')
  if (
    [row.uncachedInput, row.cacheRead, row.cacheWrite, row.output].some(
      (value) => integer(value) !== 0,
    )
  )
    throw new Error('Unknown quality group contains priced usage')
  const remaining = integer(row.unresolvedCalls) - 1
  if (remaining === 0)
    database
      .prepare(
        'DELETE FROM quality_usage_totals WHERE routeId=? AND priceActivityId=? AND tierOrdinal IS NULL',
      )
      .run(source.routeId, source.priceActivityId)
  else
    database
      .prepare(
        'UPDATE quality_usage_totals SET unresolvedCalls=? WHERE routeId=? AND priceActivityId=? AND tierOrdinal IS NULL',
      )
      .run(remaining, source.routeId, source.priceActivityId)
}

/** One newly accepted actual no-pull end proves no usage. Replay is handled by that real end
 * fact in the outer writer; this helper creates no per-call quality phase or zero usage row. */
export function acceptNoPullQuality(database: DatabaseSync, source: ForegroundQualitySource): void {
  write(database)
  if (source.startActivityId === null)
    throw new Error('Unassociated settlement cannot take the no-pull branch')
  const end = database
    .prepare(
      'SELECT endActivityId,endPullObserved FROM foreground_requests WHERE startActivityId=?',
    )
    .get(source.startActivityId)
  if (
    end === undefined ||
    integer(end.endActivityId) !== source.positionActivityId ||
    end.endPullObserved !== 0n
  )
    throw new Error('Quality no-pull source is not an actual matching end')
  if (current(database, source)) removeUnresolved(database, source)
}

/** The local entry projection owns classification and exactly-once acceptance. Its prefix
 * and current quality group advance in one transaction, including reconstruction. */
export function acceptLocalQuality(
  database: DatabaseSync,
  source: ForegroundQualitySource,
  tier: number,
  usage: ProviderQuantities,
): void {
  write(database)
  if (source.startActivityId === null || source.priceActivityId === null)
    throw new Error('Local quality requires a linked foreground call with original price')
  if (!current(database, source)) return
  const values = [usage.uncachedInput, usage.cacheRead, usage.cacheWrite, usage.output]
  const old = database
    .prepare(
      'SELECT routeId,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals' +
        ' WHERE priceActivityId=? AND tierOrdinal=?',
    )
    .get(source.priceActivityId, tier)
  if (old !== undefined && integer(old.routeId) !== source.routeId)
    throw new Error('Priced quality group changed its original route')
  if (old !== undefined && integer(old.unresolvedCalls) !== 0)
    throw new Error('Priced quality result group contains unresolved calls')
  const totals = values.map((value, index) =>
    safeInteger(
      BigInt(value) +
        BigInt(
          old === undefined
            ? 0
            : integer(old[['uncachedInput', 'cacheRead', 'cacheWrite', 'output'][index]!]),
        ),
    ),
  )
  removeUnresolved(database, source)
  database
    .prepare(
      'INSERT INTO quality_usage_totals VALUES (?,?,?,?,?,?,?,0) ON CONFLICT(priceActivityId,tierOrdinal)' +
        ` WHERE priceActivityId IS NOT NULL AND tierOrdinal IS NOT NULL
    DO UPDATE SET uncachedInput=excluded.uncachedInput,cacheRead=excluded.cacheRead,cacheWrite=excluded.cacheWrite,` +
        'output=excluded.output',
    )
    .run(source.routeId, source.priceActivityId, tier, ...totals)
}
