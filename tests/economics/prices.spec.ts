import { describe, expect, it } from 'vitest'
import { activityId, routeId } from '../../src/storage/primitives.js'
import { priceTierQuantities, validatePriceRule } from '../../src/economics/prices.js'
import { price } from './fixtures.js'

describe('original-rule provider bill', () => {
  it('keeps per-token units, misses writes and counts output including reasoning once', () => {
    // Provider output=15 is already ten visible + five reasoning. No second reasoning component exists.
    const quantities = { uncachedInput: 10, cacheRead: 20, cacheWrite: 30, output: 15 }
    expect(priceTierQuantities(price().tiers[0]!, quantities)).toBe((10 + 30) * 1 + 20 * 0.25 + 15 * 2)
    expect(priceTierQuantities(price({ fixedCost: 999 }).tiers[0]!, quantities)).toBe(75)
  })

  it('prices an integer group in its adopted tier rather than selecting a tier from its summed tokens', () => {
    const rule = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
      { tierOrdinal: 1, lowerBoundTokens: 100, hitPrice: 0.125, missPrice: 0.5, outputPrice: 4 },
    ] })
    // Three small calls in tier 0 can aggregate past the whole-request threshold.
    expect(priceTierQuantities(rule.tiers[0]!, { uncachedInput: 150, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(150)
    expect(priceTierQuantities(rule.tiers[1]!, { uncachedInput: 150, cacheRead: 0, cacheWrite: 0, output: 0 })).toBe(75)
  })

  it('preserves complete known zero and accepts nonmonotone prices across tiers', () => {
    const rule = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 10, missPrice: 10, outputPrice: 20 },
      { tierOrdinal: 1, lowerBoundTokens: 100, hitPrice: 1, missPrice: 2, outputPrice: 0 },
    ] })
    expect(() => validatePriceRule(rule)).not.toThrow()
    expect(priceTierQuantities(rule.tiers[1]!, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 3 })).toBe(0)
  })

  it('rejects broken identities, source tiers, negative quantities and unsafe arithmetic', () => {
    expect(() => validatePriceRule(price({ activityId: 0 as ReturnType<typeof activityId> }))).toThrow()
    expect(() => validatePriceRule(price({ routeId: 0 as ReturnType<typeof routeId> }))).toThrow()
    expect(() => validatePriceRule(price({ tiers: [] }))).toThrow()
    expect(() => priceTierQuantities(price().tiers[0]!, { uncachedInput: -1, cacheRead: 0, cacheWrite: 0, output: 0 })).toThrow()
    expect(() => priceTierQuantities(price().tiers[0]!, { uncachedInput: Number.MAX_SAFE_INTEGER, cacheRead: 0, cacheWrite: 1, output: 0 })).toThrow()
    const huge = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: Number.MAX_VALUE, outputPrice: 2 }] })
    expect(() => priceTierQuantities(huge.tiers[0]!, { uncachedInput: 2, cacheRead: 0, cacheWrite: 0, output: 0 })).toThrow()
  })
})
