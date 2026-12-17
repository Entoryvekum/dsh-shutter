import type { DatabaseSync } from 'node:sqlite'
import { readOriginalCallPriceSource } from './prices.js'
import { integer, safeInteger } from '../core/sql-domain.js'
import { activityId } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type { SettlementSource } from '../reconstruction/reconstruction-types.js'

/** Pure indexed predecessor of this original source; target ordinals never copy the parent's
 * counters or accepted J vector. Every billing source contributes once in its real order. */
function next(
  database: DatabaseSync,
  id: ActivityId,
  scope: 'route' | 'price' | 'group',
  source: SettlementSource,
): number {
  const key = scope === 'route' ? 'routeId' : 'priceActivityId'
  const column =
    scope === 'route'
      ? 'routeEvidenceOrdinal'
      : scope === 'price'
        ? 'priceEvidenceOrdinal'
        : 'groupEvidenceOrdinal'
  const group = scope === 'group' ? ' AND tierOrdinal=?' : ''
  const values =
    scope === 'group'
      ? [source.priceActivityId!, source.tierOrdinal!, id]
      : [scope === 'route' ? source.routeId : source.priceActivityId!, id]
  const prior = database
    .prepare(
      `SELECT ${column} AS ordinal FROM foreground_settlements WHERE ${key}=?${group} AND hasBillingEvidence=1` +
        ' AND eventActivityId<? ORDER BY eventActivityId DESC LIMIT 1',
    )
    .get(...values)
  return prior === undefined ? 1 : safeInteger(BigInt(integer(prior.ordinal)) + 1n)
}

/** Raw/actual end and its original classification are already proved by their source owner.
 * This source transaction installs that same raw ID once with newly derived ordinals. It
 * allocates no activity, reclassifies no tier and never borrows provider/current prices. */
export function installForegroundSettlement(
  database: DatabaseSync,
  id: ActivityId,
  source: SettlementSource,
): void {
  if (!database.isTransaction)
    throw new Error('Settlement projection requires its actual source transaction')
  const raw = database
    .prepare(
      'SELECT raw.eventType,actual.kind,actual.resultOfActivityId,call.startActivityId,call.routeId,call.endKind,' +
        `start.kind AS startKind
    FROM raw_events AS raw LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    LEFT JOIN foreground_requests AS call ON call.endActivityId=raw.activityId ` +
        'LEFT JOIN activities AS start ON start.activityId=call.startActivityId WHERE raw.activityId=?',
    )
    .get(id)
  if (
    raw === undefined ||
    raw.kind !== 'raw-event' ||
    (raw.eventType !== 'assistant/message' && raw.eventType !== 'assistant/attempt') ||
    typeof source.hasBillingEvidence !== 'boolean' ||
    database.prepare('SELECT 1 FROM routes WHERE routeId=?').get(source.routeId) === undefined
  )
    throw new Error('Settlement lost its actual assistant raw/route source')
  if (raw.resultOfActivityId === null) {
    if (
      raw.startActivityId !== null ||
      source.priceActivityId !== null ||
      source.tierOrdinal !== null
    )
      throw new Error('Unassociated settlement cannot acquire a call, price or tier')
  } else {
    const start = activityId(integer(raw.resultOfActivityId))
    const original = readOriginalCallPriceSource(database, start)
    if (
      raw.startKind !== 'foreground-request-start' ||
      raw.startActivityId !== raw.resultOfActivityId ||
      raw.endKind !== 'committed' ||
      start >= id ||
      integer(raw.routeId) !== source.routeId ||
      original.routeId !== source.routeId ||
      original.activityId !== source.priceActivityId
    )
      throw new Error('Settlement changed its actual call/original price classification')
    if (
      source.tierOrdinal !== null &&
      database
        .prepare('SELECT 1 FROM price_tiers WHERE priceActivityId=? AND tierOrdinal=?')
        .get(source.priceActivityId, source.tierOrdinal) === undefined
    )
      throw new Error('Settlement lost its original classified tier')
  }
  database
    .prepare('INSERT INTO foreground_settlements VALUES (?,?,?,?,?,?,?,?)')
    .run(
      id,
      source.routeId,
      Number(source.hasBillingEvidence),
      source.priceActivityId,
      source.tierOrdinal,
      source.hasBillingEvidence ? next(database, id, 'route', source) : null,
      source.hasBillingEvidence && source.priceActivityId !== null
        ? next(database, id, 'price', source)
        : null,
      source.hasBillingEvidence && source.tierOrdinal !== null
        ? next(database, id, 'group', source)
        : null,
    )
}
