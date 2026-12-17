import { activityId, routeId } from '../storage/primitives.js'
import type {
  PriceRule,
  PriceTier,
  ProviderQuantities,
} from '../storage/accounting/economic-model.js'
import { validatePriceRuleInput } from '../storage/accounting/price-rule.js'
import { exactInteger, finiteAmount, integer } from './amount.js'

/** Pure original-rule validation. Prices are the existing same-currency, per-token values. */
export function validatePriceRule(rule: PriceRule): void {
  activityId(rule.activityId)
  routeId(rule.routeId)
  validatePriceRuleInput(rule)
}

/** Pure four-component validation; output already includes reasoning in provider evidence. */
export function validateProviderQuantities(value: ProviderQuantities): void {
  integer(value.uncachedInput, 'uncached input')
  integer(value.cacheRead, 'cache read')
  integer(value.cacheWrite, 'cache write')
  integer(value.output, 'output tokens')
}

/**
 * Pure constant-size bill arithmetic after the caller validates each complete rule once. This
 * does not select a tier or revisit its siblings; original group metadata belongs to that caller.
 */
export function priceTierQuantities(tier: PriceTier, quantities: ProviderQuantities): number {
  validateProviderQuantities(quantities)
  integer(tier.tierOrdinal, 'original tier ordinal')
  integer(tier.lowerBoundTokens, 'original tier threshold')
  if (
    finiteAmount(tier.hitPrice, 'hit price') < 0 ||
    finiteAmount(tier.missPrice, 'miss price') < tier.hitPrice ||
    finiteAmount(tier.outputPrice, 'output price') < 0
  )
    throw new Error('Invalid original tier rates')
  const missTokens = exactInteger(
    BigInt(quantities.uncachedInput) + BigInt(quantities.cacheWrite),
    'miss token group',
  )
  return finiteAmount(
    finiteAmount(missTokens * tier.missPrice, 'miss cost') +
      finiteAmount(quantities.cacheRead * tier.hitPrice, 'hit cost') +
      finiteAmount(quantities.output * tier.outputPrice, 'output cost'),
    'group bill',
  )
}
