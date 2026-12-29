import { describe, expect, it } from 'vitest'
import { readRuntimePrice, validateRuntimePrices } from '../src/runtime/runtime-prices.js'

const rule = (rate: number) => ({ fixedCost: 2, tiers: [
  { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: rate, missPrice: rate * 2, outputPrice: rate * 3 },
  { tierOrdinal: 1, lowerBoundTokens: 64_000, hitPrice: rate * 4, missPrice: rate * 5, outputPrice: rate * 6 },
] })

describe('current complete runtime price configuration', () => {
  it('fixes independent complete model/provider rules and chooses only the actual own route', () => {
    const original = { models: { m: rule(1) }, providers: { p: { m: rule(10) } } }
    const prices = validateRuntimePrices(original), specific = readRuntimePrice(prices, { provider: 'p', model: 'm' })
    expect(specific).toEqual(rule(10))
    expect(readRuntimePrice(prices, { provider: 'other', model: 'm' })).toEqual(rule(1))
    expect(readRuntimePrice(prices, { provider: 'p', model: 'missing' })).toBeUndefined()
    original.providers.p.m.tiers[1]!.missPrice = 900
    original.models.m.fixedCost = 900
    expect(specific).toEqual(rule(10))
    expect(readRuntimePrice(prices, { provider: 'other', model: 'm' })).toEqual(rule(1))
    expect(Object.isFrozen(prices)).toBe(true); expect(Object.isFrozen(specific?.tiers[1])).toBe(true)
    expect(specific).not.toHaveProperty('activityId')
  })

  it('preserves optional correction, validates positive finite values and keeps provider override complete', () => {
    const prices = validateRuntimePrices({models:{m:{...rule(1),tokenCorrection:1.35}},providers:{p:{m:rule(2)}}})
    expect(readRuntimePrice(prices,{provider:'other',model:'m'})?.tokenCorrection).toBe(1.35)
    expect(readRuntimePrice(prices,{provider:'p',model:'m'})).not.toHaveProperty('tokenCorrection')
    for(const tokenCorrection of [0,-1,-0,NaN,Infinity,'2',null,undefined])
      expect(()=>validateRuntimePrices({models:{m:{...rule(1),tokenCorrection}}})).toThrow()
  })

  it('does not treat Object.prototype names as implicit routes but permits explicitly configured own names', () => {
    const prices = validateRuntimePrices({ models: { m: rule(1) }, providers: { p: { m: rule(2) } } })
    for (const model of ['toString', 'constructor', '__proto__']) expect(readRuntimePrice(prices, { provider: 'p', model })).toBeUndefined()
    expect(readRuntimePrice(prices, { provider: 'constructor', model: 'm' })).toEqual(rule(1))
    const explicit = validateRuntimePrices(JSON.parse(JSON.stringify({ models: { ['__proto__']: rule(3) }, providers: { ['constructor']: { ['toString']: rule(4) } } })))
    expect(readRuntimePrice(explicit, { provider: 'p', model: '__proto__' })).toEqual(rule(3))
    expect(readRuntimePrice(explicit, { provider: 'constructor', model: 'toString' })).toEqual(rule(4))
    expect(readRuntimePrice(explicit, { provider: '', model: '__proto__' })).toBeUndefined()
    expect(readRuntimePrice(explicit, { provider: 'p', model: '' })).toBeUndefined()
  })

  it.each([
    {}, { models: {} }, { providers: { p: {} } },
    { m: { hit: 1, miss: 2, output: 3, fixed: 4 } },
    { models: { m: { hit: 1, miss: 2, output: 3, fixed: 4 } } },
    { models: { m: { ...rule(1), activityId: 1, routeId: 1 } } },
    { models: { m: { ...rule(1), tiers: [rule(1).tiers[1]!] } } },
    { models: { m: { ...rule(1), tiers: [{ ...rule(1).tiers[0]!, missPrice: 0 }] } } },
    { models: { m: { ...rule(1), tiers: [{ ...rule(1).tiers[0]!, outputPrice: Number.POSITIVE_INFINITY }] } } },
  ])('rejects missing/legacy/broken rules without an implicit default (%#)', value => {
    expect(() => validateRuntimePrices(value)).toThrow()
  })
})
