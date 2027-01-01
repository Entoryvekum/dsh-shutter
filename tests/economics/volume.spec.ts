import { describe, expect, it } from 'vitest'
import { activityId } from '../../src/storage/primitives.js'
import { knownAmount, notApplicableAmount, unknownAmount } from '../../src/economics/amount.js'
import { nextRepresentationReduction, validatePreparationVolume, sampleVolumeTokens } from '../../src/economics/volume.js'
import { combineEconomicAmounts, decisionThreshold } from '../../src/economics/comparison.js'
import { sample, statistics, unprepared } from './fixtures.js'

describe('fixed raw-hidden volume', () => {
  it('preserves signed volume and next-tier x', () => {
    const value = unprepared({ rawContextTokens: 499, hiddenContextTokens: 500 })
    expect(sampleVolumeTokens(value)).toBe(-1)
    const prepared = sample({ rawContextTokens: 900, reducedContextTokens: 1_000, minimalContextTokens: 850, hiddenContextTokens: 800 })
    expect(nextRepresentationReduction(prepared)).toBe(-100)
    expect(nextRepresentationReduction({ ...prepared, sourceRepresentation: 'reduced' })).toBe(150)
    expect(nextRepresentationReduction({ ...prepared, sourceRepresentation: 'minimal' })).toBe(50)
    expect(sampleVolumeTokens(prepared)).toBe(100)
  })

  it('requires complete samples, source order and visible candidate representation', () => {
    expect(() => sampleVolumeTokens(sample({ minimalContextTokens: null }))).toThrow()
    expect(() => sampleVolumeTokens(sample({ contextMeasurementActivityId: activityId(121) }))).toThrow()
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
    const { H } = combineEconomicAmounts({
      Hkv: knownAmount(11), Bnow: knownAmount(3),
      J: { status: 'omitted-positive', amount: null, knownSubtotal: 2 }, Hquality: unknownAmount(25),
    })
    expect(decisionThreshold(H, knownAmount(16), false, 0.2)).toEqual({ benefit: 16, threshold: 16, exceeded: false })
    expect(decisionThreshold(unknownAmount(25), knownAmount(20), true, 0.25)).toEqual({ benefit: null, threshold: 25, exceeded: false })
  })

  it.each([false, true])('uses strict admission, including free and unknown K (retry %s)', retry => {
    const decide = (h: number, cost: number) => decisionThreshold(knownAmount(h), knownAmount(cost), retry, 0.1)
    const limit = retry ? 88 : 80
    expect(decide(limit,80)).toEqual({benefit:limit,threshold:limit,exceeded:false})
    expect(decide(limit+1,80).exceeded).toBe(true)
    expect(decide(81,80).exceeded).toBe(!retry)
    expect(decide(0,0).exceeded).toBe(false)
    expect(decide(1,0).exceeded).toBe(true)
    expect(decisionThreshold(knownAmount(100), unknownAmount(1),retry,0.1).exceeded).toBe(false)
    expect(decisionThreshold(knownAmount(100), notApplicableAmount(),retry,0.1).exceeded).toBe(false)
    expect(() => decide(100,-1)).toThrow()
    expect(() => decisionThreshold(knownAmount(100), unknownAmount(-1),retry,0.1)).toThrow('known subtotal must be nonnegative')
    expect(() => decisionThreshold(knownAmount(100), knownAmount(10),retry,-1)).toThrow()
  })
})
