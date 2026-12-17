import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, blockNumber, routeId } from '../src/storage/primitives.js'
import type { PriceTier } from '../src/storage/accounting/economic-model.js'
import { evaluateTierCorrection, readTierSupport } from '../src/economics/tier-correction.js'
import type { TierBoundaryEvidence, TierCorrectionEvidence, TierCorrectionInput,
  TierOrdinalPredecessor, TierPreviewEvidence } from '../src/economics/tier-correction.js'

function tier(tierOrdinal: number, lowerBoundTokens: number, multiplier: number, outputPrice = 2e-6): PriceTier {
  return { tierOrdinal, lowerBoundTokens, hitPrice: multiplier * 1e-6, missPrice: multiplier * 10e-6, outputPrice }
}

function input(patch: Partial<TierCorrectionInput> = {}): TierCorrectionInput {
  return { basisActivityId: activityBasis(100), routeId: routeId(1), enrollmentActivityId: activityId(1), receiptActivityId: null,
    price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 2)] },
    targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 20_000 }],
    beforeTokens: 135_000, afterTokens: 125_000, ...patch }
}

function counter(boundActivityId: number, inclusive: boolean, ordinal: number,
  settlementActivityId: number | null = ordinal === 0 ? null : boundActivityId - Number(!inclusive)): TierOrdinalPredecessor {
  return { routeId: routeId(1), priceActivityId: activityId(2), boundActivityId: activityBasis(boundActivityId), inclusive,
    settlementActivityId: settlementActivityId === null ? null : activityId(settlementActivityId), ordinal }
}

function boundary(patch: Partial<TierBoundaryEvidence> = {}): TierBoundaryEvidence {
  return { routeId: routeId(1), priceActivityId: activityId(2), resetActivityId: activityId(1), tierOrdinal: 1,
    crossingSettlementActivityId: activityId(60), inputTokens: 129_000, normalMissTokens: 1_001,
    hotReferenceInputHash: 'foreground-A', supportStatus: 'hot-append',
    priorOrdinal: counter(60, false, 8, 50), output: null, ...patch }
}

function preview(patch: Partial<TierPreviewEvidence> = {}): TierPreviewEvidence {
  return { contextMeasurementActivityId: activityId(101), contextBasisActivityId: activityBasis(100), routeId: routeId(1), priceActivityId: activityId(2),
    resetActivityId: activityId(1), previousForegroundActivityId: activityId(90), previousInputTokens: 127_000,
    inputTokens: 135_000, normalMissTokens: 8_000, hotReferenceInputHash: 'foreground-latest',
    hotStatus: 'known', priorOrdinal: counter(100, true, 9, 90), ...patch }
}

function evidence(patch: Partial<TierCorrectionEvidence> = {}): TierCorrectionEvidence {
  return { supportOrdinal: counter(10, true, 0), boundaries: [boundary()], preview: null, unclassified: [], ...patch }
}

describe('common continuous support and frozen threshold costs', () => {
  it('matches the independent warm-cycle cost comparison at the first preview crossing', () => {
    const fixed = input({ beforeTokens: 129_000, afterTokens: 121_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_001, 2)] } })
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [],
      preview: preview({ inputTokens: 129_000, previousInputTokens: 128_000, normalMissTokens: 1_000,
        priorOrdinal: counter(100, true, 8, 90) }) }))
    const warmFee = (j: number) => {
      const length = 120_000 + 1_000 * j, multiplier = length <= 128_000 ? 1 : 2
      return multiplier * 1e-6 * length + multiplier * 9e-6 * 1_000
    }
    const stopCost = 8 * warmFee(9) - Array.from({ length: 8 }, (_, j) => warmFee(j + 1)).reduce((a, b) => a + b, 0)
    const originalWaiting = 1e-6 * 1_000 * (1 + 2 + 3 + 4 + 5 + 6 + 7 + 8)
    expect(got.status).toBe('approximate')
    expect(got.amount).toBeCloseTo(1.104, 12)
    expect(originalWaiting + got.amount!).toBeCloseTo(stopCost, 12)
    expect(got.terms[0]).toMatchObject({ boundarySettlementActivityId: null, previewMeasurementActivityId: activityId(101),
      priorEvidenceCalls: 8, outputMeasurementActivityId: null, termStatus: 'known' })
  })

  it('uses the price ordinal difference at (support,b), never all calls through the current view', () => {
    const fixed = input({ targets: [{ ...input().targets[0]!, measurementActivityId: activityId(40), basisActivityId: activityBasis(30) }] })
    const facts = evidence({ supportOrdinal: counter(30, true, 5, 25) })
    const got = evaluateTierCorrection(fixed, facts)
    expect(got.terms[0]!.priorEvidenceCalls).toBe(3)
    expect(got.amount).toBeCloseTo(0.414027, 12)
    expect(evaluateTierCorrection({ ...fixed, basisActivityId: activityBasis(1_000) }, facts).amount).toBe(got.amount)
  })

  it('includes the fixed preview endpoint while the real crossing excludes its own settlement', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_001, 2)] } })
    const actual = evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ normalMissTokens: 1_000 })] }))
    const planned = evaluateTierCorrection({ ...fixed, beforeTokens: 129_000 }, evidence({ boundaries: [],
      preview: preview({ inputTokens: 129_000, previousInputTokens: 128_000, normalMissTokens: 1_000 }) }))
    expect(actual.terms[0]!.priorEvidenceCalls).toBe(8)
    expect(planned.terms[0]!.priorEvidenceCalls).toBe(9)
    expect(planned.amount! - actual.amount!).toBeCloseTo(0.138, 12)
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ priorOrdinal: counter(60, true, 9, 60) })] })))
      .toThrow('endpoint')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ priorOrdinal: counter(60, false, 9, 60) })] })))
      .toThrow('outside its endpoint')
  })

  it('computes support from the actual receipt, adopted price and every original target basis', () => {
    const got = readTierSupport(input({ receiptActivityId: activityId(25),
      price: { activityId: activityId(30), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 2)] },
      targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(40), basisActivityId: activityBasis(35), reclaimableTokens: 20_000 }] }))
    expect(got).toEqual({ supportStartActivityId: activityBasis(35), reclaimableTokens: 20_000, tierOrdinals: [1], notApplicableReason: null })
  })

  it('does not bring an old J period back when a late rating finds an old theoretical entry', () => {
    const original = input(), got = evaluateTierCorrection(input({ receiptActivityId: activityId(70) }), evidence({ supportOrdinal: counter(70, true, 9, 60) }))
    expect(got).toMatchObject({ status: 'not-applicable', amount: null, terms: [] })
    expect(got.support!.supportStartActivityId).toBe(70)
    expect(original.targets[0]!.reclaimableTokens).toBe(20_000)
  })

  it('keeps a first boundary occupied even when a later target moves support beyond it', () => {
    const fixed = input({ targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(81), basisActivityId: activityBasis(80), reclaimableTokens: 20_000 }] })
    const got = evaluateTierCorrection(fixed, evidence({ supportOrdinal: counter(80, true, 9, 60), preview: preview() }))
    expect(got).toMatchObject({ status: 'not-applicable', amount: null, terms: [] })
    expect(got.support!.supportStartActivityId).toBe(80)
  })

  it('does not let a boundary from another route, rule or receipt cycle occupy the current preview', () => {
    for (const patch of [{ routeId: routeId(2) }, { priceActivityId: activityId(3) }, { resetActivityId: activityId(3) }]) {
      const got = evaluateTierCorrection(input(), evidence({ boundaries: [boundary(patch)], preview: preview() }))
      expect(got.terms).toHaveLength(1)
      expect(got.terms[0]!.previewMeasurementActivityId).toBe(101)
      expect(got.terms[0]!.boundarySettlementActivityId).toBeNull()
    }
  })

  it('uses only the original sample and recomputes both support and signed reduction for a final subset', () => {
    const a = { blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 5_000 }
    const b = { blockNumber: blockNumber(2), measurementActivityId: activityId(71), basisActivityId: activityBasis(70), reclaimableTokens: -5_000 }
    const all = evaluateTierCorrection(input({ targets: [a, b] }), evidence({ supportOrdinal: counter(70, true, 9, 60) }))
    expect(all.status).toBe('not-applicable')
    const subset = evaluateTierCorrection(input({ targets: [a] }), evidence())
    expect(subset.amount).toBeCloseTo(1.104072, 12)
    expect(subset.support!.reclaimableTokens).toBe(5_000)
    expect(evaluateTierCorrection(input({ targets: [b] }), evidence({ supportOrdinal: counter(70, true, 9, 60) })).status)
      .toBe('not-applicable')
  })

  it('does not enlarge old x for a deeper actual plan, and preserves negative cancellation', () => {
    const targets = [
      { blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 5_000 },
      { blockNumber: blockNumber(2), measurementActivityId: activityId(21), basisActivityId: activityBasis(10), reclaimableTokens: -5_000 },
    ]
    const got = evaluateTierCorrection(input({ targets, afterTokens: 0 }), evidence())
    expect(got.support!.reclaimableTokens).toBe(0)
    expect(got.status).toBe('not-applicable')
    expect(got.terms).toEqual([])
  })

  it('uses strict historical and current threshold support at equality', () => {
    const fixed = input({ targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 1_000 }] })
    expect(evaluateTierCorrection(fixed, evidence()).status).toBe('not-applicable')
    expect(evaluateTierCorrection(input({ afterTokens: 128_000 }), evidence()).status).toBe('not-applicable')
    expect(evaluateTierCorrection(input({ beforeTokens: 128_000, afterTokens: 127_999 }), evidence()).amount).toBeCloseTo(1.104072, 12)
  })

  it('adds each adjacent price jump once when one real call first crosses multiple thresholds', () => {
    const fixed = input({ beforeTokens: 200_000, afterTokens: 80_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 100_000, 2), tier(2, 128_000, 5)] },
      targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 130_000 }] })
    const row = boundary({ inputTokens: 200_000, normalMissTokens: 110_000 })
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [row, { ...row, tierOrdinal: 2 }], preview: preview({
      inputTokens: 200_000, previousInputTokens: 90_000, normalMissTokens: 110_000,
    }) }))
    expect(got.terms.map(term => term.tierOrdinal)).toEqual([1, 2])
    expect(got.terms.every(term => term.boundarySettlementActivityId === 60 && term.previewMeasurementActivityId === null)).toBe(true)
    expect(got.amount).toBeCloseTo(38.08, 12)
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [row, { ...row, crossingSettlementActivityId: activityId(80) }] })))
      .toThrow('Repeated first crossing')
  })

  const prices = [
    { name: 'increasing', lower: { ...tier(0, 0, 1), outputPrice: 2e-6 }, upper: { ...tier(1, 128_000, 2), outputPrice: 3e-6 } },
    { name: 'decreasing', lower: { ...tier(0, 0, 1), hitPrice: 4e-6, missPrice: 8e-6, outputPrice: 5e-6 },
      upper: { ...tier(1, 128_000, 1), hitPrice: 2e-6, missPrice: 3e-6, outputPrice: 1e-6 } },
    { name: 'mixed', lower: { ...tier(0, 0, 1), outputPrice: 4e-6 },
      upper: { ...tier(1, 128_000, 1), hitPrice: 7e-6, missPrice: 9e-6, outputPrice: 2e-6 } },
  ]
  const supports = [
    { name: 'N=0', start: 30, settlements: [5, 7, 9, 11, 13, 15, 17, 19, 60] },
    { name: 'N=3', start: 30, settlements: [5, 9, 13, 17, 21, 35, 45, 55, 60] },
    { name: 'N=8', start: 30, settlements: [32, 35, 38, 41, 44, 47, 50, 55, 60] },
    { name: 'after-boundary', start: 70, settlements: [32, 35, 38, 41, 44, 47, 50, 55, 60] },
  ]
  const samples = [
    { name: 'signed-supported', reductions: [4_000, -2_000] },
    { name: 'signed-equality', reductions: [3_000, -2_000] },
    { name: 'negative-total', reductions: [-2_000] },
  ]
  const comparisons = prices.flatMap(price => supports.flatMap(support => samples.map(sample => ({
    name: `${price.name}/${support.name}/${sample.name}`, price, support, sample,
  }))))
  it.each(comparisons)('matches complete hot fees independently for $name', ({ price, support, sample }) => {
    // Derive both endpoint ordinals from real ordered settlements, including b.
    const atSupport = support.settlements.filter(end => end <= support.start)
    const beforeBoundary = support.settlements.filter(end => end < 60)
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [price.lower, price.upper] },
      targets: sample.reductions.map((reclaimableTokens, i) => ({ blockNumber: blockNumber(i + 1),
        measurementActivityId: activityId(81 + i), basisActivityId: activityBasis(support.start), reclaimableTokens })) })
    const got = evaluateTierCorrection(fixed, evidence({
      supportOrdinal: counter(support.start, true, atSupport.length, atSupport.at(-1) ?? null),
      boundaries: [boundary({ priorOrdinal: counter(60, false, beforeBoundary.length, beforeBoundary.at(-1) ?? null),
        output: { measurementActivityId: activityId(80), dependsOnActivityId: activityId(60), reasoningTokens: 600, visibleOutputTokens: 400 } })],
    }))
    const originalReduction = sample.reductions.reduce((sum, x) => sum + x, 0)
    if (support.start >= 60 || 129_000 - originalReduction >= 128_000) {
      expect(got.status).toBe('not-applicable')
      expect(got.amount).toBeNull()
    } else {
      // Price each complete warm request separately: hit prefix + miss suffix +
      // local reasoning/visible output. This does not reconstruct J's jumps.
      const lowerFee = 127_999 * price.lower.hitPrice + 1_001 * price.lower.missPrice + 1_000 * price.lower.outputPrice
      const upperFee = 127_999 * price.upper.hitPrice + 1_001 * price.upper.missPrice + 1_000 * price.upper.outputPrice
      const calls = beforeBoundary.length - atSupport.length
      expect(got.status).toBe('approximate')
      expect(got.amount).toBeCloseTo(calls * (upperFee - lowerFee), 12)
      expect(got.terms[0]!.priorEvidenceCalls).toBe(calls)
    }
  })
})

describe('unknown hot support, output and first-crossing evidence', () => {
  it('keeps the R-01 real unknown boundary without any unclassified exception row', () => {
    const got = evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ supportStatus: 'unknown', normalMissTokens: null })],
      preview: preview() }))
    expect(got).toMatchObject({ status: 'omitted-positive', amount: null, knownSubtotal: 0, blockers: [] })
    expect(got.terms).toHaveLength(1)
    expect(got.terms[0]).toMatchObject({ boundarySettlementActivityId: activityId(60), previewMeasurementActivityId: null,
      normalMissTokens: null, termStatus: 'omitted-positive', amount: null })
  })

  it('retains unknown hot support even when the entire jump or multiplier is zero', () => {
    const unknown = boundary({ supportStatus: 'unknown', normalMissTokens: null })
    const flat = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 1)] } })
    for (const got of [evaluateTierCorrection(flat, evidence({ boundaries: [unknown] })),
      evaluateTierCorrection(input({ targets: [{ ...input().targets[0]!, measurementActivityId: activityId(40), basisActivityId: activityBasis(30) }] }),
        evidence({ supportOrdinal: counter(30, true, 8, 29), boundaries: [{ ...unknown,
          priorOrdinal: counter(60, false, 8, 29) }] }))]) {
      expect(got.status).toBe('omitted-positive')
      expect(got.amount).toBeNull()
      expect(got.terms[0]!.normalMissTokens).toBeNull()
    }
  })

  it('distinguishes a proven unsupported prefix from unavailable comparison evidence', () => {
    const got = evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ supportStatus: 'unsupported-prefix',
      normalMissTokens: null, hotReferenceInputHash: null })] }))
    expect(got.status).toBe('not-applicable')
    expect(got.amount).toBeNull()
    expect(got.terms[0]!.termStatus).toBe('not-applicable')
  })

  it('does not omit a potentially negative unknown jump under nonmonotone prices', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 2), tier(1, 128_000, 1)] } })
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ supportStatus: 'unknown', normalMissTokens: null })] }))
    expect(got).toMatchObject({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(got.terms[0]!.termStatus).toBe('unknown')
  })

  it('retains a completely known negative jump rather than clamping it away', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 2), tier(1, 128_000, 1)] } })
    const got = evaluateTierCorrection(fixed, evidence())
    expect(got.status).toBe('approximate')
    expect(got.amount).toBeCloseTo(-1.104072, 12)
    expect(got.knownSubtotal).toBeCloseTo(-1.104072, 12)
  })

  it('can prove nonnegative missing-G contributions even when the miss premium decreases', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1),
      { ...tier(1, 128_000, 20), missPrice: 21e-6 }] } })
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ supportStatus: 'unknown', normalMissTokens: null })] }))
    expect(got.status).toBe('omitted-positive')
    expect(got.amount).toBeNull()
  })

  it('does not ask for output when its price jump is zero', () => {
    expect(evaluateTierCorrection(input(), evidence()).amount).toBeCloseTo(1.104072, 12)
    expect(evaluateTierCorrection(input(), evidence()).terms[0]!.outputMeasurementActivityId).toBeNull()
  })

  it('uses only the boundary local reasoning plus visible output when output prices differ', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 2, 3e-6)] } })
    const output = { measurementActivityId: activityId(80), dependsOnActivityId: activityId(60), reasoningTokens: 600, visibleOutputTokens: 400 }
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ output })] }))
    expect(got.amount).toBeCloseTo(1.112072, 12)
    expect(got.terms[0]!.outputMeasurementActivityId).toBe(80)
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ output: { ...output, dependsOnActivityId: activityId(50) } })] })))
      .toThrow('another call end')
  })

  it('keeps a missing positive output jump unknown and never borrows an earlier output for preview', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 2, 3e-6)] } })
    const real = evaluateTierCorrection(fixed, evidence())
    const unsent = evaluateTierCorrection(fixed, evidence({ boundaries: [], preview: preview() }))
    expect(real.status).toBe('omitted-positive'); expect(real.amount).toBeNull()
    expect(unsent.status).toBe('omitted-positive'); expect(unsent.amount).toBeNull()
    expect(unsent.terms[0]!.outputMeasurementActivityId).toBeNull()
  })

  it('cannot omit an unknown output with a negative price jump', () => {
    const fixed = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 2, 1e-6)] } })
    expect(evaluateTierCorrection(fixed, evidence()).status).toBe('unknown')
    expect(evaluateTierCorrection(fixed, evidence({ boundaries: [], preview: preview() })).status).toBe('unknown')
  })

  it('does not fabricate a boundary or term when unclassified input prevents proof of the first crossing', () => {
    const source = { routeId: routeId(1), priceActivityId: null, resetActivityId: activityId(1), tierOrdinal: 1, sourceSettlementActivityId: activityId(40) }
    const got = evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview(), unclassified: [source] }))
    expect(got).toMatchObject({ status: 'unknown', amount: null, terms: [],
      blockers: [{ tierOrdinal: 1, sourceSettlementActivityId: activityId(40), status: 'unknown' }] })
    const classifiedPrice = evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview(),
      unclassified: [{ ...source, priceActivityId: activityId(2) }] }))
    expect(classifiedPrice.status).toBe('omitted-positive')
    expect(classifiedPrice.terms).toEqual([])
  })

  it('cannot turn a missing prior foreground length into no-prior or a preview crossing', () => {
    const got = evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview({ hotStatus: 'unknown',
      previousInputTokens: null, normalMissTokens: null, hotReferenceInputHash: null }) }))
    expect(got.status).toBe('omitted-positive')
    expect(got.terms).toEqual([])
    expect(got.blockers).toEqual([{ tierOrdinal: 1, sourceSettlementActivityId: activityId(90), status: 'omitted-positive' }])
    const first = evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview({ hotStatus: 'no-prior',
      previousForegroundActivityId: null, previousInputTokens: null, normalMissTokens: null, hotReferenceInputHash: null }) }))
    expect(first.status).toBe('not-applicable')
    expect(first.blockers).toEqual([])
  })

  it('preserves known contributions as a labeled subtotal without filling a missing full J', () => {
    const fixed = input({ beforeTokens: 200_000, afterTokens: 80_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 100_000, 2), tier(2, 128_000, 3)] },
      targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: 130_000 }] })
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ inputTokens: 110_000,
      normalMissTokens: 20_000, tierOrdinal: 1 }), boundary({ crossingSettlementActivityId: activityId(80),
      tierOrdinal: 2, normalMissTokens: null, supportStatus: 'unknown', priorOrdinal: counter(80, false, 10, 70) })] }))
    expect(got.status).toBe('omitted-positive')
    expect(got.amount).toBeNull()
    expect(got.knownSubtotal).toBeCloseTo(2.32, 12)
    expect(got.terms.map(term => term.termStatus)).toEqual(['known', 'omitted-positive'])
  })
})

describe('source validation, zero and pure read boundaries', () => {
  it('all-retention requires no plan, price, cache or economic predecessor', () => {
    const got = evaluateTierCorrection(input({ targets: [], price: null, afterTokens: null }),
      evidence({ supportOrdinal: null, boundaries: [], preview: null }))
    expect(got).toMatchObject({ status: 'not-applicable', amount: null, knownSubtotal: 0, terms: [], blockers: [],
      support: { supportStartActivityId: null, reclaimableTokens: 0, tierOrdinals: [], notApplicableReason: 'empty-targets' } })
    expect(readTierSupport(input({ targets: [], price: null, afterTokens: null }))!.notApplicableReason).toBe('empty-targets')
  })

  it('retains unknown J when a real reduction has no adopted price, without inventing support or terms', () => {
    const fixed = input({ price: null })
    expect(readTierSupport(fixed)).toBeNull()
    expect(evaluateTierCorrection(fixed, evidence({ supportOrdinal: null, boundaries: [] }))).toEqual({
      modelRule: 'common-support-v1', status: 'unknown', amount: null, knownSubtotal: 0, support: null, terms: [], blockers: [],
    })
  })

  it.each([0, -5_000])('proves no historical threshold support from X=%s even without price', reclaimableTokens => {
    const target = { ...input().targets[0]!, reclaimableTokens }
    const got = evaluateTierCorrection(input({ price: null, targets: [target] }), evidence({ supportOrdinal: null }))
    expect(got).toMatchObject({ status: 'not-applicable', amount: null, terms: [], blockers: [],
      support: { supportStartActivityId: null, reclaimableTokens, tierOrdinals: [], notApplicableReason: 'nonpositive-original-reduction' } })
  })

  it.each([135_000, 140_000])('proves no current downcross for plan %s even without price', afterTokens => {
    const got = evaluateTierCorrection(input({ price: null, afterTokens }), evidence({ supportOrdinal: null }))
    expect(got).toMatchObject({ status: 'not-applicable', amount: null,
      support: { supportStartActivityId: null, notApplicableReason: 'nondecreasing-plan' } })
  })

  it('does not turn a broken required sample or absent measured plan into legitimate missing price', () => {
    const target = input().targets[0]!
    expect(() => readTierSupport(input({ price: null, targets: [target, target] }))).toThrow('Repeated target')
    expect(() => evaluateTierCorrection(input({ price: null, afterTokens: null }), evidence())).toThrow('measured plan')
    expect(() => readTierSupport(input({ price: null, afterTokens: 135_000,
      targets: [{ ...target, reclaimableTokens: NaN }] }))).toThrow('original reclaimable')
  })

  it('uses a late accepted sample through its original basis without admitting future economic facts', () => {
    const original = input(), late = { ...original.targets[0]!, measurementActivityId: activityId(120) }
    const result = evaluateTierCorrection({ ...original, targets: [late] }, evidence())
    expect(result).toEqual(evaluateTierCorrection(original, evidence()))
    expect(result.support!.supportStartActivityId).toBe(10)
    expect(() => readTierSupport({ ...original, targets: [{ ...late, basisActivityId: activityBasis(101) }] })).toThrow('fixed view')
    expect(() => readTierSupport({ ...original, targets: [{ ...late, basisActivityId: activityBasis(120) }], basisActivityId: activityBasis(130) })).toThrow('follow its theoretical basis')
    expect(() => readTierSupport({ ...original, price: { ...original.price!, activityId: activityId(101) } })).toThrow('fixed route or view')
    expect(() => readTierSupport({ ...original, receiptActivityId: activityId(101) })).toThrow('fixed view')
    expect(() => evaluateTierCorrection(original, evidence({ boundaries: [boundary({ crossingSettlementActivityId: activityId(101) })] }))).toThrow('fixed view')
  })

  it('validates the complete real adopted rule even though J does not spend its fixed cost', () => {
    const original = input()
    expect(evaluateTierCorrection({ ...original, price: { ...original.price!, fixedCost: 99 } }, evidence()).amount)
      .toBe(evaluateTierCorrection(original, evidence()).amount)
    expect(() => readTierSupport({ ...original, price: { ...original.price!, fixedCost: -1 } })).toThrow('nonnegative per-token')
    expect(() => readTierSupport({ ...original, price: { ...original.price!, tiers: [original.price!.tiers[0]!, { ...original.price!.tiers[1]!, tierOrdinal: 2 }] } })).toThrow('consecutive ordinals')
  })

  it('keeps the same task context while a later economic capture follows maintenance calls', () => {
    // The decision/repair calls settle after context m=101. They do not advance foreground price ordinals.
    const old = evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview() }))
    const later = evaluateTierCorrection(input({ basisActivityId: activityBasis(200) }), evidence({ boundaries: [],
      preview: preview({ priorOrdinal: counter(200, true, 9, 90) }) }))
    expect(later).toEqual(old)
    expect(later.terms[0]).toMatchObject({ previewMeasurementActivityId: activityId(101), inputTokens: 135_000, priorEvidenceCalls: 9 })
    expect(() => evaluateTierCorrection(input({ basisActivityId: activityBasis(200) }), evidence({ boundaries: [],
      preview: preview({ priorOrdinal: counter(100, true, 9, 90) }) }))).toThrow('endpoint')
  })

  it('rejects future content sources and future economic sources without replacing the task measurement', () => {
    const fixed = input({ basisActivityId: activityBasis(200) })
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [], preview: preview({ contextBasisActivityId: activityBasis(201) }) }))).toThrow('future basis')
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [], preview: preview({ contextMeasurementActivityId: activityId(100) }) }))).toThrow('original content')
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [], preview: preview({ previousForegroundActivityId: activityId(201) }) }))).toThrow('fixed view')
    expect(() => readTierSupport({ ...fixed, price: { ...fixed.price!, activityId: activityId(201) } })).toThrow('fixed route or view')
    expect(() => readTierSupport({ ...fixed, receiptActivityId: activityId(201) })).toThrow('fixed view')
  })

  it.each([1_000, 999])('rejects a claimed first hot upcross whose prior input already reached the threshold (G=%s)', normalMissTokens => {
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ normalMissTokens })] })))
      .toThrow('already reached its threshold')
  })

  it.each([60, 59])('rejects a local output measurement that does not follow its end (m=%s)', measurementActivityId => {
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ output: {
      measurementActivityId: activityId(measurementActivityId), dependsOnActivityId: activityId(60), reasoningTokens: 600, visibleOutputTokens: 400,
    } })] }))).toThrow('must follow its call end')
  })

  it.each([
    { inputTokens: 201_000, normalMissTokens: 111_000 },
    { normalMissTokens: 109_000 },
    { hotReferenceInputHash: 'another-reference' },
    { supportStatus: 'unknown' as const, normalMissTokens: null },
  ])('rejects conflicting hot vectors for one real end across thresholds %j', patch => {
    const fixed = input({ beforeTokens: 200_000, afterTokens: 80_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 100_000, 2), tier(2, 128_000, 3)] },
      targets: [{ ...input().targets[0]!, reclaimableTokens: 130_000 }] })
    const row = boundary({ inputTokens: 200_000, normalMissTokens: 110_000 })
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [row, { ...row, tierOrdinal: 2, ...patch }] })))
      .toThrow('conflicting hot boundary vectors')
  })

  it('uses a provided local output only for the same end across multiple thresholds', () => {
    const fixed = input({ beforeTokens: 200_000, afterTokens: 80_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 100_000, 2), tier(2, 128_000, 3, 4e-6)] },
      targets: [{ ...input().targets[0]!, reclaimableTokens: 130_000 }] })
    const row = boundary({ inputTokens: 200_000, normalMissTokens: 110_000 })
    const output = { measurementActivityId: activityId(80), dependsOnActivityId: activityId(60), reasoningTokens: 600, visibleOutputTokens: 400 }
    const got = evaluateTierCorrection(fixed, evidence({ boundaries: [{ ...row, output }, { ...row, tierOrdinal: 2 }] }))
    expect(got.status).toBe('approximate')
    expect(got.terms.map(term => term.outputMeasurementActivityId)).toEqual([80, 80])
    expect(got.amount).toBeCloseTo(19.056, 12)
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [{ ...row, output },
      { ...row, tierOrdinal: 2, output: { ...output, reasoningTokens: 601, visibleOutputTokens: 399 } }] })))
      .toThrow('conflicting source or components')
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [{ ...row, output },
      { ...row, tierOrdinal: 2, output: { ...output, measurementActivityId: activityId(81) } }] })))
      .toThrow('conflicting local output measurements')
  })

  it('rejects one output measurement attributed to different real ends', () => {
    const fixed = input({ beforeTokens: 200_000, afterTokens: 80_000,
      price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 100_000, 2), tier(2, 128_000, 3)] },
      targets: [{ ...input().targets[0]!, reclaimableTokens: 130_000 }] })
    const output = { measurementActivityId: activityId(90), dependsOnActivityId: activityId(60), reasoningTokens: 600, visibleOutputTokens: 400 }
    expect(() => evaluateTierCorrection(fixed, evidence({ boundaries: [boundary({ inputTokens: 110_000,
      normalMissTokens: 20_000, output }), boundary({ crossingSettlementActivityId: activityId(80),
      tierOrdinal: 2, normalMissTokens: 19_000, priorOrdinal: counter(80, false, 9, 60),
      output: { ...output, dependsOnActivityId: activityId(80) } })] })))
      .toThrow('conflicting source or components')
  })

  it('distinguishes an applicable known zero from no supported boundary', () => {
    const flat = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1), tier(1, 128_000, 1)] } })
    const zero = evaluateTierCorrection(flat, evidence())
    expect(zero).toMatchObject({ status: 'approximate', amount: 0, knownSubtotal: 0 })
    expect(zero.terms[0]!.termStatus).toBe('known')
    expect(evaluateTierCorrection(flat, evidence({ boundaries: [] }))).toMatchObject({ status: 'not-applicable', amount: null })
  })

  it('does not require irrelevant counter reads when the current plan crosses no price threshold', () => {
    const facts = evidence({ supportOrdinal: null, boundaries: [] })
    expect(evaluateTierCorrection(input({ afterTokens: 128_000 }), facts)).toMatchObject({ status: 'not-applicable', amount: null })
    expect(evaluateTierCorrection(input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 1)] } }), facts))
      .toMatchObject({ status: 'not-applicable', amount: null })
  })

  it('never mutates caller facts or lets later caller edits change already returned evidence', () => {
    const fixed = structuredClone(input()), facts = structuredClone(evidence()), saved = structuredClone({ fixed, facts })
    const got = evaluateTierCorrection(fixed, facts)
    expect({ fixed, facts }).toEqual(saved)
    Object.assign(facts.boundaries[0]!, { inputTokens: 999_999, normalMissTokens: null })
    Object.assign(fixed.targets[0]!, { reclaimableTokens: 0 })
    expect(got.terms[0]!.inputTokens).toBe(129_000)
    expect(got.support!.reclaimableTokens).toBe(20_000)
    expect(got.amount).toBeCloseTo(1.104072, 12)
    expect(Object.isFrozen(got)).toBe(true)
    expect(Object.isFrozen(got.terms[0])).toBe(true)
    expect(Object.isFrozen(got.support!.tierOrdinals)).toBe(true)
  })

  it.each([{ routeId: routeId(2) }, { priceActivityId: activityId(3) }, { boundActivityId: activityBasis(9) }, { inclusive: false }])(
    'rejects a support predecessor with the wrong query identity %j', patch => {
      expect(() => evaluateTierCorrection(input(), evidence({ supportOrdinal: { ...counter(10, true, 0), ...patch } })))
        .toThrow('wrong route, price or endpoint')
    })

  it('rejects imaginary empty ordinals and contradictory predecessor sources', () => {
    expect(() => evaluateTierCorrection(input(), evidence({ supportOrdinal: counter(10, true, 2, null) })))
      .toThrow('empty predecessor')
    expect(() => evaluateTierCorrection(input(), evidence({ supportOrdinal: counter(10, true, 8, 10) })))
      .toThrow('Ordinal progress')
    expect(() => evaluateTierCorrection(input(), evidence({ supportOrdinal: counter(10, true, 9, 10) })))
      .toThrow('precedes its support')
  })

  it.each([NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid original x %s', value => {
    const fixed = input({ targets: [{ blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: value }] })
    expect(() => readTierSupport(fixed)).toThrow('original reclaimable')
  })

  it('rejects unsafe reduction sums, weighted tokens, output sums and finite-price overflow', () => {
    const a = { blockNumber: blockNumber(1), measurementActivityId: activityId(20), basisActivityId: activityBasis(10), reclaimableTokens: Number.MAX_SAFE_INTEGER }
    expect(() => readTierSupport(input({ targets: [a, { ...a, blockNumber: blockNumber(2), measurementActivityId: activityId(21) }] })))
      .toThrow('Unsafe original reduction')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({
      priorOrdinal: counter(60, false, Number.MAX_SAFE_INTEGER, 50),
    })] }))).toThrow('Unsafe weighted tokens')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ output: {
      measurementActivityId: activityId(80), dependsOnActivityId: activityId(60), reasoningTokens: Number.MAX_SAFE_INTEGER, visibleOutputTokens: 1,
    } })] }))).toThrow('Unsafe local output')
    const huge = input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 0),
      { tierOrdinal: 1, lowerBoundTokens: 128_000, hitPrice: 1e308, missPrice: 1e308, outputPrice: 2e-6 }] } })
    expect(() => evaluateTierCorrection(huge, evidence())).toThrow('boundary amount')
  })

  it('rejects invalid samples, price rules and claimed hot comparison facts', () => {
    const a = input().targets[0]!
    expect(() => readTierSupport(input({ targets: [a, a] }))).toThrow('Repeated target')
    expect(() => readTierSupport(input({ targets: [{ ...a, basisActivityId: activityBasis(101) }] }))).toThrow('fixed view')
    expect(() => readTierSupport(input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 1, 1)] } }))).toThrow('zero')
    expect(() => readTierSupport(input({ price: { activityId: activityId(2), routeId: routeId(1), fixedCost: 0, tiers: [tier(0, 0, 2), tier(1, 0, 1)] } }))).toThrow('increasing lower bounds')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ normalMissTokens: null })] }))).toThrow('comparison evidence')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ supportStatus: 'unknown' })] }))).toThrow('unavailable hot evidence')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [boundary({ normalMissTokens: 200_000 })] }))).toThrow('exceed the full input')
    expect(() => evaluateTierCorrection(input(), evidence({ boundaries: [], preview: preview({ normalMissTokens: 7_999 }) }))).toThrow('hot growth')
  })
})
