import { isSafeInteger } from '../../validation.js'
import { types } from 'node:util'
import type { PriceRuleInput, PriceTier } from './economic-model.js'

function object(
  value: unknown,
  required: readonly string[],
  allowed = required,
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    types.isProxy(value) ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  )
    throw new TypeError('Price data must be a plain object')
  const result: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (
      typeof key !== 'string' ||
      !allowed.includes(key) ||
      !descriptor.enumerable ||
      !('value' in descriptor)
    )
      throw new TypeError('Price data requires declared enumerable data fields')
    result[key] = descriptor.value
  }
  for (const key of required)
    if (!Object.hasOwn(result, key)) throw new TypeError('Missing price field ' + key)
  return result
}
function unsigned(value: unknown): asserts value is number {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Price token boundaries must be safe nonnegative integers')
}
function rate(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || Object.is(value, -0))
    throw new TypeError('Prices must be finite nonnegative per-token values')
}

/** Pure ingress validation shared by SQL, actual call accounting and economics. Rates are in the
 * same currency per token, fixedCost is that currency once per whole batch. No scaling or defaults. */
export function validatePriceRuleInput(rule: PriceRuleInput): void {
  const value = object(
    rule,
    ['fixedCost', 'tiers'],
    ['fixedCost', 'tiers', 'tokenCorrection', 'activityId', 'routeId'],
  )
  rate(value.fixedCost)
  if (
    Object.hasOwn(value, 'tokenCorrection') &&
    (typeof value.tokenCorrection !== 'number' ||
      !Number.isFinite(value.tokenCorrection) ||
      value.tokenCorrection <= 0)
  )
    throw new TypeError('Token correction must be finite and positive')
  if (
    !Array.isArray(value.tiers) ||
    types.isProxy(value.tiers) ||
    Object.getPrototypeOf(value.tiers) !== Array.prototype ||
    value.tiers.length === 0 ||
    Reflect.ownKeys(value.tiers).length !== value.tiers.length + 1
  )
    throw new TypeError('Price rule requires a complete dense tier array')
  let lower = -1
  for (let index = 0; index < value.tiers.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value.tiers, String(index))
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor))
      throw new TypeError('Price tiers require data entries')
    const tier = object(descriptor.value, [
      'tierOrdinal',
      'lowerBoundTokens',
      'hitPrice',
      'missPrice',
      'outputPrice',
    ])
    unsigned(tier.tierOrdinal)
    unsigned(tier.lowerBoundTokens)
    rate(tier.hitPrice)
    rate(tier.missPrice)
    rate(tier.outputPrice)
    if (
      tier.tierOrdinal !== index ||
      (index === 0 && tier.lowerBoundTokens !== 0) ||
      tier.lowerBoundTokens <= lower
    )
      throw new TypeError(
        'Price tiers must have consecutive ordinals and increasing lower bounds from zero',
      )
    if (tier.missPrice < tier.hitPrice) throw new TypeError('Miss price is below hit price')
    lower = tier.lowerBoundTokens
  }
}

/** Pure whole-request tier choice. A threshold changes the rate of the entire request; it is not
 * progressive billing. Return detached data so a calculation cannot retain a mutable rule child. */
export function selectPriceTier(rule: PriceRuleInput, inputTokens: number): PriceTier {
  validatePriceRuleInput(rule)
  unsigned(inputTokens)
  const tier = rule.tiers.findLast((value) => value.lowerBoundTokens <= inputTokens)!
  return Object.freeze({
    tierOrdinal: tier.tierOrdinal,
    lowerBoundTokens: tier.lowerBoundTokens,
    hitPrice: tier.hitPrice,
    missPrice: tier.missPrice,
    outputPrice: tier.outputPrice,
  })
}
