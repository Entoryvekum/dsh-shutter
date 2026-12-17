import { activityBasis, activityId, blockNumber, routeId } from '../../src/storage/primitives.js'
import type { BlockSample, EconomicInterval, PriceRule, SessionStatistics, SettlementEvidence, WaitingGroupTail } from '../../src/storage/accounting/economic-model.js'
import type { EvidencePredecessor, SelectedWaitingGroup } from '../../src/economics/history.js'

export function price(overrides: Partial<PriceRule> = {}): PriceRule {
  return { activityId: activityId(2), routeId: routeId(1), fixedCost: 7,
    tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 }], ...overrides }
}

export function sample(overrides: Partial<BlockSample> = {}): BlockSample {
  return { activityId: activityId(121), blockNumber: blockNumber(1), contextMeasurementActivityId: activityId(80),
    basisActivityId: activityBasis(60), ratingActivityId: activityId(30), sourceRepresentation: 'raw',
    rawContextTokens: 1_000, reducedContextTokens: 900, minimalContextTokens: 850, hiddenContextTokens: 800,
    prefixContextTokens: 100, ...overrides }
}

export function unprepared(overrides: Partial<BlockSample> = {}): BlockSample {
  return sample({ ratingActivityId: null, reducedContextTokens: null, minimalContextTokens: null, ...overrides })
}

export function interval(value = sample()): EconomicInterval { return { sample: value, exitActivityId: null } }

export function tail(rule = price(), overrides: Partial<WaitingGroupTail> = {}): WaitingGroupTail {
  return { activityId: activityId(90), routeId: rule.routeId, priceActivityId: rule.activityId, tierOrdinal: 0,
    compressibleTokens: 100, unpreparedWaitingTokens: 200, compressibleTokenCalls: 300, unpreparedTokenCalls: 600, ...overrides }
}

/** Real global order determines all three ordinals independently of the implementation under test. */
export function settlements(events: readonly { event: number; rule: PriceRule; tier?: number }[]): SettlementEvidence[] {
  const routes = new Map<number, number>(), prices = new Map<number, number>(), groups = new Map<string, number>()
  return events.map(({ event, rule, tier = 0 }) => {
    const group = `${rule.activityId}:${tier}`
    const r = (routes.get(rule.routeId) ?? 0) + 1, p = (prices.get(rule.activityId) ?? 0) + 1, g = (groups.get(group) ?? 0) + 1
    routes.set(rule.routeId, r); prices.set(rule.activityId, p); groups.set(group, g)
    return { eventActivityId: activityId(event), routeId: rule.routeId, priceActivityId: rule.activityId,
      tierOrdinal: tier, routeEvidenceOrdinal: r, priceEvidenceOrdinal: p, groupEvidenceOrdinal: g }
  })
}

export function predecessor(position: number, rows: readonly SettlementEvidence[]): EvidencePredecessor {
  return { bound: { position: activityBasis(position), comparison: '<=' }, settlement: rows.findLast(row => row.eventActivityId <= position) ?? null }
}

export function selectedGroups(rules: readonly PriceRule[], members: readonly EconomicInterval[], rows: readonly SettlementEvidence[], basis = 100): SelectedWaitingGroup[] {
  return rules.flatMap(rule => rule.tiers.map(tier => {
    const groupRows = rows.filter(row => row.priceActivityId === rule.activityId && row.tierOrdinal === tier.tierOrdinal)
    return { routeId: rule.routeId, priceActivityId: rule.activityId, tierOrdinal: tier.tierOrdinal,
      upper: predecessor(basis, groupRows), entries: members.map(({ sample: member }) => ({
        measurementActivityId: member.activityId, lower: predecessor(member.basisActivityId, groupRows),
      })) }
  }))
}

export function statistics(overrides: Partial<SessionStatistics> = {}): SessionStatistics {
  return { sealedBlocks: 3, summarizedBlocks: 1, reducedBlocks: 0, minimalBlocks: 0, hiddenBlocks: 0,
    completedCompressions: 0, compressibleTokens: 0, unpreparedWaitingTokens: 20_000, ...overrides }
}
