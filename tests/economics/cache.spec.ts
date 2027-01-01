import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, blockNumber, routeId } from '../../src/storage/primitives.js'
import type { CacheAlternative } from '../../src/storage/accounting/economic-model.js'
import { readCacheEconomics } from '../../src/economics/cache.js'
import type { CacheEconomicsInput, CacheRoute, CacheTarget } from '../../src/economics/cache.js'
import { price, sample, unprepared } from './fixtures.js'

const none: CacheAlternative = { qualification: 'none', referenceInputHash: null, sharedPrefixTokens: 0 }
function reference(c: number | null, qualification: 'observed' | 'uncertain' = 'observed'): CacheAlternative {
  return { qualification, referenceInputHash: c === null ? null : `${qualification}-${c}`, sharedPrefixTokens: c }
}
function target(overrides: Partial<CacheTarget> = {}): CacheTarget {
  return { sample: sample(), targetRepresentation: 'reduced', rangeStart: 200, rangeEnd: 300, ...overrides }
}
function route(overrides: Partial<CacheRoute> = {}): CacheRoute {
  return { routeId: routeId(1), price: price(), referenceStatus: 'observed', alternatives: [reference(600)], ...overrides }
}
function fixed(overrides: Partial<CacheEconomicsInput> = {}): CacheEconomicsInput {
  return { basisActivityId: activityBasis(100), schedulingRouteId: routeId(1), beforeTokens: 1_000,
    afterTokens: 900, rewritePosition: 100, targets: [target()], routes: [route()], ...overrides }
}
function uncertain(alternatives: readonly CacheAlternative[]): CacheRoute {
  return route({ referenceStatus: 'uncertain', alternatives })
}
function nextTarget(number: number, x: number, start: number, end: number): CacheTarget {
  return target({ sample: sample({ activityId: activityId(120 + number), blockNumber: blockNumber(number), rawContextTokens: 900 + x }), rangeStart: start, rangeEnd: end })
}

describe('fixed-source cache costs', () => {
  it('excludes other-route costs under absent scheduling identity, while signed zero benefit alone is provable',()=>{
    const source=fixed({schedulingRouteId:null}),value=readCacheEconomics(source)
    expect(value.Kcache).toEqual({status:'unknown',amount:null,knownSubtotal:0})
    expect(value.Bnow.status).toBe('unknown');expect(value.routes).toEqual([])
    const zero=readCacheEconomics({...source,targets:[target({sample:sample({rawContextTokens:900})})]})
    expect(zero.Bnow).toEqual({status:'known',amount:0,knownSubtotal:0});expect(zero.Kcache.status).toBe('unknown')
    expect(()=>readCacheEconomics({...source,routes:[route({routeId:null as never})]})).toThrow()
  })

  it('uses the original whole source-minus-independent-prefix budget and the current complete rewrite position', () => {
    const got = readCacheEconomics(fixed())
    // Rfixed=1000-100=900, R=min(1000,100+900,600)-100=500. F is charged once.
    expect(got.fixedRebuildTokens).toBe(900)
    expect(got.Kcache).toEqual({ status: 'known', amount: 7 + 500 * 0.75, knownSubtotal: 382 })
    expect(got.Bnow.amount).toBe(0)
    expect(got.routes[0]).toMatchObject({ rebuildTokens: 500, sharedPrefixTokens: 600, intersectionStatus: 'known' })
    expect(got.targets[0]!.classification).toBe('cached')
  })

  it('converts the price premium once while preserving raw prefix geometry and the fixed fee', () => {
    const corrected = price({ tokenCorrection: 1.25, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 2, outputPrice: 3 },
      { tierOrdinal: 1, lowerBoundTokens: 1125, hitPrice: 1, missPrice: 4, outputPrice: 3 },
    ] })
    // 900 * 1.25 is exactly tier 1. Only 51 raw tokens need rebuilding;
    // the full block starts after the hit prefix and saves 101 raw tokens.
    const result = readCacheEconomics(fixed({
      targets: [nextTarget(1, 101, 200, 301)],
      routes: [route({ price: corrected, alternatives: [reference(151)] })],
    }))
    expect(result.routes[0]).toMatchObject({ postTierOrdinal: 1, rebuildTokens: 51, sharedPrefixTokens: 151 })
    expect(result.Kcache.amount).toBe(7 + 51 * 1.25 * 3)
    expect(result.Bnow.amount).toBe(101 * 1.25 * 3)
  })

  it('anchors to actual source order rather than block number, and preserves a signed empty rebuild budget', () => {
    const first = nextTarget(2, 100, 100, 200), later = nextTarget(1, 100, 300, 400)
    const firstWithShortBudget = { ...first, sample: { ...first.sample, prefixContextTokens: 950 } }
    expect(readCacheEconomics(fixed({ targets: [firstWithShortBudget, later] })).fixedRebuildTokens).toBe(50)
    const negative = target({ sample: sample({ prefixContextTokens: 1_001 }) })
    expect(readCacheEconomics(fixed({ targets: [negative] }))).toMatchObject({ fixedRebuildTokens: -1, Kcache: { amount: 7 }, routes: [{ rebuildTokens: 0, intersectionStatus: 'none' }] })
  })

  it('charges only the scheduled route at its post-plan tier even when another route has reusable cache', () => {
    const primary = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 3, outputPrice: 2 },
      { tierOrdinal: 1, lowerBoundTokens: 1_000, hitPrice: 10, missPrice: 20, outputPrice: 2 },
    ] })
    const other = price({ activityId: activityId(40), routeId: routeId(2), fixedCost: 999, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 2, outputPrice: 1 },
      { tierOrdinal: 1, lowerBoundTokens: 800, hitPrice: 2, missPrice: 9, outputPrice: 1 },
    ] })
    const got = readCacheEconomics(fixed({ beforeTokens: 1_400, routes: [
      route({ price: primary, referenceStatus: 'none', alternatives: [none] }),
      route({ routeId: routeId(2), price: other }),
    ] }))
    expect(got.routes.map(value => value.postTierOrdinal)).toEqual([0])
    expect(got.Kcache.amount).toBe(7)
    expect(got.Bnow.amount).toBe(100 * (3 - 1))
  })

  it('does not discard an older long observed reference when a later uncertain intent has a short prefix', () => {
    const got = readCacheEconomics(fixed({ routes: [uncertain([reference(800), reference(50, 'uncertain')])] }))
    expect(got.Kcache).toEqual({ status: 'unknown', amount: null, knownSubtotal: 7 })
    expect(got.routes[0]).toMatchObject({ referenceStatus: 'uncertain', rebuildTokens: null, intersectionStatus: 'unknown' })
    expect(got.routes[0]!.alternatives.map(value => value.sharedPrefixTokens)).toEqual([800, 50])
  })

  it('proves zero route cost from all zero intersections without requesting its irrelevant price', () => {
    const noPrice = route({ routeId: routeId(2), price: null, referenceStatus: 'uncertain', alternatives: [none, reference(50, 'uncertain')] })
    const got = readCacheEconomics(fixed({ routes: [route({ referenceStatus: 'none', alternatives: [none] }), noPrice] }))
    expect(got.Kcache.amount).toBe(7)
    expect(got.routes).toHaveLength(1)
    const primaryMissing = readCacheEconomics(fixed({ routes: [route({ price: null, referenceStatus: 'none', alternatives: [none] })] }))
    expect(primaryMissing.Kcache).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(primaryMissing.Bnow.status).toBe('unknown')
  })

  it('keeps uncertain geometry and classification when a known zero delta makes both amounts known', () => {
    const freePremium = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 2, missPrice: 2, outputPrice: 1 }] })
    const got = readCacheEconomics(fixed({ routes: [uncertain([reference(600), reference(null, 'uncertain')])].map(value => ({ ...value, price: freePremium })) }))
    expect(got.Kcache.amount).toBe(7)
    expect(got.Bnow.amount).toBe(0)
    expect(got.routes[0]).toMatchObject({ referenceStatus: 'uncertain', sharedPrefixTokens: null, rebuildTokens: null, intersectionStatus: 'unknown' })
    expect(got.targets[0]!.classification).toBe('unknown')
    const positiveDifferentR = readCacheEconomics(fixed({ routes: [{ ...uncertain([reference(600), reference(700, 'uncertain')]), price: freePremium }] }))
    expect(positiveDifferentR.routes[0]).toMatchObject({ rebuildTokens: null, intersectionStatus: 'known', cost: { amount: 0 } })
  })

  it('retains zero/positive branch ambiguity even if the last intent and its encoded hash repeat', () => {
    const refs = [reference(600), reference(50, 'uncertain'), reference(50, 'uncertain')]
    const got = readCacheEconomics(fixed({ routes: [uncertain(refs)] }))
    expect(got.routes[0]!.alternatives).toHaveLength(3)
    expect(got.routes[0]!.intersectionStatus).toBe('unknown')
    expect(got.Kcache.status).toBe('unknown')
  })

  it('separates no downgrade from known zero and never constructs missing plan/cache evidence for empty D', () => {
    expect(readCacheEconomics(fixed({ targets: [], routes: [], afterTokens: null, rewritePosition: null }))).toEqual({
      modelRule: 'fixed-source-cache-v1', Kcache: { status: 'not-applicable', amount: null, knownSubtotal: 0 },
      Bnow: { status: 'not-applicable', amount: null, knownSubtotal: 0 }, fixedRebuildTokens: null, routes: [], targets: [],
    })
  })

  it('bounds rebuild arithmetic before adding a huge fixed budget and rejects true currency overflow', () => {
    const maximum = Number.MAX_SAFE_INTEGER
    const hugeTarget = target({ sample: sample({ rawContextTokens: maximum, reducedContextTokens: maximum - 1, prefixContextTokens: 0 }), rangeStart: maximum - 100, rangeEnd: maximum - 90 })
    const unit = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 1, outputPrice: 0 }] })
    const got = readCacheEconomics(fixed({ beforeTokens: maximum, afterTokens: maximum, rewritePosition: maximum - 100, targets: [hugeTarget], routes: [route({ price: unit, alternatives: [reference(maximum)] })] }))
    expect(got.Kcache.amount).toBe(107)
    const overflow = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: Number.MAX_VALUE, outputPrice: 0 }] })
    expect(() => readCacheEconomics(fixed({ routes: [route({ price: overflow })] }))).toThrow('Non-finite')
  })
})

describe('signed uncached benefit and branch evidence', () => {
  it.each([
    { lower: { hitPrice: 0.25, missPrice: 1, outputPrice: 2 }, upper: { hitPrice: 0.125, missPrice: 0.5, outputPrice: 4 } },
    { lower: { hitPrice: 1, missPrice: 3, outputPrice: 2 }, upper: { hitPrice: 2, missPrice: 5, outputPrice: 1 } },
    { lower: { hitPrice: 1, missPrice: 1, outputPrice: 0 }, upper: { hitPrice: 4, missPrice: 4, outputPrice: 8 } },
  ])('agrees with separately priced complete requests after removing their hot and tier terms: %j', ({ lower, upper }) => {
    // In this additive cold suffix example, the block lies after c and its full rewrite starts at p.
    const rule = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, ...lower }, { tierOrdinal: 1, lowerBoundTokens: 950, ...upper }] })
    const got = readCacheEconomics(fixed({ rewritePosition: 700,
      targets: [target({ sample: sample({ prefixContextTokens: 700 }), rangeStart: 700, rangeEnd: 800 })], routes: [route({ price: rule })] }))
    const L0 = 1_000, L1 = 900, c = 600, O = 3
    const beforeBill = upper.hitPrice * c + upper.missPrice * (L0 - c) + upper.outputPrice * O
    const afterBill = lower.hitPrice * c + lower.missPrice * (L1 - c) + lower.outputPrice * O
    const tierTerm = (upper.hitPrice - lower.hitPrice) * L0
      + ((upper.missPrice - upper.hitPrice) - (lower.missPrice - lower.hitPrice)) * (L0 - c)
      + (upper.outputPrice - lower.outputPrice) * O
    expect(got.Bnow.amount).toBeCloseTo(beforeBill - afterBill - tierTerm - lower.hitPrice * (L0 - L1))
    expect(got.Kcache.amount).toBe(7) // c<=p proves zero rebuild independently of the price jump.
  })

  it('classifies exact prefix endpoints and excludes an entire crossing block without splitting its old sample', () => {
    const value = target({ rangeStart: 200, rangeEnd: 300 })
    const at = (c: number) => readCacheEconomics(fixed({ targets: [value], routes: [route({ alternatives: [reference(c)] })] }))
    expect(at(200)).toMatchObject({ Bnow: { amount: 75 }, targets: [{ classification: 'uncached' }] })
    expect(at(300)).toMatchObject({ Bnow: { amount: 0 }, targets: [{ classification: 'cached' }] })
    expect(at(250)).toMatchObject({ Bnow: { amount: 0 }, targets: [{ classification: 'excluded-boundary' }] })
    const negative = nextTarget(1, -100, 200, 300), positive = nextTarget(2, 100, 400, 500)
    expect(readCacheEconomics(fixed({ targets: [negative, positive], routes: [route({ alternatives: [reference(250)] })] })).Bnow.amount).toBe(75)
    // Excluding the negative crossing contribution raises this model estimate; it is not a conservatism proof.
    expect(readCacheEconomics(fixed({ targets: [negative, positive], routes: [route({ alternatives: [reference(0)] })] })).Bnow.amount).toBe(0)
  })

  it('uses the actual deeper choice for B while the original next-tier x is left unchanged', () => {
    const choice = target({ targetRepresentation: 'hidden' })
    const got = readCacheEconomics(fixed({ targets: [choice], routes: [route({ referenceStatus: 'none', alternatives: [none] })] }))
    expect(got.Bnow.amount).toBe((1_000 - 800) * 0.75)
    expect(choice.sample.rawContextTokens - choice.sample.reducedContextTokens!).toBe(100)
    const negative = nextTarget(1, -50, 200, 300)
    expect(readCacheEconomics(fixed({ targets: [negative], routes: [route({ alternatives: [reference(0)] })] })).Bnow.amount).toBe(-37.5)
  })

  it('accepts one branch-invariant signed amount even when per-block classifications differ and K is unknown', () => {
    const targets = [nextTarget(1, 100, 100, 200), nextTarget(2, -100, 300, 400), nextTarget(3, 200, 600, 700)]
    const got = readCacheEconomics(fixed({ targets, routes: [uncertain([reference(0), reference(500, 'uncertain')])] }))
    expect(got.Bnow).toEqual({ status: 'known', amount: 150, knownSubtotal: 150 })
    expect(got.Kcache.status).toBe('unknown')
    expect(got.targets.map(value => value.classification)).toEqual(['unknown', 'unknown', 'uncached'])
  })

  it('can know K while B remains unknown because a fixed budget saturates before a later target', () => {
    const anchor = nextTarget(1, 0, 100, 200)
    const targets = [{ ...anchor, sample: { ...anchor.sample, prefixContextTokens: 850 } }, nextTarget(2, 100, 450, 480)]
    const got = readCacheEconomics(fixed({ targets, routes: [uncertain([reference(400), reference(500, 'uncertain')])] }))
    expect(got.fixedRebuildTokens).toBe(50)
    expect(got.Kcache.amount).toBe(7 + 50 * 0.75)
    expect(got.Bnow).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
  })

  it('proves unknown-c signed cancellation only at the same start, including both c endpoints', () => {
    const targets = [nextTarget(1, 1, 200, 201), nextTarget(2, -1, 200, 201)]
    const unknown = uncertain([reference(0), reference(null, 'uncertain')])
    const got = readCacheEconomics(fixed({ targets, routes: [unknown] }))
    expect(got.Bnow.amount).toBe(0)
    expect(got.targets.map(value => value.classification)).toEqual(['unknown', 'unknown'])
    for (const c of [0, 200, 201, 1_000]) expect(readCacheEconomics(fixed({ targets, routes: [route({ alternatives: [reference(c)] })] })).Bnow.amount).toBe(0)
    const changed = [targets[0]!, { ...targets[1]!, rangeStart: 400, rangeEnd: 401 }]
    expect(readCacheEconomics(fixed({ targets: changed, routes: [unknown] })).Bnow.status).toBe('unknown')
    expect(readCacheEconomics(fixed({ targets: changed, routes: [route({ alternatives: [reference(201)] })] })).Bnow.amount).toBe(-0.75)
  })

  it('proves B zero independently of a missing primary price only when every possible branch factor is zero', () => {
    const sameStart = [nextTarget(1, 1, 200, 201), nextTarget(2, -1, 200, 201)]
    const missing = { ...uncertain([none, reference(null, 'uncertain')]), price: null }
    const got = readCacheEconomics(fixed({ targets: sameStart, routes: [missing] }))
    expect(got.Bnow.amount).toBe(0)
    expect(got.Kcache).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(readCacheEconomics(fixed({ routes: [missing] })).Bnow.status).toBe('unknown')
  })

  it('returns detached evidence that later source mutations cannot revise', () => {
    const source = fixed(), got = readCacheEconomics(source)
    Object.assign(source.routes[0]!.alternatives[0]!, { sharedPrefixTokens: 0 })
    Object.assign(source.targets[0]!, { rangeStart: 0 })
    expect(got.routes[0]!.alternatives[0]!.sharedPrefixTokens).toBe(600)
    expect(got.targets[0]!.rangeStart).toBe(200)
    expect(Object.isFrozen(got.routes[0]!.alternatives[0])).toBe(true)
    expect(Object.isFrozen(got.targets[0])).toBe(true)
  })
})

describe('cache source contract damage', () => {
  it('rejects absent plans, malformed ranges, duplicate members and nongenuine downgrades', () => {
    expect(() => readCacheEconomics(fixed({ afterTokens: null }))).toThrow('measured plan')
    expect(() => readCacheEconomics(fixed({ rewritePosition: 901 }))).toThrow('complete inputs')
    expect(() => readCacheEconomics(fixed({ targets: [target(), target()] }))).toThrow('one legal original')
    expect(() => readCacheEconomics(fixed({ targets: [target({ sample: unprepared() })] }))).toThrow('prepared sample')
    expect(() => readCacheEconomics(fixed({ targets: [target({ targetRepresentation: 'raw' })] }))).toThrow('strictly downgrade')
    expect(() => readCacheEconomics(fixed({ targets: [nextTarget(2, 100, 400, 500), nextTarget(1, 100, 200, 300)] }))).toThrow('fixed input order')
    expect(() => readCacheEconomics(fixed({ targets: [target({ rangeEnd: 1_001 })] }))).toThrow('complete encoding')
    expect(() => readCacheEconomics(fixed({ targets: [target({ sample: sample({ basisActivityId: activityBasis(101), contextMeasurementActivityId: activityId(110), activityId: activityId(130) }) })] }))).toThrow('legal original')
  })

  it('rejects empty/contradictory potential sets and wrong source identity instead of manufacturing none', () => {
    expect(() => readCacheEconomics(fixed({ routes: [route({ alternatives: [] })] }))).toThrow('empty set')
    expect(() => readCacheEconomics(fixed({ routes: [route({ referenceStatus: 'none', alternatives: [{ ...none, sharedPrefixTokens: -0 }] })] }))).toThrow('no-reference shared prefix')
    expect(() => readCacheEconomics(fixed({ routes: [route({ referenceStatus: 'none' })] }))).toThrow('other potential')
    expect(() => readCacheEconomics(fixed({ routes: [route({ alternatives: [reference(null)] })] }))).toThrow('Observed reference')
    expect(() => readCacheEconomics(fixed({ routes: [uncertain([reference(600), none, reference(500, 'uncertain')])] }))).toThrow('No-reference alternative')
    expect(() => readCacheEconomics(fixed({ routes: [uncertain([reference(null, 'uncertain')])] }))).toThrow('anchor')
    expect(() => readCacheEconomics(fixed({ routes: [uncertain([none, { qualification: 'uncertain', referenceInputHash: 'opaque', sharedPrefixTokens: null }])] }))).toThrow('partial identity')
    expect(() => readCacheEconomics(fixed({ routes: [route({ alternatives: [reference(1_001)] })] }))).toThrow('exceeds the fixed input')
    expect(() => readCacheEconomics(fixed({ routes: [] }))).toThrow('Scheduling route is missing')
    expect(() => readCacheEconomics(fixed({ routes: [route(), route()] }))).toThrow('Repeated relevant')
    expect(() => readCacheEconomics(fixed({ routes: [route({ price: price({ activityId: activityId(101) }) })] }))).toThrow('fixed view')
    expect(() => readCacheEconomics(fixed({ routes: [route({ price: price({ routeId: routeId(2) }) })] }))).toThrow('route or fixed view')
  })
})

it('uses the signed decision-context reduction only for uncached minimal to distilled', () => {
  const minimal = sample({ sourceRepresentation: 'minimal' })
  const proposed = target({ sample: minimal, targetRepresentation: 'distilled' })
  const cold = route({ alternatives: [reference(200)] })
  for (const reduction of [-27, 0, 31]) {
    const targets = [{ ...proposed, distilledReduction: reduction }]
    expect(readCacheEconomics(fixed({ targets, routes: [cold] })).Bnow.amount).toBe(0.75 * reduction)
    expect(readCacheEconomics(fixed({ targets })).Bnow.amount).toBe(0)
  }
  expect(() => readCacheEconomics(fixed({ targets: [proposed] }))).toThrow(/decision-context/)
  expect(() => readCacheEconomics(fixed({ targets: [{...proposed, sample:sample(), distilledReduction:30}] }))).toThrow()
  expect(() => readCacheEconomics(fixed({ targets: [target({distilledReduction:30})] }))).toThrow()
  const adopted = sample({ sourceRepresentation:'distilled', distilledContextTokens: 807 })
  const hidden = target({ sample: adopted, targetRepresentation:'hidden' })
  expect(readCacheEconomics(fixed({ targets:[hidden], routes:[cold] })).Bnow.amount).toBe(7 * 0.75)
})
