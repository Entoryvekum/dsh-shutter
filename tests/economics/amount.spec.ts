import { describe, expect, it } from 'vitest'
import { comparisonAmount, knownAmount, notApplicableAmount, unknownAmount, validateAmount } from '../../src/economics/amount.js'

describe('economic completeness', () => {
  it('separates full known zero, not-applicable and an incomplete subtotal', () => {
    expect(knownAmount(0)).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    expect(notApplicableAmount()).toEqual({ status: 'not-applicable', amount: null, knownSubtotal: 0 })
    expect(unknownAmount(50)).toEqual({ status: 'unknown', amount: null, knownSubtotal: 50 })
    expect(comparisonAmount(unknownAmount(50))).toBeNull()
    expect(comparisonAmount(notApplicableAmount())).toBeNull()
    expect(comparisonAmount(knownAmount(0))).toBe(0)
  })

  it('allows only an explicitly proved omitted-positive known part in a lower-bound comparison', () => {
    const lower = { status: 'omitted-positive' as const, amount: null, knownSubtotal: -5 }
    expect(comparisonAmount(lower)).toBe(-5)
    expect(lower.amount).toBeNull()
    expect(comparisonAmount(knownAmount(7, 'approximate'))).toBe(7)
  })

  it('rejects damaged completeness and nonfinite currency instead of turning them into unknown', () => {
    expect(() => validateAmount({ status: 'unknown', amount: 50, knownSubtotal: 50 })).toThrow()
    expect(() => validateAmount({ status: 'known', amount: 50, knownSubtotal: 40 })).toThrow()
    expect(() => validateAmount({ status: 'not-applicable', amount: null, knownSubtotal: 1 })).toThrow()
    expect(() => knownAmount(Infinity)).toThrow()
    expect(() => unknownAmount(NaN)).toThrow()
  })
})
