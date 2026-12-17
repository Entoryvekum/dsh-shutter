import type { DatabaseSync } from 'node:sqlite'
import { readCallAccountingSource } from '../accounting/call-accounting-source.js'
import { canonicalJson } from '../core/canonical-json.js'
import { readOriginalCallPriceSource } from '../accounting/prices.js'
import { readForegroundCallBaseline } from '../accounting/quality-period.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { readRawCutAtBasis } from '../maintenance/task-sources.js'
import { activityBasis, activityId } from '../primitives.js'
import type { ActivityBasis, ActivityId, CallPurpose, RawCut } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'

export interface ReadPendingCallCalculations {
  readonly afterStartActivityId: ActivityId | null
  readonly limit: number
}
export interface PendingCallCalculation {
  readonly startActivityId: ActivityId
  readonly inputBasisActivityId: ActivityBasis
  readonly purpose: CallPurpose
  readonly end: {
    readonly activityId: ActivityId
    readonly kind: 'committed' | 'abandoned' | 'complete' | 'error' | 'cancelled'
    readonly raw: RawRef | null
  }
  readonly calculators: readonly ('local' | 'provider')[]
}
export interface PendingCallCalculations {
  readonly basisActivityId: ActivityBasis
  readonly items: readonly PendingCallCalculation[]
  readonly nextCursor: ActivityId | null
  readonly hasMore: boolean
}
export interface ForegroundRecoveryReference {
  readonly basisActivityId: ActivityBasis
  /** Last actual foreground start, including a closed one. This is never permission to
   * bind an assistant event; continuous control/same-prefix proof belongs to its owner. */
  readonly latest: null | {
    readonly startActivityId: ActivityId
    readonly inputBasisActivityId: ActivityBasis
    readonly rawEnd: RawCut
    readonly end: null | {
      readonly activityId: ActivityId
      readonly kind: 'committed' | 'abandoned'
    }
  }
}

/** Pure detached page ingress. The unit of pagination is a real call, not a calculator. */
export function preparePendingCallCalculations(
  original: ReadPendingCallCalculations,
): ReadPendingCallCalculations {
  const input = JSON.parse(canonicalJson(original)) as ReadPendingCallCalculations
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).sort().join(',') !== 'afterStartActivityId,limit'
  )
    throw new TypeError('Invalid pending call selection')
  if (input.afterStartActivityId !== null) activityId(input.afterStartActivityId)
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
    throw new TypeError('Invalid pending call page limit')
  return input
}

/** Pure current-tail proof within this reader's short transaction; no history/body scan. */
function acceptedBasis(database: DatabaseSync): ActivityBasis {
  const enrollment = database
    .prepare(
      'SELECT actual.kind FROM enrollments AS enrollment ' +
        'LEFT JOIN activities AS actual ON actual.activityId=enrollment.activityId LIMIT 1',
    )
    .get()
  if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
  if (enrollment.kind !== 'enrollment')
    throw new Error('Call recovery read lost its actual enrollment')
  const row = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (row === undefined) throw new Error('Call recovery read lost its accepted basis')
  return activityBasis(integer(row.activityId))
}

export const PENDING_CALL_PAGE_SQL =
  'SELECT callStartActivityId FROM pending_call_calculations WHERE callStartActivityId>? GROUP BY callStartActivityId' +
  ' ORDER BY callStartActivityId LIMIT ?'

/** Pure pending-PK page. Both obligations of one call stay together. Actual end/source and
 * accepted entries are checked in the same view; incomplete accepted entries are final too.
 * No response, input body, arbitrary old call, allocation or notification is involved. */
export function readPendingCallCalculations(
  database: DatabaseSync,
  original: ReadPendingCallCalculations,
): PendingCallCalculations {
  const input = preparePendingCallCalculations(original)
  return transaction(database, false, () => {
    const basisActivityId = acceptedBasis(database)
    const selected = database
      .prepare(PENDING_CALL_PAGE_SQL)
      .all(input.afterStartActivityId ?? 0, input.limit + 1)
    const items = selected.slice(0, input.limit).map((row) => {
      const start = activityId(integer(row.callStartActivityId))
      const parents = database
        .prepare(
          `SELECT endActivityId,endKind FROM foreground_requests WHERE startActivityId=?
        UNION ALL SELECT endActivityId,endKind FROM maintenance_calls WHERE startActivityId=?`,
        )
        .all(start, start)
      if (parents.length !== 1 || parents[0]!.endActivityId === null)
        throw new Error('Pending calculation lost its unique ended call')
      const end = activityId(integer(parents[0]!.endActivityId))
      const source = readCallAccountingSource(database, end)
      const kind = parents[0]!.endKind
      if (
        kind !== 'committed' &&
        kind !== 'abandoned' &&
        kind !== 'complete' &&
        kind !== 'error' &&
        kind !== 'cancelled'
      )
        throw new Error('Pending calculation has an invalid actual end kind')
      if (
        source.kind !== 'linked' ||
        source.startActivityId !== start ||
        source.pullObserved === false ||
        source.basisActivityId >= start ||
        end > basisActivityId ||
        (source.purpose === 'foreground'
          ? kind !== 'committed' && kind !== 'abandoned'
          : kind !== 'complete' && kind !== 'error' && kind !== 'cancelled')
      )
        throw new Error('Pending calculation contradicts its actual call/end source')
      const calculators = database
        .prepare(
          'SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator',
        )
        .all(start)
        .map((value) => {
          const calculator = value.calculator
          if (calculator !== 'local' && calculator !== 'provider')
            throw new Error('Pending calculation has an invalid calculator')
          const exists =
            calculator === 'local'
              ? database
                  .prepare(
                    "SELECT 1 FROM local_measurements WHERE kind='call' AND dependsOnActivityId=?",
                  )
                  .get(end)
              : database
                  .prepare('SELECT 1 FROM provider_measurements WHERE dependsOnActivityId=?')
                  .get(end)
          if (exists !== undefined)
            throw new Error('Pending calculation retained an already accepted call entry')
          return calculator
        })
      if (calculators.length === 0 || calculators.length > 2)
        throw new Error('Pending call lost its exact calculator obligations')
      const result: PendingCallCalculation = {
        startActivityId: start,
        inputBasisActivityId: source.basisActivityId,
        purpose: source.purpose,
        end: { activityId: end, kind, raw: source.raw },
        calculators,
      }
      return result
    })
    return {
      basisActivityId,
      items,
      nextCursor: items.at(-1)?.startActivityId ?? null,
      hasMore: selected.length > input.limit,
    }
  })
}

/** Pure indexed latest-start read. Deliberately do not filter on end=NULL and fall through
 * a later closed start to an older lost intent. Returned addresses grant no continuity,
 * response association, retry or model-execution authority. Materials remain cold/addressed. */
export function readForegroundRecoveryReference(
  database: DatabaseSync,
): ForegroundRecoveryReference {
  return transaction(database, false, () => {
    const basisActivityId = acceptedBasis(database)
    const row = database
      .prepare(
        'SELECT startActivityId,inputBasisActivityId,endActivityId,endKind,endPullObserved,endPayloadId,' +
          `inputOverridePayloadId,routeId
      FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1`,
      )
      .get()
    if (row === undefined) return { basisActivityId, latest: null }
    const start = activityId(integer(row.startActivityId))
    const basis = activityBasis(integer(row.inputBasisActivityId))
    const parent = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(start)
    if (
      start > basisActivityId ||
      basis >= start ||
      parent?.kind !== 'foreground-request-start' ||
      parent.resultOfActivityId !== null ||
      (basis !== 0 &&
        database.prepare('SELECT 1 FROM activities WHERE activityId=?').get(basis) === undefined)
    )
      throw new Error('Recovery foreground start lost its original identity/input basis')
    const price = readOriginalCallPriceSource(database, start)
    if (
      price.routeId !== integer(row.routeId) ||
      database.prepare('SELECT 1 FROM call_cache_inputs WHERE callStartActivityId=?').get(start) ===
        undefined
    )
      throw new Error('Recovery foreground start lost its original price/cache source')
    readForegroundCallBaseline(database, start)
    if (
      row.inputOverridePayloadId !== null &&
      database
        .prepare('SELECT 1 FROM request_payloads WHERE payloadId=?')
        .get(text(row.inputOverridePayloadId)) === undefined
    )
      throw new Error('Recovery foreground start lost its input difference address')
    const rawEnd = readRawCutAtBasis(database, basis)
    if (row.endActivityId === null) {
      if (row.endKind !== null || row.endPullObserved !== null || row.endPayloadId !== null)
        throw new Error('Open recovery foreground start has invented termination material')
      return {
        basisActivityId,
        latest: { startActivityId: start, inputBasisActivityId: basis, rawEnd, end: null },
      }
    }
    const end = activityId(integer(row.endActivityId))
    const source = readCallAccountingSource(database, end)
    if (
      source.kind !== 'linked' ||
      source.purpose !== 'foreground' ||
      source.startActivityId !== start ||
      source.basisActivityId !== basis ||
      end > basisActivityId ||
      (row.endKind !== 'committed' && row.endKind !== 'abandoned')
    )
      throw new Error('Recovery foreground start lost its exact accepted end')
    return {
      basisActivityId,
      latest: {
        startActivityId: start,
        inputBasisActivityId: basis,
        rawEnd,
        end: { activityId: end, kind: row.endKind },
      },
    }
  })
}
