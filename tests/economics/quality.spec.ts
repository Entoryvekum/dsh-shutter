import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, routeId } from '../../src/storage/primitives.js'
import type { QualityUsageGroup } from '../../src/storage/accounting/economic-model.js'
import { knownAmount, unknownAmount } from '../../src/economics/amount.js'
import { readQualityContribution } from '../../src/economics/quality.js'
import type { QualityContributionInput, QualityMeasurement } from '../../src/economics/quality.js'
import { price } from './fixtures.js'

function baseline(overrides: Partial<QualityMeasurement> = {}): QualityMeasurement {
  return { activityId: activityId(30), dependsOnActivityId: activityId(20), basisActivityId: activityBasis(20),
    inputTokens: 384_000, baselineMeasurementActivityId: activityId(30), ...overrides }
}
function current(overrides: Partial<QualityMeasurement> = {}): QualityMeasurement {
  return { activityId: activityId(110), dependsOnActivityId: activityId(90), basisActivityId: activityBasis(90),
    inputTokens: 640_000, baselineMeasurementActivityId: activityId(30), ...overrides }
}
function usage(overrides: Partial<QualityUsageGroup> = {}): QualityUsageGroup {
  // (100+100)*miss + 200*hit + 90*output = 430; output already includes reasoning.
  return { routeId: routeId(1), priceActivityId: activityId(2), tierOrdinal: 0,
    uncachedInput: 100, cacheRead: 200, cacheWrite: 100, output: 90, unresolvedCalls: 0, ...overrides }
}
function quality(overrides: Partial<QualityContributionInput> = {}): QualityContributionInput {
  return { basisActivityId: activityBasis(100), targetCount: 2, current: current(), baseline: baseline(),
    firstExhaustion: null, prices: [price()], groups: [usage()], ...overrides }
}

describe('whole-context quality contribution', () => {
  it('applies one growth correction to original provider A plus K, independently of target count', () => {
    const result = readQualityContribution(quality(), knownAmount(100))
    // u=(640K-256K)/640K=.6. q=(1-u²)²=.4096; growth*g=1.5.
    expect(result.relativeSuccess).toBeCloseTo(0.4096)
    expect(result.foregroundCost).toEqual({ status: 'known', amount: 430, knownSubtotal: 430 })
    expect(result.contribution.status).toBe('approximate')
    expect(result.modelRule).toBe('token-quality-v1')
    expect(result.contribution.amount).toBeCloseTo((430 + 100) * 1.5)
    expect(readQualityContribution(quality({ targetCount: 1 }), knownAmount(100)).contribution).toEqual(result.contribution)
  })

  it('prices each provider group in its original route, price and tier without a per-million conversion', () => {
    const second = price({ activityId: activityId(40), routeId: routeId(2), tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 5, missPrice: 6, outputPrice: 7 },
      { tierOrdinal: 1, lowerBoundTokens: 500_000, hitPrice: 1, missPrice: 2, outputPrice: 3 },
    ] })
    const more = usage({ routeId: routeId(2), priceActivityId: second.activityId, tierOrdinal: 1, uncachedInput: 10, cacheRead: 20, cacheWrite: 30, output: 40 })
    const result = readQualityContribution(quality({ prices: [price(), second], groups: [usage(), more] }), knownAmount(0))
    const bill = 430 + (10 + 30) * 2 + 20 * 1 + 40 * 3
    expect(result.foregroundCost?.amount).toBe(bill)
    expect(result.contribution.amount).toBeCloseTo(bill * 1.5)
  })

  it('uses individually rounded corrected current and baseline lengths for the curve and growth', () => {
    const input = quality({ current: current({ inputTokens: 320000, tokenCorrection: 2 }),
      baseline: baseline({ inputTokens: 768000, tokenCorrection: 0.5 }) })
    const result = readQualityContribution(input, knownAmount(100))
    expect(result.contextTokens).toBe(640000)
    expect(result.relativeSuccess).toBeCloseTo(0.4096)
    expect(result.contribution.amount).toBeCloseTo(795)
    expect(input.current!.inputTokens).toBe(320000)
    expect(input.baseline!.inputTokens).toBe(768000)
    const flat = quality({ current: current({ inputTokens: 400000, tokenCorrection: 1.6 }),
      baseline: baseline({ inputTokens: 640000 }), groups: null })
    expect(readQualityContribution(flat, unknownAmount(0)).contribution.amount).toBe(0)
  })

  it('rounds once before checking the endpoint', () => {
    const below = current({ inputTokens: 1791998, tokenCorrection: 0.5 })
    expect(readQualityContribution(quality({ current: below }), knownAmount(0)).exhausted).toBe(false)
    const endpoint = current({ inputTokens: 1791999, tokenCorrection: 0.5 })
    expect(readQualityContribution(quality({ current: endpoint, firstExhaustion: endpoint }), knownAmount(0))).toMatchObject({contextTokens:896000,exhausted:true})
  })

  it('applies correction before the hard endpoint and preserves the accepted source after correction changes', () => {
    const first = current({ activityId: activityId(95), dependsOnActivityId: activityId(85),
      basisActivityId: activityBasis(85), inputTokens: 448000, tokenCorrection: 2 })
    const input = quality({ firstExhaustion: first, current: current({ inputTokens: 896000, tokenCorrection: 0.5 }) })
    expect(readQualityContribution(input, knownAmount(0))).toMatchObject({ contextTokens: 448000,
      exhausted: true, exhaustedContextTokens: 896000, exhaustedMeasurementActivityId: 95 })
    expect(() => readQualityContribution(quality({ current: first }), knownAmount(0))).toThrow('missing its indexed')
    expect(() => readQualityContribution(quality({ firstExhaustion: current({ inputTokens: 896000, tokenCorrection: 0.5 }) }), knownAmount(0))).toThrow('below the hard endpoint')
  })

  it('returns known zero at g=0 or zero growth without requesting irrelevant A or K', () => {
    const plateau = quality({ baseline: baseline({ inputTokens: 100_000 }), current: current({ inputTokens: 200_000 }), groups: null })
    expect(readQualityContribution(plateau, unknownAmount(0))).toMatchObject({ contribution: { status: 'known', amount: 0 }, foregroundCost: null, reason: null })
    const flat = quality({ baseline: baseline({ inputTokens: 640_000 }), groups: null })
    expect(readQualityContribution(flat, unknownAmount(999))).toMatchObject({ contribution: { status: 'known', amount: 0 }, foregroundCost: null })
    const backwards = quality({ baseline: baseline({ inputTokens: 700_000 }), groups: null })
    expect(readQualityContribution(backwards, unknownAmount(0)).contribution.amount).toBe(0)
  })

  it('distinguishes missing A, missing K, known empty usage and incomplete known subtotals', () => {
    const unresolved = usage({ priceActivityId: null, tierOrdinal: null, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, unresolvedCalls: 1 })
    const partial = readQualityContribution(quality({ groups: [usage(), unresolved] }), knownAmount(100))
    expect(partial.foregroundCost).toEqual({ status: 'unknown', amount: null, knownSubtotal: 430 })
    expect(partial.contribution).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(partial.reason).toBe('usage')
    expect(readQualityContribution(quality({ groups: null }), knownAmount(100)).reason).toBe('usage')
    expect(readQualityContribution(quality(), unknownAmount(100)).reason).toBe('setup-cost')
    expect(readQualityContribution(quality({ groups: [] }), knownAmount(0)).contribution).toMatchObject({ status: 'approximate', amount: 0 })
  })

  it('keeps a prior fixed result unchanged when a later provider group resolves in a new view', () => {
    const old = readQualityContribution(quality({ groups: null }), knownAmount(100))
    const later = readQualityContribution(quality(), knownAmount(100))
    expect(later.contribution.amount).toBeCloseTo(795)
    expect(old.contribution).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(Object.isFrozen(old)).toBe(true)
    expect(Object.isFrozen(old.contribution)).toBe(true)
  })

  it('keeps first 896K exhaustion even when a later context is smaller or the quality multiplier is zero', () => {
    const first = current({ activityId: activityId(95), dependsOnActivityId: activityId(85), basisActivityId: activityBasis(85), inputTokens: 896_000 })
    const result = readQualityContribution(quality({ firstExhaustion: first, current: current({ inputTokens: 100_000 }), groups: null }), unknownAmount(0))
    expect(result).toMatchObject({ exhausted: true, relativeSuccess: 0, exhaustedMeasurementActivityId: 95,
      exhaustedContextTokens: 896_000, contextTokens: 100_000, contribution: { status: 'not-applicable', amount: null } })
    const now = current({ inputTokens: 896_000 })
    expect(readQualityContribution(quality({ current: now, firstExhaustion: now, groups: null }), unknownAmount(0)).exhausted).toBe(true)
    expect(() => readQualityContribution(quality({ current: now, groups: null }), unknownAmount(0))).toThrow('missing its indexed first-exhaustion fact')
  })

  it('separates empty D from an unobserved nonempty quality input', () => {
    expect(readQualityContribution(quality({ targetCount: 0, current: null, baseline: null, groups: null }), unknownAmount(0)).contribution.status).toBe('not-applicable')
    expect(readQualityContribution(quality({ current: null, baseline: null, groups: null }), knownAmount(0))).toMatchObject({ contribution: { status: 'unknown', amount: null }, reason: 'unobserved' })
  })

  it('allows measurement acceptance after b while rejecting future source basis and future economic prices', () => {
    expect(current().activityId).toBeGreaterThan(100)
    expect(readQualityContribution(quality(), knownAmount(100)).contribution.amount).toBeCloseTo(795)
    expect(() => readQualityContribution(quality({ current: current({ basisActivityId: activityBasis(101) }) }), knownAmount(100))).toThrow('invalid accepted sources')
    expect(() => readQualityContribution(quality({ current: current({ dependsOnActivityId: activityId(101) }) }), knownAmount(100))).toThrow('invalid accepted sources')
    expect(() => readQualityContribution(quality({ prices: [price({ activityId: activityId(101) })] }), knownAmount(100))).toThrow('future quality price')
  })

  it('fails damaged source relationships, duplicate usage and illegal unresolved components', () => {
    expect(() => readQualityContribution(quality({ baseline: null }), knownAmount(100))).toThrow('paired')
    expect(() => readQualityContribution(quality({ current: current({ baselineMeasurementActivityId: activityId(31) }) }), knownAmount(100))).toThrow('baseline differs')
    expect(() => readQualityContribution(quality({ firstExhaustion: current() }), knownAmount(100))).toThrow('below the hard endpoint')
    expect(() => readQualityContribution(quality({ groups: [usage(), usage()] }), knownAmount(100))).toThrow('Repeated quality usage')
    expect(() => readQualityContribution(quality({ groups: [usage({ priceActivityId: null, tierOrdinal: null, unresolvedCalls: 1 })] }), knownAmount(100))).toThrow('Unknown quality group contains priced usage')
    expect(() => readQualityContribution(quality({ groups: [usage({ tierOrdinal: 1 })] }), knownAmount(100))).toThrow('invalid completion evidence')
    expect(() => readQualityContribution(quality({ groups: [usage({ unresolvedCalls: 1 })] }), knownAmount(100))).toThrow('invalid completion evidence')
  })

  it('does not hide supplied source corruption behind a zero quality multiplier or overflow as unknown', () => {
    const plateau = quality({ current: current({ inputTokens: 100_000 }), groups: [usage({ priceActivityId: activityId(3) })] })
    expect(() => readQualityContribution(plateau, unknownAmount(0))).toThrow('original price source')
    const huge = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: Number.MAX_VALUE, outputPrice: 1 }] })
    expect(() => readQualityContribution(quality({ prices: [huge] }), knownAmount(100))).toThrow('Non-finite')
  })

  it('rejects a negative incomplete setup subtotal without restricting signed H or B', () => {
    expect(() => readQualityContribution(quality(), unknownAmount(-1))).toThrow('known subtotal must be nonnegative')
    expect(readQualityContribution(quality(), unknownAmount(1)).reason).toBe('setup-cost')
    expect(readQualityContribution(quality(), knownAmount(0)).contribution.status).toBe('approximate')
  })
})
