import type { DatabaseSync } from 'node:sqlite'
import { activityId, routeId } from '../primitives.js'
import type { ActivityId, RouteId } from '../primitives.js'
import type { PriceRule, PriceRuleInput, PriceTier } from './economic-model.js'
import type { RouteIdentity } from './economic-model.js'
import { amount, integer, signedInteger } from '../core/sql-domain.js'
import { validatePriceRuleInput } from './price-rule.js'

/** Pure bounded original-rule read: one adoption and its explicit tiers; no current-config fallback. */
export function readPriceRule(database: DatabaseSync, id: ActivityId): PriceRule {
  const row = database
    .prepare(
      `SELECT price.routeId,price.fixedCost,price.tokenCorrection,activity.kind,route.routeId AS actualRouteId FROM price_adoptions AS price
    LEFT JOIN activities AS activity ON activity.activityId=price.activityId ` +
        'LEFT JOIN routes AS route ON route.routeId=price.routeId WHERE price.activityId=?',
    )
    .get(id)
  if (row === undefined) throw new Error('Missing adopted original price rule')
  if (row.kind !== 'price-adoption' || row.actualRouteId === null)
    throw new Error('Adopted original price lost its actual activity/route source')
  const tiers = database
    .prepare(
      'SELECT tierOrdinal,lowerBoundTokens,hitPrice,missPrice,outputPrice FROM price_tiers WHERE priceActivityId=?' +
        ' ORDER BY tierOrdinal',
    )
    .all(id)
    .map((tier): PriceTier => ({
      tierOrdinal: integer(tier.tierOrdinal),
      lowerBoundTokens: integer(tier.lowerBoundTokens),
      hitPrice: amount(tier.hitPrice),
      missPrice: amount(tier.missPrice),
      outputPrice: amount(tier.outputPrice),
    }))
  const result: PriceRule = {
    activityId: id,
    routeId: routeId(integer(row.routeId)),
    fixedCost: amount(row.fixedCost),
    ...(row.tokenCorrection === null ? {} : { tokenCorrection: amount(row.tokenCorrection) }),
    tiers,
  }
  validatePriceRuleInput(result)
  return result
}

/** The original adoption and all of its tiers are already installed in this transaction.
 * That new source invokes this once: every new group inherits current signed Q/U while
 * its own P/V start at zero. Existing adoption replay returns before this projection. */
export function projectPriceWaitingGroups(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Price waiting projection requires its original adoption transaction')
  const rule = readPriceRule(database, id)
  const statistics = database
    .prepare('SELECT compressibleTokens,unpreparedWaitingTokens FROM session_statistics LIMIT 1')
    .get()
  if (statistics === undefined) throw new Error('Price source has no initial waiting aggregates')
  const known = signedInteger(statistics.compressibleTokens)
  const unprepared = integer(statistics.unpreparedWaitingTokens)
  // Later entry/exit or the first settlement must never seed Q/U from an absent-tail zero.
  for (const tier of rule.tiers)
    database
      .prepare('INSERT INTO foreground_waiting_history VALUES (?,?,?,?,?,?,0,0)')
      .run(id, rule.routeId, id, tier.tierOrdinal, known, unprepared)
}

/** Real configuration adoption, inside its source transaction. Equal last rules reuse their fact;
 * A→B→A appends three distinct adoptions. This cannot be called as an isolated configuration writer. */
export function adoptRoutePrice(
  database: DatabaseSync,
  route: RouteIdentity,
  rule: PriceRuleInput,
): { readonly routeId: RouteId; readonly priceActivityId: ActivityId } {
  if (!database.isTransaction) throw new Error('Price adoption requires its source transaction')
  validatePriceRuleInput(rule)
  if (
    typeof route.provider !== 'string' ||
    route.provider.length === 0 ||
    typeof route.model !== 'string' ||
    route.model.length === 0
  )
    throw new TypeError('Invalid actual route')
  const existing = database
    .prepare('SELECT routeId FROM routes WHERE provider=? AND model=?')
    .get(route.provider, route.model)
  const routeIdentity = routeId(
    existing === undefined
      ? integer(
          BigInt(
            database
              .prepare('INSERT INTO routes(provider,model) VALUES (?,?)')
              .run(route.provider, route.model).lastInsertRowid,
          ),
        )
      : integer(existing.routeId),
  )
  const last = database
    .prepare(
      'SELECT activityId FROM price_adoptions WHERE routeId=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(routeIdentity)
  if (last !== undefined) {
    const previous = readPriceRule(database, activityId(integer(last.activityId)))
    if (
      previous.fixedCost === rule.fixedCost &&
      (previous.tokenCorrection ?? 1) === (rule.tokenCorrection ?? 1) &&
      previous.tiers.length === rule.tiers.length &&
      previous.tiers.every((tier, index) => {
        const next = rule.tiers[index]!
        return (
          tier.tierOrdinal === next.tierOrdinal &&
          tier.lowerBoundTokens === next.lowerBoundTokens &&
          tier.hitPrice === next.hitPrice &&
          tier.missPrice === next.missPrice &&
          tier.outputPrice === next.outputPrice
        )
      })
    )
      return { routeId: routeIdentity, priceActivityId: previous.activityId }
  }
  const id = activityId(
    integer(
      BigInt(
        database.prepare("INSERT INTO activities(kind) VALUES ('price-adoption')").run()
          .lastInsertRowid,
      ),
    ),
  )
  database
    .prepare('INSERT INTO price_adoptions VALUES (?,?,?,?)')
    .run(id, routeIdentity, rule.fixedCost, rule.tokenCorrection ?? null)
  for (const tier of rule.tiers)
    database
      .prepare('INSERT INTO price_tiers VALUES (?,?,?,?,?,?)')
      .run(
        id,
        tier.tierOrdinal,
        tier.lowerBoundTokens,
        tier.hitPrice,
        tier.missPrice,
        tier.outputPrice,
      )
  projectPriceWaitingGroups(database, id)
  return { routeId: routeIdentity, priceActivityId: id }
}

/** Pure historical source lookup. Each actual start independently fixes its preceding adoption;
 * this narrow identity is useful when one read validates the same immutable full rule once. */
export function readOriginalCallPriceSource(
  database: DatabaseSync,
  startActivityId: ActivityId,
): Pick<PriceRule, 'activityId' | 'routeId'> {
  const source = database
    .prepare(
      'SELECT routeId FROM foreground_requests WHERE startActivityId=? UNION ALL SELECT routeId FROM maintenance_calls' +
        ' WHERE startActivityId=?',
    )
    .all(startActivityId, startActivityId)
  if (source.length !== 1) throw new Error('Missing or ambiguous actual call start')
  const row = database
    .prepare(
      `SELECT price.activityId,price.routeId,actual.kind,route.routeId AS actualRouteId FROM price_adoptions AS price
    LEFT JOIN activities AS actual ON actual.activityId=price.activityId ` +
        `LEFT JOIN routes AS route ON route.routeId=price.routeId
    WHERE price.routeId=? AND price.activityId<? ORDER BY price.activityId DESC LIMIT 1`,
    )
    .get(integer(source[0]!.routeId), startActivityId)
  if (row === undefined) throw new Error('Actual call start has no original price adoption')
  if (row.kind !== 'price-adoption' || row.actualRouteId === null)
    throw new Error('Adopted original price lost its actual activity/route source')
  return { activityId: activityId(integer(row.activityId)), routeId: routeId(integer(row.routeId)) }
}

/** Pure full-rule read. Original selection is shared with narrow graph readers; a late
 * measurement/current configuration cannot change it and missing history is never unknown. */
export function originalCallPrice(database: DatabaseSync, startActivityId: ActivityId): PriceRule {
  return readPriceRule(database, readOriginalCallPriceSource(database, startActivityId).activityId)
}
