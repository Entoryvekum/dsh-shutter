import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, blockNumber, routeId } from '../src/storage/primitives.js'
import { evaluateTierCorrection } from '../src/economics/tier-correction.js'
import type {
  TierBoundaryEvidence,
  TierCorrectionEvidence,
  TierCorrectionInput,
  TierOrdinalPredecessor,
} from '../src/economics/tier-correction.js'

function fixed(): TierCorrectionInput {
  return {
    basisActivityId: activityBasis(100),
    routeId: routeId(1),
    enrollmentActivityId: activityId(1),
    receiptActivityId: null,
    price: {
      activityId: activityId(2),
      routeId: routeId(1),
      fixedCost: 0,
      tiers: [0, 1, 2].map(tierOrdinal => ({
        tierOrdinal,
        lowerBoundTokens: tierOrdinal * 100_000,
        hitPrice: (tierOrdinal + 1) * 1e-6,
        missPrice: (tierOrdinal + 1) * 10e-6,
        outputPrice: 1e-6,
      })),
    },
    targets: [{
      blockNumber: blockNumber(1),
      measurementActivityId: activityId(20),
      basisActivityId: activityBasis(10),
      reclaimableTokens: 160_000,
    }],
    beforeTokens: 220_000,
    afterTokens: 80_000,
  }
}

function predecessor(bound: number, count: number, end: number | null): TierOrdinalPredecessor {
  return {
    routeId: routeId(1),
    priceActivityId: activityId(2),
    boundActivityId: activityBasis(bound),
    inclusive: bound === 10,
    settlementActivityId: end === null ? null : activityId(end),
    ordinal: count,
  }
}

function crossing(tierOrdinal: number, end = 60): TierBoundaryEvidence {
  return {
    routeId: routeId(1),
    priceActivityId: activityId(2),
    resetActivityId: activityId(1),
    tierOrdinal,
    crossingSettlementActivityId: activityId(end),
    inputTokens: 220_000,
    normalMissTokens: 140_000,
    hotReferenceInputHash: 'same-original-call',
    supportStatus: 'hot-append',
    priorOrdinal: predecessor(end, 8, 50),
    output: null,
  }
}

function facts(boundaries: readonly TierBoundaryEvidence[]): TierCorrectionEvidence {
  return {
    supportOrdinal: predecessor(10, 0, null),
    boundaries,
    preview: null,
    unclassified: [],
  }
}

describe('tier evidence phase boundaries', () => {
  it('filters foreign rows only after checking their integer identity without reading their body', () => {
    const foreign = {
      ...crossing(1),
      routeId: routeId(2),
      get crossingSettlementActivityId(): never { throw new Error('foreign boundary body') },
    }
    const unclassified = {
      routeId: routeId(2),
      priceActivityId: activityId(2),
      resetActivityId: activityId(1),
      tierOrdinal: 1,
      get sourceSettlementActivityId(): never { throw new Error('foreign settlement body') },
    }
    expect(evaluateTierCorrection(fixed(), {
      ...facts([foreign]), unclassified: [unclassified],
    }).status).toBe('not-applicable')
    foreign.tierOrdinal = -1
    expect(() => evaluateTierCorrection(fixed(), facts([foreign])))
      .toThrow(new TypeError('Invalid boundary tier'))
    unclassified.tierOrdinal = -1
    expect(() => evaluateTierCorrection(fixed(), {
      ...facts([]), unclassified: [unclassified],
    })).toThrow(new TypeError('Invalid unclassified tier'))
  })

  it('validates a matching boundary outside current support before later evidence', () => {
    const input = { ...fixed(), afterTokens: 150_000 }
    const unsupported = { ...crossing(1), normalMissTokens: null }
    const evidence = facts([unsupported])
    Object.defineProperty(evidence, 'preview', {
      get(): never { throw new Error('preview was reached') },
    })
    expect(() => evaluateTierCorrection(input, evidence))
      .toThrow('Hot append lacks its comparison evidence')
  })

  it('shares query witnesses across distinct thresholds crossed by the same call', () => {
    const first = crossing(1)
    const second = { ...crossing(2), priorOrdinal: predecessor(60, 9, 50) }
    expect(() => evaluateTierCorrection(fixed(), facts([first, second])))
      .toThrow('Conflicting ordinal predecessor reads')
  })

  it('shares settlement ordinal identity across different query endpoints', () => {
    const first = crossing(1)
    const second = { ...crossing(2, 80), priorOrdinal: predecessor(80, 9, 50) }
    expect(() => evaluateTierCorrection(fixed(), facts([first, second])))
      .toThrow('A settlement changed its price ordinal')
  })
})
