import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { validateCallCacheInput } from './call-starts.js'
import { originalCallPrice } from './prices.js'
import { readForegroundCallBaseline } from './quality-period.js'
import type { ForegroundQualitySource } from './quality-period.js'
import { integer, nullableText, text } from '../core/sql-domain.js'
import { activityBasis, activityId, rawSeq, routeId } from '../primitives.js'
import type { ActivityBasis, ActivityId, RouteId } from '../primitives.js'
import type { CallCacheInput } from './call-types.js'
import type { RawRef } from '../core/source-types.js'
import type { PriceRule } from './economic-model.js'

interface LinkedSource {
  readonly kind: 'linked'
  readonly routeId: RouteId
  readonly startActivityId: ActivityId
  readonly endActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly originalPrice: PriceRule
  /** Null preserves known local measurements but forbids a valid local billing tier/prefix.
   * Independent complete provider usage may still prove its own original-price classification. */
  readonly pullObserved: boolean | null
  readonly cacheInput: CallCacheInput
  readonly raw: RawRef | null
}
export type CallAccountingSource =
  | (LinkedSource &
      (
        | { readonly purpose: 'foreground'; readonly quality: ForegroundQualitySource }
        | { readonly purpose: 'summary' | 'decision'; readonly quality: null }
      ))
  | {
      readonly kind: 'unassociated'
      readonly purpose: 'foreground'
      readonly routeId: RouteId
      readonly endActivityId: ActivityId
      readonly raw: RawRef
      readonly originalPrice: null
      readonly pullObserved: null
      readonly cacheInput: null
      readonly quality: ForegroundQualitySource
    }

function observed(value: SQLOutputValue | undefined): boolean | null {
  if (value === null) return null
  if (value === 0n || value === 1n) return value === 1n
  throw new Error('Invalid persisted actual pull observation')
}
function raw(database: DatabaseSync, id: ActivityId): RawRef {
  const row = database
    .prepare(
      'SELECT raw.*,activity.kind FROM raw_events AS raw LEFT JOIN activities' +
        ' AS activity ON activity.activityId=raw.activityId WHERE raw.activityId=?',
    )
    .get(id)
  if (
    row === undefined ||
    row.kind !== 'raw-event' ||
    (row.eventType !== 'assistant/message' && row.eventType !== 'assistant/attempt') ||
    !/^[0-9a-f]{64}$/.test(text(row.eventHash))
  )
    throw new Error('Accounting end has no actual assistant raw source')
  return {
    activityId: id,
    seq: rawSeq(integer(row.seq)),
    eventType: row.eventType,
    eventHash: text(row.eventHash),
  }
}
function cache(database: DatabaseSync, id: ActivityId): CallCacheInput {
  const row = database
    .prepare(
      'SELECT referenceStatus,referenceInputHash,sharedPrefixTokens,estimationRule' +
        ' FROM call_cache_inputs WHERE callStartActivityId=?',
    )
    .get(id)
  if (row === undefined) throw new Error('Actual call lost its promised pre-pull cache evidence')
  if (
    row.referenceStatus !== 'none' &&
    row.referenceStatus !== 'observed' &&
    row.referenceStatus !== 'intent-assumed'
  )
    throw new Error('Invalid persisted cache reference status')
  if (row.estimationRule !== 'ideal-prefix-v1')
    throw new Error('Invalid persisted local cache model')
  const result: CallCacheInput = {
    referenceStatus: row.referenceStatus,
    referenceInputHash: nullableText(row.referenceInputHash),
    sharedPrefixTokens: row.sharedPrefixTokens === null ? null : integer(row.sharedPrefixTokens),
    estimationRule: row.estimationRule,
  }
  validateCallCacheInput(result)
  return result
}
function payload(database: DatabaseSync, id: SQLOutputValue | undefined): void {
  if (
    id !== null &&
    database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(text(id)) === undefined
  )
    throw new Error('Actual end lost its promised terminal payload')
}

/** Pure narrow source lookup inside the entry's transaction. It proves the exact call/end,
 * original route/rule/purpose/input basis and actual quality position. It reads no raw,
 * response or input bodies, never guesses an association and never chooses current prices. */
export function readCallAccountingSource(
  database: DatabaseSync,
  end: ActivityId,
): CallAccountingSource {
  const event = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(end)
  if (event === undefined) throw new Error('Accounting measurement has no actual end activity')
  const fore = database
    .prepare(
      'SELECT startActivityId,routeId,inputBasisActivityId,endKind,endPullObserved,' +
        'endPayloadId FROM foreground_requests WHERE endActivityId=?',
    )
    .get(end)
  const maintenance = database
    .prepare(
      'SELECT startActivityId,taskStartActivityId,routeId,endPullObserved FROM' +
        ' maintenance_calls WHERE endActivityId=?',
    )
    .get(end)
  if (fore !== undefined && maintenance !== undefined)
    throw new Error('Actual end has competing call owners')
  if (fore === undefined && maintenance === undefined)
    return readUnassociatedAccounting(database, end, event)
  const call = (fore ?? maintenance)!
  const start = activityId(integer(call.startActivityId))
  const route = routeId(integer(call.routeId))
  const parent = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(start)
  if (
    start >= end ||
    integer(event.resultOfActivityId) !== start ||
    parent?.kind !== (fore === undefined ? 'maintenance-call-start' : 'foreground-request-start')
  )
    throw new Error('Accounting end lost its exact actual start')
  if (database.prepare('SELECT 1 FROM routes WHERE routeId=?').get(route) === undefined)
    throw new Error('Actual call lost its registered route')
  const price = originalCallPrice(database, start)
  if (price.routeId !== route) throw new Error('Actual call changed its original price route')
  const common = {
    kind: 'linked' as const,
    routeId: route,
    startActivityId: start,
    endActivityId: end,
    originalPrice: price,
    pullObserved: observed(call.endPullObserved),
    cacheInput: cache(database, start),
  }
  if (fore !== undefined) return readForegroundAccounting(database, end, event, fore, common)
  return readMaintenanceAccounting(database, end, event, maintenance!, common)
}

type LinkedAccounting = Omit<LinkedSource, 'basisActivityId' | 'raw'>

/** Pure R02 proof: no start, frozen price or billing tier is invented from raw/provider data. */
function readUnassociatedAccounting(
  database: DatabaseSync,
  end: ActivityId,
  event: Record<string, SQLOutputValue>,
): CallAccountingSource {
  const source = raw(database, end)
  const settlement = database
    .prepare(
      'SELECT routeId,priceActivityId,tierOrdinal FROM foreground_settlements WHERE eventActivityId=?',
    )
    .get(end)
  if (
    event.resultOfActivityId !== null ||
    settlement === undefined ||
    settlement.priceActivityId !== null ||
    settlement.tierOrdinal !== null
  )
    throw new Error('Unassociated accounting source has no matching real unknown-priced settlement')
  const route = routeId(integer(settlement.routeId))
  if (database.prepare('SELECT 1 FROM routes WHERE routeId=?').get(route) === undefined)
    throw new Error('Unassociated accounting source lost its actual route')
  return {
    kind: 'unassociated',
    purpose: 'foreground',
    routeId: route,
    endActivityId: end,
    raw: source,
    originalPrice: null,
    pullObserved: null,
    cacheInput: null,
    quality: {
      startActivityId: null,
      positionActivityId: end,
      routeId: route,
      priceActivityId: null,
      registeredBaselineActivityId: null,
    },
  }
}

/** Pure foreground provenance in the entry transaction; original price/cache were read first. */
function readForegroundAccounting(
  database: DatabaseSync,
  end: ActivityId,
  event: Record<string, SQLOutputValue>,
  fore: Record<string, SQLOutputValue>,
  common: LinkedAccounting,
): CallAccountingSource {
  const start = common.startActivityId
  const route = common.routeId
  const price = common.originalPrice
  let source: RawRef | null = null
  if (fore.endKind === 'committed') {
    if (event.kind !== 'raw-event')
      throw new Error('Committed accounting end is not its actual raw identity')
    source = raw(database, end)
    const settlement = database
      .prepare('SELECT routeId,priceActivityId FROM foreground_settlements WHERE eventActivityId=?')
      .get(end)
    if (
      settlement === undefined ||
      integer(settlement.routeId) !== route ||
      integer(settlement.priceActivityId) !== price.activityId
    )
      throw new Error('Committed end lost its original classified settlement relation')
  } else if (
    fore.endKind !== 'abandoned' ||
    event.kind !== 'foreground-request-end' ||
    fore.endPayloadId === null
  )
    throw new Error('Abandoned accounting end has no unique actual termination source')
  payload(database, fore.endPayloadId)
  const registered = readForegroundCallBaseline(database, start)
  return {
    ...common,
    purpose: 'foreground',
    basisActivityId: activityBasis(integer(fore.inputBasisActivityId)),
    raw: source,
    quality: {
      startActivityId: start,
      positionActivityId: end,
      routeId: route,
      priceActivityId: price.activityId,
      registeredBaselineActivityId: registered.activityId,
    },
  }
}

/** Pure maintenance purpose/basis proof from the exact actual task, not a current context. */
function readMaintenanceAccounting(
  database: DatabaseSync,
  end: ActivityId,
  event: Record<string, SQLOutputValue>,
  maintenance: Record<string, SQLOutputValue>,
  common: LinkedAccounting,
): CallAccountingSource {
  if (
    event.kind !== 'maintenance-call-end' ||
    database.prepare('SELECT 1 FROM maintenance_responses WHERE endActivityId=?').get(end) ===
      undefined
  )
    throw new Error('Maintenance accounting end lost its actual response')
  const task = activityId(integer(maintenance!.taskStartActivityId))
  const kind = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(task)
  if (kind?.kind === 'summary-batch-start') {
    const source = database
      .prepare('SELECT basisActivityId FROM summary_batches WHERE startActivityId=?')
      .get(task)
    if (source === undefined) throw new Error('Summary call lost its actual fixed task input')
    return {
      ...common,
      purpose: 'summary',
      basisActivityId: activityBasis(integer(source.basisActivityId)),
      raw: null,
      quality: null,
    }
  }
  if (kind?.kind === 'decision-task-start') {
    const source = database
      .prepare(
        'SELECT context.basisActivityId,context.kind FROM decision_tasks AS task' +
          ' LEFT JOIN local_measurements AS context ON' +
          ' context.activityId=task.contextMeasurementActivityId WHERE' +
          ' task.startActivityId=?',
      )
      .get(task)
    if (source === undefined || source.kind !== 'context')
      throw new Error('Decision call lost its actual fixed context')
    return {
      ...common,
      purpose: 'decision',
      basisActivityId: activityBasis(integer(source.basisActivityId)),
      raw: null,
      quality: null,
    }
  }
  throw new Error('Maintenance accounting purpose has no unique actual task')
}
