import { expect, it } from 'vitest'
import { evaluateTierCorrection } from '../../src/economics/tier-correction.js'
import { readCacheEconomics, type CacheRoute } from '../../src/economics/cache.js'
import { readSelectedWaitingAmounts } from '../../src/economics/history.js'
import { activityBasis, activityId, blockNumber, routeId } from '../../src/storage/primitives.js'
import { generator } from '../economic-reference.js'
import { interval, price, sample, selectedGroups, settlements, unprepared } from './fixtures.js'

const seeds = [1103, 5147, 8251, 27183]
const rules = [1, 2, 1].map((route, index) =>
  price({
    activityId: activityId(index + 2),
    routeId: routeId(route),
    fixedCost: 7 + index,
    tiers: [0, 600].map((lowerBoundTokens, tierOrdinal) => ({
      lowerBoundTokens,
      tierOrdinal,
      hitPrice: (index + tierOrdinal + 1) / 4,
      missPrice: 2 + 2 * index + tierOrdinal,
      outputPrice: 3,
    })),
  }),
)

it.each(seeds)(
  'prices selected waiting by replaying individual historical settlements (seed %i)',
  (seed) => {
    const random = generator(seed)
    for (let trial = 0; trial < 24; trial++) {
      // Route 1 changes tariffs halfway through. The two rules have independent counters.
      const calls = Array.from({ length: 48 }, (_, i) => ({
        event: 10 + 2 * i,
        rule: rules[random(2) ? 1 : i < 24 ? 0 : 2]!,
        tier: random(2),
      }))
      const rows = settlements(calls)
      const blocks = Array.from({ length: 12 }, (_, index) => {
        const entry = 10 + random(80)
        const saving = random(101) - 35
        const prepared = random(3) !== 0
        const fields = {
          blockNumber: blockNumber(index + 1),
          activityId: activityId(150 + index),
          contextMeasurementActivityId: activityId(110 + index),
          basisActivityId: activityBasis(entry),
        }
        const measurement = prepared
          ? sample({ ...fields, rawContextTokens: 900 + saving })
          : unprepared({ ...fields, rawContextTokens: 800 + saving })
        return { entry, saving, prepared, member: interval(measurement) }
      })
      for (const cut of [30, 49, 68, 87, 104]) {
        const selected = blocks.filter((b) => b.entry <= cut && random(4) !== 0)
        const intervals = selected.map((b) => b.member)
        const history = rows.filter((row) => row.eventActivityId <= cut)
        const actual = readSelectedWaitingAmounts({
          basisActivityId: activityBasis(cut),
          prices: rules,
          intervals,
          exceptions: [],
          groups: selectedGroups(rules, intervals, history, cut),
        })
        // No ordinals or aggregate counters in the reference. Charge each
        // eligible call once, even if the measurement arrived after this cut.
        let known = 0,
          estimated = 0
        for (const call of calls)
          for (const block of selected) {
            if (call.event <= block.entry || call.event > cut) continue
            const fee = block.saving * call.rule.tiers[call.tier]!.hitPrice
            if (block.prepared) known += fee
            else if (fee > 0) estimated += fee
          }
        expect([actual.Hkv.amount, actual.Hu.amount], JSON.stringify({ seed, trial, cut })).toEqual(
          [known, estimated],
        )
      }
    }
  },
)

it.each(seeds)(
  'prices the rewritten cache and uncached blocks token by token (seed %i)',
  (seed) => {
    const random = generator(seed)
    for (let step = 0; step < 120; step++) {
      const active = random(2)
      const cached = [random(1001), random(1001)]
      const routes: CacheRoute[] = rules.slice(0, 2).map((rule, i) => ({
        routeId: rule.routeId,
        price: rule,
        referenceStatus: 'observed',
        alternatives: [
          {
            qualification: 'observed',
            referenceInputHash: 'route-' + i,
            sharedPrefixTokens: cached[i]!,
          },
        ],
      }))
      const budget = random(900) - 50
      const targets = Array.from({ length: 5 }, (_, i) => {
        const start = 100 + 170 * i
        const reduction = random(75) - 10
        return {
          rangeStart: start,
          rangeEnd: start + 100,
          targetRepresentation: 'minimal' as const,
          sample: sample({
            activityId: activityId(130 + i),
            blockNumber: blockNumber(i + 1),
            prefixContextTokens: i === 0 ? 1000 - budget : start,
            minimalContextTokens: 1000 - reduction,
          }),
        }
      })
      const after = 400 + random(600),
        rewrite = random(101)
      const result = readCacheEconomics({
        basisActivityId: activityBasis(100),
        schedulingRouteId: rules[active]!.routeId,
        beforeTokens: 1000,
        afterTokens: after,
        rewritePosition: rewrite,
        targets,
        routes,
      })
      const rule = rules[active]!
      const tier = rule.tiers[after < 600 ? 0 : 1]!
      const cachedPositions = new Set(Array.from({ length: cached[active]! }, (_, i) => i))
      let original = 0,
        rewritten = 0
      for (let p = 0; p < 1000; p++) {
        const hit = cachedPositions.has(p)
        original += hit ? tier.hitPrice : tier.missPrice
        const changed = p >= rewrite && p < rewrite + budget
        rewritten += hit && !changed ? tier.hitPrice : tier.missPrice
      }
      let uncached = 0
      const categories = targets.map((t) => {
        const positions = Array.from(
          { length: t.rangeEnd - t.rangeStart },
          (_, i) => t.rangeStart + i,
        )
        const covered = positions.filter((p) => cachedPositions.has(p)).length
        if (covered === positions.length) return 'cached'
        if (covered !== 0) return 'excluded-boundary'
        uncached += t.sample.rawContextTokens - t.sample.minimalContextTokens!
        return 'uncached'
      })
      const at = JSON.stringify({ seed, step })
      expect(
        result.routes.map((r) => r.routeId),
        at,
      ).toEqual([rule.routeId])
      expect(
        result.targets.map((t) => t.classification),
        at,
      ).toEqual(categories)
      expect(result.Kcache.amount, at).toBe(rule.fixedCost + rewritten - original)
      expect(result.Bnow.amount, at).toBe(uncached * tier.missPrice - uncached * tier.hitPrice)
    }
  },
)

// A full growing history can cross two thresholds on one request. Price the
// whole warm input and actual output once per adjacent change, then add that
// difference for each eligible settlement, never consulting the saved counters.
it.each(seeds)('reprices complete calls around each first tier crossing (seed %i)', (seed) => {
  const random = generator(seed)
  for (let trial = 0; trial < 80; trial++) {
    const rule = price({
      tiers: [0, 300, 500].map((lowerBoundTokens, tierOrdinal) => ({
        lowerBoundTokens,
        tierOrdinal,
        hitPrice: random(4),
        missPrice: 4 + random(5),
        outputPrice: 1 + random(6),
      })),
    })
    let length = 50
    const history = Array.from({ length: 10 }, (_, index) => {
      const hit = length
      length += index === 0 ? 20 : random(220) + 50
      return { id: 10 + index * 5, input: length, hit, reasoning: random(40), visible: random(70) }
    })
    const support = 5 + random(40)
    const saved = 10 + random(350)
    const after = 200 + random(350)
    const count = (bound: number, inclusive: boolean) => {
      const prior = history.filter((c) => (inclusive ? c.id <= bound : c.id < bound))
      return {
        routeId: rule.routeId,
        priceActivityId: rule.activityId,
        boundActivityId: activityBasis(bound),
        inclusive,
        ordinal: prior.length,
        settlementActivityId: prior.length ? activityId(prior.at(-1)!.id) : null,
      }
    }
    let expected: number | null = null
    const boundaries = rule.tiers.slice(1).map((tier) => {
      const threshold = tier.lowerBoundTokens
      const crossing = history.find((c) => c.input >= threshold)!
      const { id, input, hit, visible, reasoning } = crossing
      if (after < threshold && id > support && input - saved < threshold) {
        const bill = (rate: typeof tier) =>
          hit * rate.hitPrice +
          (input - hit) * rate.missPrice +
          (reasoning + visible) * rate.outputPrice
        expected ??= 0
        for (const call of history)
          if (call.id > support && call.id < id)
            expected += bill(tier) - bill(rule.tiers[tier.tierOrdinal - 1]!)
      }
      return {
        routeId: rule.routeId,
        priceActivityId: rule.activityId,
        resetActivityId: activityId(1),
        tierOrdinal: tier.tierOrdinal,
        crossingSettlementActivityId: activityId(id),
        inputTokens: input,
        normalMissTokens: input - hit,
        hotReferenceInputHash: 'prior-' + id,
        supportStatus: 'hot-append' as const,
        priorOrdinal: count(id, false),
        output: {
          measurementActivityId: activityId(id + 1),
          dependsOnActivityId: activityId(id),
          reasoningTokens: reasoning,
          visibleOutputTokens: visible,
        },
      }
    })
    const actual = evaluateTierCorrection(
      {
        basisActivityId: activityBasis(100),
        routeId: rule.routeId,
        enrollmentActivityId: activityId(1),
        receiptActivityId: null,
        price: rule,
        targets: [
          {
            blockNumber: blockNumber(1),
            measurementActivityId: activityId(70),
            basisActivityId: activityBasis(support),
            reclaimableTokens: saved,
          },
        ],
        beforeTokens: length + 100,
        afterTokens: after,
      },
      { supportOrdinal: count(support, true), boundaries, unclassified: [], preview: null },
    )
    expect([actual.status, actual.amount], JSON.stringify({ seed, trial })).toEqual([
      expected === null ? 'not-applicable' : 'approximate',
      expected,
    ])
  }
})
