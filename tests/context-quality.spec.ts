import { describe, expect, it } from 'vitest'
import { ContextQualityPolicySchema, DEFAULT_CONTEXT_QUALITY_POLICY, readContextQuality, readQualityCorrection } from '../src/economics/context-quality.js'

describe('context success plateau and hard endpoint', () => {
  it.each([
    [0, 1], [255999, 1], [256000, 1], [384000, 0.9216], [512000, 0.7056],
    [640000, 0.4096], [768000, 0.1296], [832000, 0.0361],
  ])('context length %s has relative success %s', (length, relativeSuccess) => {
    const result = readContextQuality(length)
    expect(result.kind).toBe('finite')
    expect(result.relativeSuccess).toBeCloseTo(relativeSuccess, 14)
    if (result.kind === 'finite') {
      if (length <= 256000) expect(result.logDecayPerToken).toBe(0)
      else expect(result.logDecayPerToken).toBeGreaterThan(0)
    }
  })

  it('preserves positive success immediately before the endpoint without capping the decay', () => {
    const previous = readContextQuality(895998), last = readContextQuality(895999)
    if (previous.kind !== 'finite' || last.kind !== 'finite') throw new Error('Pre-limit observations must be finite')
    expect(last.relativeSuccess).toBeGreaterThan(0)
    expect(last.relativeSuccess).toBeLessThan(previous.relativeSuccess)
    expect(last.logDecayPerToken).toBeGreaterThan(previous.logDecayPerToken)
    expect(last.logDecayPerToken).toBeCloseTo(2, 5)
  })

  it.each([896000, 896001, Number.MAX_SAFE_INTEGER])('returns an explicit endpoint result at %s', length => {
    const expected = { kind: 'exhausted', relativeSuccess: 0 }
    expect(readContextQuality(length)).toEqual(expected)
    expect(readQualityCorrection({ contextTokens: length, contextGrowthTokens: 0, cycleCost: 0 })).toEqual(expected)
    expect(JSON.parse(JSON.stringify(readContextQuality(length)))).toEqual(expected)
  })

  it('uses supplied thresholds without changing the immutable default policy', () => {
    const policy = { platformTokens: 100, limitTokens: 300 }
    expect(readContextQuality(100, policy)).toEqual({ kind: 'finite', relativeSuccess: 1, logDecayPerToken: 0 })
    expect(readContextQuality(200, policy)).toMatchObject({ kind: 'finite', relativeSuccess: 0.5625 })
    expect(readContextQuality(300, policy)).toEqual({ kind: 'exhausted', relativeSuccess: 0 })
    expect(policy).toEqual({ platformTokens: 100, limitTokens: 300 })
    expect(DEFAULT_CONTEXT_QUALITY_POLICY).toEqual({ platformTokens: 256000, limitTokens: 896000 })
    expect(Object.isFrozen(DEFAULT_CONTEXT_QUALITY_POLICY)).toBe(true)
  })

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid context length %s', length => {
    expect(() => readContextQuality(length)).toThrow()
  })

  it.each([
    { platformTokens: -1, limitTokens: 100 }, { platformTokens: 100, limitTokens: 100 },
    { platformTokens: 101, limitTokens: 100 }, { platformTokens: 0, limitTokens: 0 },
    { platformTokens: 1.5, limitTokens: 100 }, { platformTokens: 0, limitTokens: Infinity },
    { platformTokens: 0, limitTokens: 100, extra: true },
  ])('rejects invalid policy %j at the input boundary', policy => {
    expect(() => ContextQualityPolicySchema.parse(policy)).toThrow()
    expect(() => readContextQuality(0, policy)).toThrow()
  })
})

describe('quality correction from period costs and context growth', () => {
  it.each([256001, 300000, 400000, 512000, 640000, 768000, 832000, 895000])('matches the numerical log-success derivative at %s', length => {
    // Independent evaluation in normalized length, rather than the production factorization.
    const epsilon = 1, width = 640000
    const before = 2 * Math.log1p(-(((length - epsilon - 256000) / width) ** 2))
    const after = 2 * Math.log1p(-(((length + epsilon - 256000) / width) ** 2))
    const numerical = -(after - before) / (2 * epsilon)
    const curve = readContextQuality(length)
    if (curve.kind !== 'finite') throw new Error('Derivative requires an interior observation')
    expect(curve.logDecayPerToken / numerical).toBeCloseTo(1, 5)
  })

  it('matches the original round-based chain rule, including the growth-rate factor', () => {
    const rounds = 200, growthRate = 2000, initialContext = 100000
    const c0 = 0.02, K = 0.1, hit = 1e-6, reclaimableGrowth = 1000
    const perRoundCost = c0 + K / rounds + hit * reclaimableGrowth * rounds / 2
    const logSuccess = (period: number) => 2 * Math.log1p(-(((initialContext + growthRate * period - 256000) / 640000) ** 2))
    const epsilon = 0.001
    const derivative = (logSuccess(rounds + epsilon) - logSuccess(rounds - epsilon)) / (2 * epsilon)
    const result = readQualityCorrection({ contextTokens: initialContext + rounds * growthRate,
      contextGrowthTokens: rounds * growthRate, cycleCost: rounds * perRoundCost })
    if (result.kind !== 'finite') throw new Error('Example requires finite quality')
    expect(result.HQuality / (-(rounds ** 2) * perRoundCost * derivative)).toBeCloseTo(1, 8)
  })

  it('vanishes on the platform or when period cost or growth is zero', () => {
    for (const input of [
      { contextTokens: 256000, contextGrowthTokens: 200000, cycleCost: 10 },
      { contextTokens: 800000, contextGrowthTokens: 0, cycleCost: 10 },
      { contextTokens: 800000, contextGrowthTokens: 300000, cycleCost: 0 },
    ]) expect(readQualityCorrection(input)).toMatchObject({ kind: 'finite', HQuality: 0 })
  })

  it('prices the period once, preserving separate cost contributions and money units', () => {
    const input = { contextTokens: 640000, contextGrowthTokens: 256000, cycleCost: 3 }
    const combined = readQualityCorrection(input)
    const first = readQualityCorrection({ ...input, cycleCost: 1 })
    const second = readQualityCorrection({ ...input, cycleCost: 2 })
    const converted = readQualityCorrection({ ...input, cycleCost: 300 })
    if (combined.kind !== 'finite' || first.kind !== 'finite' || second.kind !== 'finite' || converted.kind !== 'finite') {
      throw new Error('Cost examples require finite quality')
    }
    expect(combined.HQuality).toBe(4.5)
    expect(combined.HQuality).toBeCloseTo(first.HQuality + second.HQuality, 12)
    expect(converted.HQuality).toBeCloseTo(100 * combined.HQuality, 10)
  })

  it.each([
    { contextTokens: -1, contextGrowthTokens: 0, cycleCost: 1 },
    { contextTokens: 100, contextGrowthTokens: -1, cycleCost: 1 },
    { contextTokens: 100, contextGrowthTokens: 101, cycleCost: 1 },
    { contextTokens: 100, contextGrowthTokens: 1.5, cycleCost: 1 },
    { contextTokens: 100, contextGrowthTokens: 1, cycleCost: -1 },
    { contextTokens: 100, contextGrowthTokens: 1, cycleCost: Infinity },
    { contextTokens: 100, contextGrowthTokens: 1, cycleCost: NaN },
    { contextTokens: 896000, contextGrowthTokens: 0, cycleCost: NaN },
  ])('rejects invalid correction with context=$contextTokens, growth=$contextGrowthTokens, cost=$cycleCost', input => {
    expect(() => readQualityCorrection(input)).toThrow()
  })

  it('fails explicitly on finite-input arithmetic overflow instead of storing infinity or clipping it', () => {
    expect(() => readQualityCorrection({ contextTokens: 895999, contextGrowthTokens: 895999,
      cycleCost: Number.MAX_VALUE })).toThrow('finite cost range')
  })
})
