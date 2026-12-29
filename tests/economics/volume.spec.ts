import { describe, expect, it } from 'vitest'
import { activityId } from '../../src/storage/primitives.js'
import { knownAmount, notApplicableAmount, unknownAmount } from '../../src/economics/amount.js'
import { nextRepresentationReduction, validatePreparationVolume, sampleVolumeTokens, unpreparedWaitingWeight } from '../../src/economics/volume.js'
import { combineEconomicAmounts, decisionThreshold, exceedsDecisionThreshold } from '../../src/economics/comparison.js'
import { sample, statistics, unprepared } from './fixtures.js'

describe('fixed raw-hidden volume and unknown waiting', () => {
  it('preserves signed volume and next-tier x while only unprepared waiting is clamped', () => {
    const value = unprepared({ rawContextTokens: 499, hiddenContextTokens: 500 })
    expect(sampleVolumeTokens(value)).toBe(-1)
    expect(unpreparedWaitingWeight(value)).toBe(0)
    const prepared = sample({ rawContextTokens: 900, reducedContextTokens: 1_000, minimalContextTokens: 850, hiddenContextTokens: 800 })
    expect(nextRepresentationReduction(prepared)).toBe(-100)
    expect(nextRepresentationReduction({ ...prepared, sourceRepresentation: 'reduced' })).toBe(150)
    expect(nextRepresentationReduction({ ...prepared, sourceRepresentation: 'minimal' })).toBe(50)
    expect(sampleVolumeTokens(prepared)).toBe(100)
  })

  it('requires complete samples, source order and visible candidate representation', () => {
    expect(() => sampleVolumeTokens(sample({ minimalContextTokens: null }))).toThrow()
    expect(() => sampleVolumeTokens(sample({ contextMeasurementActivityId: activityId(121) }))).toThrow()
    expect(() => unpreparedWaitingWeight(sample())).toThrow()
    expect(() => nextRepresentationReduction(unprepared())).toThrow()
    expect(() => nextRepresentationReduction(sample({ sourceRepresentation: 'hidden' }))).toThrow()
  })
})

describe('independent preparation and decision inputs', () => {
  it('validates signed pending aggregates without treating missing observations as zero', () => {
    const stats = statistics()
    expect(() => validatePreparationVolume(stats, { pendingTokens: -10, pendingMeasurements: 1 })).not.toThrow()
    expect(() => validatePreparationVolume(statistics({ summarizedBlocks: 4 }), { pendingTokens: 0, pendingMeasurements: 0 })).toThrow()
    expect(() => validatePreparationVolume(stats, { pendingTokens: 70_000, pendingMeasurements: 3 })).toThrow()
    expect(() => validatePreparationVolume(statistics({ summarizedBlocks: stats.sealedBlocks }), { pendingTokens: 1, pendingMeasurements: 0 })).toThrow()
  })

  it('reports exactly the policy operands, including lower bounds and the configured tolerance', () => {
    const { Hmin } = combineEconomicAmounts({
      Hkv: knownAmount(11), Bnow: knownAmount(3), Hu: knownAmount(1000),
      J: { status: 'omitted-positive', amount: null, knownSubtotal: 2 }, Hquality: unknownAmount(25),
    })
    expect(decisionThreshold(Hmin, knownAmount(20), 0.2)).toEqual({ benefit: 16, threshold: 16, exceeded: false })
    expect(decisionThreshold(unknownAmount(25), knownAmount(20), 0.25)).toEqual({ benefit: null, threshold: 15, exceeded: false })
  })

  it('compares only the strict lower threshold, including free and unknown setup costs', () => {
    const decide = (h: number, cost: number) => exceedsDecisionThreshold(knownAmount(h), knownAmount(cost), 0.1)
    expect(decide(90, 100)).toBe(false)
    expect(decide(91, 100)).toBe(true)
    expect(decide(0, 0)).toBe(false)
    expect(decide(1, 0)).toBe(true)
    expect(decide(1, Number.MAX_VALUE)).toBe(false)
    expect(exceedsDecisionThreshold(unknownAmount(100), knownAmount(1), 0.1)).toBe(false)
    expect(exceedsDecisionThreshold(knownAmount(100), unknownAmount(1), 0.1)).toBe(false)
    expect(exceedsDecisionThreshold(knownAmount(100), notApplicableAmount(), 0.1)).toBe(false)
    expect(() => decide(100,-1)).toThrow()
    expect(() => exceedsDecisionThreshold(knownAmount(100), unknownAmount(-1), 0.1)).toThrow('known subtotal must be nonnegative')
  })
})
