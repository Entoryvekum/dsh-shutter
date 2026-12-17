import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, routeId } from '../../src/storage/primitives.js'
import type { CacheAlternative } from '../../src/storage/accounting/economic-model.js'
import { evaluateTierCorrection } from '../../src/economics/tier-correction.js'
import type { TierCorrectionInput, TierPreviewEvidence } from '../../src/economics/tier-correction.js'
import { knownAmount, notApplicableAmount, unknownAmount } from '../../src/economics/amount.js'
import { readCacheEconomics } from '../../src/economics/cache.js'
import { combineEconomicAmounts, readEconomicAuthorization } from '../../src/economics/comparison.js'
import type { EconomicAuthorizationInput, EconomicComponents } from '../../src/economics/comparison.js'
import { price, sample } from './fixtures.js'

function components(overrides: Partial<EconomicComponents> = {}): EconomicComponents {
  return { Hkv: knownAmount(10), Hu: knownAmount(5), J: knownAmount(3), Bnow: knownAmount(4), Hquality: knownAmount(2), ...overrides }
}
function authorization(overrides: Partial<EconomicAuthorizationInput> = {}): EconomicAuthorizationInput {
  return { downgradeCount: 1, beforeTokens: 1_000, afterTokens: 900, force: false, exhausted: false,
    Hmin: knownAmount(20), K: knownAmount(10), lowerTolerance: 0.1, ...overrides }
}

describe('one economic policy decomposition', () => {
  it('uses the same prepared J/B/whole quality in both comparison quantities and adds only Hu to the upper one', () => {
    expect(combineEconomicAmounts(components())).toEqual({ Hmin: knownAmount(19), Hmax: knownAmount(24), qualityIgnored: false })
    const lower = combineEconomicAmounts(components({ Hu: unknownAmount(500) }))
    expect(lower.Hmin.amount).toBe(19)
    expect(lower.Hmax).toEqual({ status: 'unknown', amount: null, knownSubtotal: 519 })
    expect(readEconomicAuthorization(authorization({ Hmin: lower.Hmin })).allowed).toBe(true)
  })

  it('ignores only the unknown quality contribution without promoting its subtotal or changing the source status', () => {
    const Hquality = unknownAmount(999)
    const result = combineEconomicAmounts(components({ Hquality }))
    expect(result).toEqual({ Hmin: knownAmount(17), Hmax: knownAmount(22), qualityIgnored: true })
    expect(Hquality).toEqual({ status: 'unknown', amount: null, knownSubtotal: 999 })
    expect(readEconomicAuthorization(authorization({ Hmin: result.Hmin, K: knownAmount(100) })).allowed).toBe(false)
  })

  it('preserves unknown historical/cache amounts as incomplete rather than borrowing their subtotals', () => {
    for (const patch of [{ Hkv: unknownAmount(100) }, { Bnow: unknownAmount(100) }, { J: unknownAmount(100) }]) {
      const result = combineEconomicAmounts(components(patch))
      expect(result.Hmin.status).toBe('unknown')
      expect(result.Hmin.amount).toBeNull()
      expect(readEconomicAuthorization(authorization({ Hmin: result.Hmin })).reason).toBe('economic-unknown')
    }
  })

  it('uses only a proved J lower bound while retaining its missing complete amount', () => {
    const J = { status: 'omitted-positive' as const, amount: null, knownSubtotal: 1 }
    const result = combineEconomicAmounts(components({ J }))
    expect(result.Hmin).toEqual({ status: 'omitted-positive', amount: null, knownSubtotal: 17 })
    expect(readEconomicAuthorization(authorization({ Hmin: result.Hmin, K: knownAmount(18), lowerTolerance: 0 })).allowed).toBe(false)
    expect(readEconomicAuthorization(authorization({ Hmin: result.Hmin, K: knownAmount(16), lowerTolerance: 0 })).allowed).toBe(true)
    expect(J.amount).toBeNull()
    expect(() => combineEconomicAmounts(components({ Bnow: J }))).toThrow('Only J')
  })

  it('keeps signed sums, approximation labels and known zero distinct from empty D', () => {
    expect(combineEconomicAmounts(components({ Hkv: knownAmount(-9), J: knownAmount(3, 'approximate'), Bnow: knownAmount(4) })).Hmin).toEqual({ status: 'approximate', amount: 0, knownSubtotal: 0 })
    const na = notApplicableAmount()
    expect(combineEconomicAmounts({ Hkv: na, Hu: na, J: na, Bnow: na, Hquality: na })).toEqual({ Hmin: na, Hmax: na, qualityIgnored: false })
    expect(() => combineEconomicAmounts(components({ Bnow: na }))).toThrow('empty downgrade scope')
    expect(() => combineEconomicAmounts(components({ Hkv: knownAmount(Number.MAX_VALUE), J: knownAmount(Number.MAX_VALUE) }))).toThrow('Non-finite')
  })

  it('keeps normal hot J and fixed I independent when maintenance changes the bill-cache reference before final judgment', () => {
    const original = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
      { tierOrdinal: 1, lowerBoundTokens: 950, hitPrice: 0.5, missPrice: 2, outputPrice: 2 },
    ] })
    const member = sample({ prefixContextTokens: 700 })
    const jInput: TierCorrectionInput = { basisActivityId: activityBasis(100), routeId: routeId(1), enrollmentActivityId: activityId(1), receiptActivityId: null,
      price: original, beforeTokens: 1_000, afterTokens: 900, targets: [{ blockNumber: member.blockNumber, measurementActivityId: member.activityId, basisActivityId: member.basisActivityId, reclaimableTokens: 100 }] }
    const preview: TierPreviewEvidence = { contextMeasurementActivityId: activityId(101), contextBasisActivityId: activityBasis(100),
      routeId: routeId(1), priceActivityId: original.activityId, resetActivityId: activityId(1), inputTokens: 1_000, normalMissTokens: 60,
      hotReferenceInputHash: 'normal-foreground', previousForegroundActivityId: activityId(90), previousInputTokens: 940, hotStatus: 'known',
      priorOrdinal: { routeId: routeId(1), priceActivityId: original.activityId, boundActivityId: activityBasis(100), inclusive: true, settlementActivityId: activityId(90), ordinal: 2 } }
    const facts = { supportOrdinal: { ...preview.priorOrdinal, boundActivityId: activityBasis(60), settlementActivityId: activityId(60), ordinal: 1 },
      boundaries: [], unclassified: [], preview }
    const beforeJ = evaluateTierCorrection(jInput, facts)
    // Only maintenance completes between 101 and 200; the foreground sequence and task content stay fixed.
    const afterJ = evaluateTierCorrection({ ...jInput, basisActivityId: activityBasis(200) }, { ...facts,
      preview: { ...preview, priorOrdinal: { ...preview.priorOrdinal, boundActivityId: activityBasis(200) } } })
    const cacheAt = (basis: number, c: number) => {
      const alternative: CacheAlternative = { qualification: 'observed', referenceInputHash: `bill-reference-${c}`, sharedPrefixTokens: c }
      return readCacheEconomics({ basisActivityId: activityBasis(basis), schedulingRouteId: routeId(1), beforeTokens: 1_000, afterTokens: 900,
        rewritePosition: 700, targets: [{ sample: member, targetRepresentation: 'reduced', rangeStart: 700, rangeEnd: 800 }],
        routes: [{ routeId: routeId(1), price: original, referenceStatus: 'observed', alternatives: [alternative] }] })
    }
    const beforeCache = cacheAt(100, 0), afterCache = cacheAt(200, 800)
    expect(afterJ).toEqual(beforeJ)
    expect(afterJ.amount).toBe(1 * (0.25 * 1_000 + 0.75 * 60))
    expect(afterJ.terms[0]!.previewMeasurementActivityId).toBe(101)
    expect(beforeCache).toMatchObject({ Kcache: { amount: 7 }, Bnow: { amount: 75 } })
    expect(afterCache).toMatchObject({ Kcache: { amount: 82 }, Bnow: { amount: 0 } })
    expect(member.basisActivityId).toBe(60)
  })
})

describe('necessary final economic authorization checks', () => {
  it('keeps the strict lower tolerance and known K zero semantics', () => {
    expect(readEconomicAuthorization(authorization({ Hmin: knownAmount(9) }))).toMatchObject({ allowed: false, reason: 'below-threshold' })
    expect(readEconomicAuthorization(authorization({ Hmin: knownAmount(9.01) }))).toMatchObject({ allowed: true, reason: 'economic-threshold' })
    expect(readEconomicAuthorization(authorization({ Hmin: knownAmount(0), K: knownAmount(0) })).allowed).toBe(false)
    expect(readEconomicAuthorization(authorization({ Hmin: knownAmount(1), K: knownAmount(0) })).allowed).toBe(true)
  })

  it('honors manual intent with legitimate unknown K/J/B/H while preserving every null amount', () => {
    const sources = components({ Hkv: unknownAmount(5), J: unknownAmount(7), Bnow: unknownAmount(9), Hquality: unknownAmount(0) })
    const total = combineEconomicAmounts(sources), K = unknownAmount(3)
    expect(readEconomicAuthorization(authorization({ force: false, Hmin: total.Hmin, K })).reason).toBe('economic-unknown')
    expect(readEconomicAuthorization(authorization({ force: true, Hmin: total.Hmin, K }))).toEqual({ allowed: true, netTokens: 100, reason: 'force' })
    expect([sources.Hkv.amount, sources.J.amount, sources.Bnow.amount, K.amount]).toEqual([null, null, null, null])
  })

  it.each([1_000, 1_100])('cannot waive a zero or negative complete-plan net of after=%s', afterTokens => {
    expect(readEconomicAuthorization(authorization({ force: true, afterTokens }))).toMatchObject({ allowed: false, netTokens: 1_000 - afterTokens, reason: 'nonpositive-net' })
  })

  it('does not infer actual net from positive historical x or let force clear hard exhaustion', () => {
    expect(readEconomicAuthorization(authorization({ force: true, Hmin: knownAmount(999), afterTokens: 1_001 })).allowed).toBe(false)
    expect(readEconomicAuthorization(authorization({ force: true, exhausted: true, Hmin: unknownAmount(0), K: unknownAmount(0) })).reason).toBe('hard-exhaustion')
  })

  it('leaves all-renewal without net or authorization and rejects inconsistent nonempty/NA sources', () => {
    const na = notApplicableAmount()
    expect(readEconomicAuthorization(authorization({ downgradeCount: 0, afterTokens: null, Hmin: na, K: na }))).toEqual({ allowed: false, netTokens: null, reason: 'empty-targets' })
    expect(() => readEconomicAuthorization(authorization({ force: true, K: na }))).toThrow('inapplicable economic sources')
    expect(() => readEconomicAuthorization(authorization({ force: true, Hmin: na }))).toThrow('inapplicable economic sources')
    expect(() => readEconomicAuthorization(authorization({ downgradeCount: 0 }))).toThrow('Empty downgrades')
    expect(() => readEconomicAuthorization(authorization({ afterTokens: null }))).toThrow('complete plan measurement')
    expect(() => readEconomicAuthorization(authorization({ force: true, K: unknownAmount(-1) }))).toThrow('known subtotal must be nonnegative')
  })

  it('checks only frozen original scalars rather than looking up prices or current context during consistency checking', () => {
    const frozen = authorization(), old = readEconomicAuthorization(frozen)
    const changed = readEconomicAuthorization({ ...frozen, Hmin: unknownAmount(0), K: unknownAmount(0) })
    expect(changed.allowed).toBe(false) // A new request can have different evidence; it cannot revoke the old result.
    expect(old).toEqual({ allowed: true, netTokens: 100, reason: 'economic-threshold' })
    expect(Object.isFrozen(old)).toBe(true)
  })
})
