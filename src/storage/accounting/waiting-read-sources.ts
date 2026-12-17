import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { readOriginalCallPriceSource } from './prices.js'
import { readBlockSample, readRawReferenceRow } from '../reads/reads.js'
import { integer, signedInteger, text } from '../core/sql-domain.js'
import { activityId, rawSeq, routeId } from '../primitives.js'
import type { ActivityBasis, ActivityId } from '../primitives.js'
import type { PriceRule, SettlementEvidence, WaitingGroupTail } from './economic-model.js'
import type { RawRef } from '../core/source-types.js'

type Row = Record<string, SQLOutputValue>
export const SETTLEMENT_FIELDS =
  'settled.*,raw.activityId AS rawId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS actualKind,' +
  'actual.resultOfActivityId'
export const SETTLEMENT_JOINS =
  ' FROM foreground_settlements AS settled LEFT JOIN raw_events AS raw ON raw.activityId=settled.eventActivityId ' +
  'LEFT JOIN activities AS actual ON actual.activityId=raw.activityId'
export function settlementEvidence(
  source: SettlementEvidence & { readonly raw: RawRef; readonly start: ActivityId | null },
): SettlementEvidence {
  const { raw: _, start: __, ...value } = source
  return value
}

/** Pure addressed provenance checks inside the outer view. No IO ownership or completion
 * is inferred from these objects; accepted source facts remain the only authority. */
export function readSettlementSource(
  database: DatabaseSync,
  row: Row,
): SettlementEvidence & { readonly raw: RawRef; readonly start: ActivityId | null } {
  const id = activityId(integer(row.eventActivityId))
  const route = routeId(integer(row.routeId))
  if (
    row.rawId !== BigInt(id) ||
    row.actualKind !== 'raw-event' ||
    !['assistant/message', 'assistant/attempt'].includes(text(row.eventType)) ||
    !/^[0-9a-f]{64}$/.test(text(row.eventHash))
  )
    throw new Error('Economic settlement lost its actual assistant raw source')
  const price = row.priceActivityId === null ? null : activityId(integer(row.priceActivityId))
  const tier = row.tierOrdinal === null ? null : integer(row.tierOrdinal)
  const start = row.resultOfActivityId === null ? null : activityId(integer(row.resultOfActivityId))
  const ordinal = (value: SQLOutputValue | undefined) => (value === null ? null : integer(value))
  const r = ordinal(row.routeEvidenceOrdinal)
  const p = ordinal(row.priceEvidenceOrdinal)
  const g = ordinal(row.groupEvidenceOrdinal)
  if (
    (row.hasBillingEvidence !== 0n && row.hasBillingEvidence !== 1n) ||
    (row.hasBillingEvidence === 1n) !== (r !== null) ||
    (price !== null && r !== null) !== (p !== null) ||
    (tier !== null && r !== null) !== (g !== null) ||
    (tier !== null && price === null) ||
    (r !== null && r < 1) ||
    (p !== null && (p < 1 || p > r!)) ||
    (g !== null && (g < 1 || g > p!))
  )
    throw new Error('Economic settlement has contradictory evidence ordinals')
  if (price === null) {
    if (
      start !== null ||
      tier !== null ||
      database.prepare('SELECT 1 FROM routes WHERE routeId=?').get(route) === undefined
    )
      throw new Error('Unknown-price settlement is not an actual unassociated source')
  } else {
    if (start === null || start >= id)
      throw new Error('Priced economic settlement lost its real start')
    const call = database
      .prepare(
        'SELECT call.routeId,actual.kind FROM foreground_requests AS call ' +
          'LEFT JOIN activities AS actual ON actual.activityId=call.startActivityId WHERE call.startActivityId=?' +
          ' AND call.endActivityId=?',
      )
      .get(start, id)
    const original = readOriginalCallPriceSource(database, start)
    if (
      call?.kind !== 'foreground-request-start' ||
      integer(call.routeId) !== route ||
      original.activityId !== price ||
      original.routeId !== route
    )
      throw new Error('Economic settlement changed its original call/route/price')
  }
  return {
    eventActivityId: id,
    routeId: route,
    priceActivityId: price,
    tierOrdinal: tier,
    routeEvidenceOrdinal: r,
    priceEvidenceOrdinal: p,
    groupEvidenceOrdinal: g,
    raw: {
      activityId: id,
      seq: rawSeq(integer(row.seq)),
      eventType: text(row.eventType),
      eventHash: text(row.eventHash),
    },
    start,
  }
}

/** Pure original-price/tier tail shared by current overview and selected D source reads.
 * Every adopted group has a real seeded row; absence is promised-source damage, not zero. */
export function readWaitingGroupTail(
  database: DatabaseSync,
  price: PriceRule,
  tier: number,
  basis: ActivityBasis,
): WaitingGroupTail {
  if (!database.isTransaction)
    throw new Error('Waiting group source requires its consistent transaction')
  const tail = database
    .prepare(
      'SELECT history.*,actual.kind,actual.resultOfActivityId FROM foreground_waiting_history AS history ' +
        'LEFT JOIN activities AS actual ON actual.activityId=history.activityId WHERE history.priceActivityId=?' +
        ' AND history.tierOrdinal=? AND history.activityId<=? ORDER BY history.activityId DESC LIMIT 1',
    )
    .get(price.activityId, tier, basis)
  if (
    tail === undefined ||
    !['price-adoption', 'raw-event', 'block-measurement', 'summary-batch-end', 'decision'].includes(
      String(tail.kind),
    ) ||
    integer(tail.activityId) < price.activityId ||
    integer(tail.routeId) !== price.routeId ||
    (tail.kind === 'price-adoption' && integer(tail.activityId) !== price.activityId)
  )
    throw new Error('Original waiting group lost its promised source tail')
  const id = activityId(integer(tail.activityId))
  // Only this chosen source's required parent is checked; no old membership/body replay.
  if (tail.kind === 'raw-event') {
    const raw = database
      .prepare(
        'SELECT raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS activityKind FROM raw_events AS raw ' +
          'LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE raw.activityId=?',
      )
      .get(id)
    if (raw === undefined) throw new Error('Waiting tail lost its actual raw source')
    readRawReferenceRow(raw)
  } else if (tail.kind === 'block-measurement') {
    const sample = database
      .prepare(
        'SELECT sample.*,context.basisActivityId FROM block_measurements AS sample ' +
          'LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId' +
          ' WHERE sample.activityId=?',
      )
      .get(id)
    if (sample === undefined) throw new Error('Waiting tail lost its actual sample source')
    readBlockSample(database, sample)
  } else if (tail.kind === 'summary-batch-end' || tail.kind === 'decision') {
    const source =
      tail.kind === 'summary-batch-end'
        ? database
            .prepare('SELECT startActivityId FROM summary_batches WHERE endActivityId=?')
            .get(id)
        : database
            .prepare(
              'SELECT task.startActivityId FROM decisions AS decision' +
                ' JOIN decision_tasks AS task ON task.endActivityId=decision.activityId WHERE decision.activityId=?',
            )
            .get(id)
    if (source === undefined || source.startActivityId !== tail.resultOfActivityId)
      throw new Error('Waiting tail lost its actual task completion source')
  }
  return {
    activityId: activityId(integer(tail.activityId)),
    routeId: price.routeId,
    priceActivityId: price.activityId,
    tierOrdinal: tier,
    compressibleTokens: signedInteger(tail.compressibleTokens),
    unpreparedWaitingTokens: integer(tail.unpreparedWaitingTokens),
    compressibleTokenCalls: signedInteger(tail.compressibleTokenCalls),
    unpreparedTokenCalls: integer(tail.unpreparedTokenCalls),
  }
}
