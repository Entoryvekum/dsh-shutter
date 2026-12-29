import { correctedTokens } from '../../economics/token-correction.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { selectPriceTier } from './price-rule.js'
import { integer, nullableText, text } from '../core/sql-domain.js'
import type { ActivityId } from '../primitives.js'
import type { PriceRule } from './economic-model.js'

/** Pure actual receipt-cycle predecessor. Initial enrollment is a real reset source, never 0. */
function reset(database: DatabaseSync, bound: ActivityId): number {
  const receipt = database
    .prepare(
      'SELECT activityId FROM replacement_receipts WHERE activityId<? ORDER BY activityId DESC LIMIT 1',
    )
    .get(bound)
  if (receipt !== undefined) return integer(receipt.activityId)
  const enrollment = database
    .prepare('SELECT activityId FROM enrollments WHERE activityId<? LIMIT 1')
    .get(bound)
  if (enrollment === undefined)
    throw new Error('Actual foreground settlement has no enrollment cycle')
  return integer(enrollment.activityId)
}

/** A boundary is accepted only by its new actual raw settlement transaction. The first-real-
 * crossing PK proves uniqueness; evidence/price/reset are never selected again by late billing.
 * Hot recoverability is separate from the proven crossing: R01 retains unknown/G NULL rows. */
export function acceptTierBoundaries(
  database: DatabaseSync,
  start: ActivityId,
  end: ActivityId,
  rule: PriceRule,
  input: number | null,
  billing: boolean,
): void {
  if (!database.isTransaction)
    throw new Error('Tier boundaries require their actual settlement transaction')
  if (!billing || input === null || rule.tiers.length === 1) return
  const cycle = reset(database, start)
  const atEnd = database
    .prepare(
      'SELECT activityId FROM price_adoptions WHERE routeId=? AND activityId<?' +
        ' ORDER BY activityId DESC LIMIT 1',
    )
    .get(rule.routeId, end)
  if (atEnd === undefined)
    throw new Error('Actual foreground settlement lost its original price history')
  // A background actual adoption or receipt can interrupt this segment. H/billing still use
  // the original start price; neither a new hot comparison nor a new J boundary is fabricated.
  if (integer(atEnd.activityId) !== rule.activityId || reset(database, end) !== cycle) return
  const support = readBoundarySupport(database, start, rule, cycle, input)
  if (support === null) return
  const { prior, cache, hot, reference, priorTier } = support
  // Missing prior classifications can conceal an earlier first crossing. Keep those E facts;
  // do not turn an absent boundary into a fresh first crossing by assuming the cycle began low.
  const unclassified = database
    .prepare(
      'SELECT eventActivityId FROM foreground_settlements WHERE hasBillingEvidence=1' +
        '\n    AND (priceActivityId IS NULL OR tierOrdinal IS NULL) AND' +
        ' eventActivityId>? AND eventActivityId<? AND routeId=? LIMIT 1',
    )
    .get(Math.max(cycle, rule.activityId), end, rule.routeId)
  if (unclassified !== undefined) return
  for (const tier of rule.tiers.slice(1)) {
    if (
      correctedTokens(input, rule.tokenCorrection) < tier.lowerBoundTokens ||
      (reference === null
        ? priorTier === null || priorTier >= tier.tierOrdinal
        : correctedTokens(reference, rule.tokenCorrection) >= tier.lowerBoundTokens)
    )
      continue
    installFirstBoundary(database, rule, cycle, tier.tierOrdinal, end, input, hot, cache)
  }
}

/** Pure original predecessor/frozen hot support. Unknown evidence keeps its NULL values. */
function readBoundarySupport(
  database: DatabaseSync,
  start: ActivityId,
  rule: PriceRule,
  cycle: number,
  input: number,
) {
  const prior = database
    .prepare(
      'SELECT settlement.eventActivityId,settlement.priceActivityId,' +
        'settlement.tierOrdinal,raw.activityId AS rawId,raw.eventType,activity.kind' +
        ' FROM foreground_settlements AS settlement\n    LEFT JOIN raw_events AS raw ON' +
        ' raw.activityId=settlement.eventActivityId LEFT JOIN activities AS activity ON' +
        ' activity.activityId=raw.activityId\n    WHERE settlement.routeId=? AND' +
        ' settlement.hasBillingEvidence=1 AND settlement.eventActivityId<? ORDER BY' +
        ' settlement.eventActivityId DESC LIMIT 1',
    )
    .get(rule.routeId, start)
  if (
    prior !== undefined &&
    (prior.rawId === null ||
      prior.kind !== 'raw-event' ||
      (prior.eventType !== 'assistant/message' && prior.eventType !== 'assistant/attempt'))
  )
    throw new Error('Normal-hot predecessor lost its actual assistant raw source')
  const cache = database
    .prepare(
      'SELECT hotStatus,hotReferenceInputHash,hotReferenceInputTokens,' +
        'normalMissTokens FROM call_cache_inputs WHERE callStartActivityId=?',
    )
    .get(start)
  if (cache === undefined) throw new Error('Actual foreground start lost its frozen hot comparison')
  const hot = text(cache.hotStatus)
  if (hot !== 'known' && hot !== 'unsupported-prefix' && hot !== 'unknown' && hot !== 'no-prior')
    throw new Error('Invalid persisted normal-hot comparison')
  const hasPrior =
    prior !== undefined &&
    integer(prior.eventActivityId) > cycle &&
    prior.priceActivityId !== null &&
    integer(prior.priceActivityId) === rule.activityId
  if (!hasPrior) {
    // A real unassociated/missing-price predecessor is unknown, rather than proof no prior
    // existed. It cannot prove an upcross or be skipped to borrow an older known input.
    if (
      prior !== undefined &&
      integer(prior.eventActivityId) > Math.max(cycle, rule.activityId) &&
      prior.priceActivityId === null
    ) {
      if (hot !== 'unknown')
        throw new Error('Unclassified hot predecessor was treated as an absent/known reference')
    } else if (hot !== 'no-prior')
      throw new Error('Normal-hot comparison has no matching price/cycle predecessor')
    return null
  }
  if (hot === 'no-prior') throw new Error('Actual same-segment hot predecessor was discarded')
  const priorTier = prior.tierOrdinal === null ? null : integer(prior.tierOrdinal)
  const reference =
    cache.hotReferenceInputTokens === null ? null : integer(cache.hotReferenceInputTokens)
  if (
    reference !== null &&
    priorTier !== null &&
    selectPriceTier(rule, correctedTokens(reference, rule.tokenCorrection)).tierOrdinal !==
      priorTier
  )
    throw new Error('Frozen hot input contradicts its actual predecessor classification')
  if (
    hot === 'known' &&
    (reference === null ||
      integer(cache.normalMissTokens) !== input - reference ||
      reference > input ||
      cache.hotReferenceInputHash === null)
  )
    throw new Error('Frozen hot append comparison contradicts this actual complete input')
  if (hot !== 'known' && cache.normalMissTokens !== null)
    throw new Error('Unsupported/unknown hot comparison has invented normal misses')
  return { prior, cache, hot, reference, priorTier }
}

/** First-real-crossing key is the idempotence source, inside the actual settlement TX. */
function installFirstBoundary(
  database: DatabaseSync,
  rule: PriceRule,
  cycle: number,
  tierOrdinal: number,
  end: ActivityId,
  input: number,
  hot: string,
  cache: Record<string, SQLOutputValue>,
): void {
  if (
    database
      .prepare(
        'SELECT 1 FROM foreground_tier_boundaries WHERE routeId=? AND priceActivityId=?' +
          ' AND resetActivityId=? AND tierOrdinal=?',
      )
      .get(rule.routeId, rule.activityId, cycle, tierOrdinal) !== undefined
  )
    return
  database
    .prepare('INSERT INTO foreground_tier_boundaries VALUES (?,?,?,?,?,?,?,?,?)')
    .run(
      rule.routeId,
      rule.activityId,
      cycle,
      tierOrdinal,
      end,
      input,
      hot === 'known' ? integer(cache.normalMissTokens) : null,
      nullableText(cache.hotReferenceInputHash),
      hot === 'known' ? 'hot-append' : hot,
    )
}
