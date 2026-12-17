import { describe, expect, it } from 'vitest'
import { activityBasis, activityId, blockNumber, routeId } from '../../src/storage/primitives.js'
import type { EconomicInterval, SettlementEvidence } from '../../src/storage/accounting/economic-model.js'
import { readSelectedWaitingAmounts, readWaitingAmounts } from '../../src/economics/history.js'
import type { GroupedWaitingInput } from '../../src/economics/history.js'
import { interval, predecessor, price, sample, selectedGroups, settlements, tail, unprepared } from './fixtures.js'

function grouped(overrides: Partial<GroupedWaitingInput> = {}): GroupedWaitingInput {
  return { basisActivityId: activityBasis(100), prices: [price()], groups: [tail()], intervals: [], exceptions: [], ...overrides }
}

function exception(event = 90, overrides: Partial<SettlementEvidence> = {}): SettlementEvidence {
  return { eventActivityId: activityId(event), routeId: routeId(1), priceActivityId: null, tierOrdinal: null,
    routeEvidenceOrdinal: 1, priceEvidenceOrdinal: null, groupEvidenceOrdinal: null, ...overrides }
}

describe('grouped original-price waiting amounts', () => {
  it('reads P/V instead of old group Q snapshots and preserves signed contributions across original prices', () => {
    const newer = price({ activityId: activityId(40), tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 2, missPrice: 3, outputPrice: 1 }] })
    const result = readWaitingAmounts(grouped({ prices: [price(), newer], groups: [
      tail(price(), { compressibleTokens: -999, compressibleTokenCalls: 300 }),
      tail(newer, { compressibleTokens: 999, compressibleTokenCalls: -100, unpreparedTokenCalls: 10 }),
    ] }))
    expect(result.Hkv).toEqual({ status: 'known', amount: 300 * 0.25 - 100 * 2, knownSubtotal: -125 })
    expect(result.Hu.amount).toBe(600 * 0.25 + 10 * 2)
  })

  it('keeps proven empty group tails and free prices as known zero', () => {
    expect(readWaitingAmounts(grouped({ groups: [tail(price(), { activityId: null, compressibleTokenCalls: 0, unpreparedTokenCalls: 0 })] })).Hkv).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    const free = price({ tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 1, outputPrice: 1 }] })
    expect(readWaitingAmounts(grouped({ prices: [free], groups: [tail(free)] })).Hkv.amount).toBe(0)
  })

  it('does not enumerate or validate members on the complete O(G) tail path', () => {
    const input = grouped()
    const members = new Proxy<EconomicInterval[]>([], { get() { throw new Error('A complete tail read must not enumerate members') } })
    expect(readWaitingAmounts({ ...input, intervals: members }).Hkv.amount).toBe(75)
  })

  it('rejects missing tails, duplicate groups, future prices and incomplete original sources', () => {
    expect(() => readWaitingAmounts(grouped({ groups: [] }))).toThrow('Missing adopted waiting group')
    expect(() => readWaitingAmounts(grouped({ groups: [tail(), tail()] }))).toThrow('Repeated waiting group')
    expect(() => readWaitingAmounts(grouped({ prices: [price({ activityId: activityId(101) })] }))).toThrow()
    expect(() => readWaitingAmounts(grouped({ groups: [tail(price(), { priceActivityId: activityId(3) })] }))).toThrow('Original price source')
    expect(() => readWaitingAmounts(grouped({ groups: [tail(price(), { activityId: null })] }))).toThrow('Empty group tail')
    expect(() => readWaitingAmounts(grouped({ groups: [tail(price(), { unpreparedTokenCalls: -1 })] }))).toThrow()
  })
})

describe('missing original-price exception E', () => {
  const positive = interval(sample({ basisActivityId: activityBasis(40), rawContextTokens: 1_500, reducedContextTokens: 1_000 }))
  const negative = interval(sample({ activityId: activityId(122), blockNumber: blockNumber(2), basisActivityId: activityBasis(40), rawContextTokens: 500, reducedContextTokens: 1_000 }))

  it('rejudges signed ±500 cancellation for the final subset rather than borrowing the full-set conclusion', () => {
    const input = grouped({ intervals: [positive, negative], exceptions: [exception()] })
    expect(readWaitingAmounts(input).Hkv).toEqual({ status: 'known', amount: 75, knownSubtotal: 75 })
    expect(readWaitingAmounts({ ...input, intervals: [positive] }).Hkv).toEqual({ status: 'unknown', amount: null, knownSubtotal: 75 })
    expect(readWaitingAmounts({ ...input, intervals: [negative] }).Hkv).toEqual({ status: 'unknown', amount: null, knownSubtotal: 75 })
    expect(readWaitingAmounts({ ...input, intervals: [] }).Hkv.amount).toBe(75)
  })

  it('uses strict entry < settlement and independent nonnegative unknown waiting weights', () => {
    const entryAtEnd = interval(sample({ basisActivityId: activityBasis(90), contextMeasurementActivityId: activityId(110), activityId: activityId(130) }))
    expect(readWaitingAmounts(grouped({ intervals: [entryAtEnd], exceptions: [exception()] })).Hkv.status).toBe('known')
    const unknown = interval(unprepared({ basisActivityId: activityBasis(40) }))
    const result = readWaitingAmounts(grouped({ intervals: [unknown], exceptions: [exception()] }))
    expect(result.Hkv.status).toBe('known')
    expect(result.Hu).toEqual({ status: 'unknown', amount: null, knownSubtotal: 150 })
    const negativeVolume = interval(unprepared({ basisActivityId: activityBasis(40), rawContextTokens: 799 }))
    expect(readWaitingAmounts(grouped({ intervals: [negativeVolume], exceptions: [exception()] })).Hu.status).toBe('known')
  })

  it('can price a missing tier only when its complete original rule has one identical hit rate', () => {
    const same = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
      { tierOrdinal: 1, lowerBoundTokens: 100, hitPrice: 0.25, missPrice: 3, outputPrice: 1 },
    ] })
    const source = exception(90, { priceActivityId: same.activityId, priceEvidenceOrdinal: 1 })
    const input = grouped({ prices: [same], groups: [tail(same), tail(same, { tierOrdinal: 1, activityId: null, compressibleTokenCalls: 0, unpreparedTokenCalls: 0 })], intervals: [positive], exceptions: [source] })
    expect(readWaitingAmounts(input).Hkv.amount).toBe(75 + 500 * 0.25)
    const different = { ...same, tiers: [same.tiers[0]!, { ...same.tiers[1]!, hitPrice: 2 }] }
    expect(readWaitingAmounts({ ...input, prices: [different] }).Hkv).toEqual({ status: 'unknown', amount: null, knownSubtotal: 75 })
  })

  it('allows a late accepted sample A>b but never future theoretical, price or settlement evidence', () => {
    expect(positive.sample.activityId).toBeGreaterThan(100)
    expect(readWaitingAmounts(grouped({ intervals: [positive], exceptions: [exception()] })).Hkv.status).toBe('unknown')
    const futureEntry = interval(sample({ basisActivityId: activityBasis(101), contextMeasurementActivityId: activityId(110), activityId: activityId(130) }))
    expect(() => readWaitingAmounts(grouped({ intervals: [futureEntry], exceptions: [exception()] }))).toThrow('future theoretical entry')
    expect(() => readWaitingAmounts(grouped({ intervals: [positive], exceptions: [exception(101)] }))).toThrow('fixed view')
    expect(() => readWaitingAmounts(grouped({ exceptions: [exception(90, { priceActivityId: activityId(101), priceEvidenceOrdinal: 1 })], prices: [price({ activityId: activityId(101) })] }))).toThrow('future adopted price')
  })

  it('does not reclassify corrupted or fabricated billing evidence as unknown', () => {
    expect(() => readWaitingAmounts(grouped({ intervals: [positive], exceptions: [exception(90, { routeEvidenceOrdinal: null })] }))).toThrow('no billing evidence')
    expect(() => readWaitingAmounts(grouped({ exceptions: [exception(90, { priceEvidenceOrdinal: 1 })] }))).toThrow('fabricated price ordinal')
    expect(() => readWaitingAmounts(grouped({ exceptions: [exception(), exception()] }))).toThrow('unique, ordered')
    expect(() => readWaitingAmounts(grouped({ exceptions: [exception(90, { tierOrdinal: 0 })] }))).toThrow('Complete original-tier evidence')
  })
})

describe('original-sample final-subset H', () => {
  it('uses (s,b] across inherited holes and does not expand x for a deeper final model choice', () => {
    const rule = price(), members = [interval(sample({ basisActivityId: activityBasis(50) }))]
    const rows = settlements([20, 50, 51, 99].map(event => ({ event, rule })))
    const input = { basisActivityId: activityBasis(100), prices: [rule], intervals: members, exceptions: [], groups: selectedGroups([rule], members, rows) }
    expect(readSelectedWaitingAmounts(input).Hkv.amount).toBe(2 * 100 * 0.25)
    expect(input.groups[0]!.upper.bound.position).toBe(100) // There is no required activity at this endpoint.
    expect(input.groups[0]!.entries[0]!.lower.bound.position).toBe(50)
    // The sample contains a deeper minimal/hidden delta; the interval still owns only raw->reduced x=100.
    expect(members[0]!.sample.rawContextTokens - members[0]!.sample.hiddenContextTokens).toBe(200)
  })

  it('retains signed x and recomputes the selected support without changing original inputs', () => {
    const rule = price(), members = [interval(sample()), interval(sample({ activityId: activityId(122), blockNumber: blockNumber(2), rawContextTokens: 850 }))]
    const rows = settlements([60, 90, 99].map(event => ({ event, rule })))
    const read = (fixed: EconomicInterval[]) => readSelectedWaitingAmounts({ basisActivityId: activityBasis(100), prices: [rule], intervals: fixed, exceptions: [], groups: selectedGroups([rule], fixed, rows) })
    const first = read(members)
    expect(first.Hkv.amount).toBe(2 * (100 - 50) * 0.25)
    expect(read([members[0]!]).Hkv.amount).toBe(2 * 100 * 0.25)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.Hkv)).toBe(true)
  })

  it('agrees with separately priced actual settlements across routes, tiers, entry endpoints and signed samples', () => {
    const old = price({ tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
      { tierOrdinal: 1, lowerBoundTokens: 128_000, hitPrice: 0.125, missPrice: 0.5, outputPrice: 3 },
    ] }), newer = price({ activityId: activityId(40), routeId: routeId(2), tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 2, missPrice: 3, outputPrice: 1 }] })
    const rows = settlements([
      { event: 20, rule: old }, { event: 45, rule: newer }, { event: 50, rule: old, tier: 1 },
      { event: 60, rule: newer }, { event: 70, rule: old }, { event: 90, rule: old, tier: 1 }, { event: 100, rule: newer },
    ])
    for (const entry of [40, 50, 60, 90]) for (const x of [-50, 0, 100]) {
      const members = [interval(sample({ basisActivityId: activityBasis(entry), contextMeasurementActivityId: activityId(110), activityId: activityId(120), rawContextTokens: 900 + x }))]
      const expected = rows.filter(row => row.eventActivityId > entry && row.eventActivityId <= 100).reduce((total, row) => {
        const original = row.routeId === old.routeId ? old : newer
        return total + x * original.tiers[row.tierOrdinal!]!.hitPrice
      }, 0)
      const result = readSelectedWaitingAmounts({ basisActivityId: activityBasis(100), prices: [old, newer], intervals: members, exceptions: [], groups: selectedGroups([old, newer], members, rows) })
      expect(result.Hkv.amount).toBe(expected)
    }
  })

  it('rejects changed endpoints, missing predecessors, contradictory ordinal identities and overflow', () => {
    const rule = price(), members = [interval(sample())], rows = settlements([60, 90].map(event => ({ event, rule })))
    const base = { basisActivityId: activityBasis(100), prices: [rule], intervals: members, exceptions: [], groups: selectedGroups([rule], members, rows) }
    expect(() => readSelectedWaitingAmounts({ ...base, groups: [{ ...base.groups[0]!, upper: { ...base.groups[0]!.upper, bound: { position: activityBasis(100), comparison: '<' } } }] })).toThrow('inclusive endpoint')
    expect(() => readSelectedWaitingAmounts({ ...base, groups: [{ ...base.groups[0]!, entries: [] }] })).toThrow('Missing selected sample')
    const sameOrdinal = { ...rows[1]!, eventActivityId: activityId(95), groupEvidenceOrdinal: 1, priceEvidenceOrdinal: 1, routeEvidenceOrdinal: 1 }
    expect(() => readSelectedWaitingAmounts({ ...base, groups: [{ ...base.groups[0]!, upper: { ...base.groups[0]!.upper, settlement: sameOrdinal } }] })).toThrow('changed one original ordinal identity')
    const huge = interval(sample({ rawContextTokens: Number.MAX_SAFE_INTEGER, reducedContextTokens: 0 }))
    expect(() => readSelectedWaitingAmounts({ ...base, intervals: [huge], groups: selectedGroups([rule], [huge], rows.slice(0, 1).concat({ ...rows[1]!, groupEvidenceOrdinal: 4, priceEvidenceOrdinal: 4, routeEvidenceOrdinal: 4 })) })).toThrow('Unsafe selected weighted')
    const exited = { ...members[0]!, exitActivityId: activityId(90) }
    expect(() => readSelectedWaitingAmounts({ ...base, intervals: [exited] })).toThrow('already exited')
    expect(predecessor(0, []).settlement).toBeNull()
  })
})
