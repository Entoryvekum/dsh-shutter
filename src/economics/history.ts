import { activityBasis, activityId, routeId } from '../storage/primitives.js'
import type { ActivityBasis, ActivityId } from '../storage/primitives.js'
import type {
  EconomicInterval,
  EvidenceBound,
  PriceRule,
  SettlementEvidence,
  WaitingGroupTail,
} from '../storage/accounting/economic-model.js'
import {
  exactInteger,
  finiteAmount,
  integer,
  knownAmount,
  signedInteger,
  unknownAmount,
} from './amount.js'
import type { EconomicAmount } from './amount.js'
import { validatePriceRule } from './prices.js'
import {
  nextRepresentationReduction,
  unpreparedWaitingWeight,
  validateBlockSample,
} from './volume.js'

export interface WaitingAmounts {
  readonly Hkv: EconomicAmount
  readonly Hu: EconomicAmount
}
export interface GroupedWaitingInput {
  readonly basisActivityId: ActivityBasis
  readonly prices: readonly PriceRule[]
  readonly groups: readonly WaitingGroupTail[]
  /** Needed only for the E exception path; ordinary grouped reads do not enumerate members. */
  readonly intervals: readonly EconomicInterval[]
  readonly exceptions: readonly SettlementEvidence[]
}
export interface EvidencePredecessor {
  readonly bound: EvidenceBound
  /** Null is the indexed query's proven empty prefix, not an unknown row. */
  readonly settlement: SettlementEvidence | null
}
export interface SelectedWaitingGroup {
  readonly routeId: PriceRule['routeId']
  readonly priceActivityId: ActivityId
  readonly tierOrdinal: number
  readonly upper: EvidencePredecessor
  readonly entries: readonly {
    readonly measurementActivityId: ActivityId
    readonly lower: EvidencePredecessor
  }[]
}
export interface SelectedWaitingInput extends Omit<GroupedWaitingInput, 'groups'> {
  readonly groups: readonly SelectedWaitingGroup[]
}

interface WeightedInterval {
  readonly measurementActivityId: ActivityId
  readonly start: ActivityBasis
  readonly x: number
  readonly u: number
}
interface Contribution {
  readonly rule: PriceRule
  readonly tierOrdinal: number
  readonly P: number
  readonly V: number
}

function pricesAt(prices: readonly PriceRule[], basis: ActivityBasis): Map<ActivityId, PriceRule> {
  activityBasis(basis)
  const indexed = new Map<ActivityId, PriceRule>()
  for (const price of prices) {
    validatePriceRule(price)
    if (price.activityId > basis || indexed.has(price.activityId))
      throw new Error('Repeated or future adopted price')
    indexed.set(price.activityId, price)
  }
  return indexed
}

function weightsAt(
  intervals: readonly EconomicInterval[],
  basis: ActivityBasis,
): WeightedInterval[] {
  const samples = new Set<number>()
  const blocks = new Set<number>()
  return intervals.map((interval) => {
    const sample = interval.sample
    validateBlockSample(sample)
    // A legal late sample is accepted after b but still answers its original theoretical interval.
    if (
      sample.basisActivityId > basis ||
      samples.has(sample.activityId) ||
      blocks.has(sample.blockNumber)
    )
      throw new Error('Repeated waiting member or future theoretical entry')
    if (interval.exitActivityId !== null) {
      activityId(interval.exitActivityId)
      if (interval.exitActivityId <= basis)
        throw new Error('Waiting member already exited the fixed view')
    }
    samples.add(sample.activityId)
    blocks.add(sample.blockNumber)
    return {
      measurementActivityId: sample.activityId,
      start: sample.basisActivityId,
      x: sample.ratingActivityId === null ? 0 : nextRepresentationReduction(sample),
      u: sample.ratingActivityId === null ? unpreparedWaitingWeight(sample) : 0,
    }
  })
}

function originalRule(
  prices: ReadonlyMap<ActivityId, PriceRule>,
  priceId: ActivityId,
  route: PriceRule['routeId'],
): PriceRule {
  const price = prices.get(priceId)
  if (price === undefined || price.routeId !== route)
    throw new Error('Original price source is missing or belongs to another route')
  return price
}

function groupKey(price: ActivityId, tier: number): string {
  return `${price}:${tier}`
}

function groupRule(
  prices: ReadonlyMap<ActivityId, PriceRule>,
  group: Pick<WaitingGroupTail, 'routeId' | 'priceActivityId' | 'tierOrdinal'>,
): PriceRule {
  routeId(group.routeId)
  activityId(group.priceActivityId)
  integer(group.tierOrdinal, 'waiting tier')
  const price = originalRule(prices, group.priceActivityId, group.routeId)
  if (price.tiers[group.tierOrdinal] === undefined)
    throw new Error('Waiting group has no original tier')
  return price
}

function completeGroups(
  prices: ReadonlyMap<ActivityId, PriceRule>,
  seen: ReadonlySet<string>,
): void {
  for (const price of prices.values())
    for (const tier of price.tiers) {
      if (!seen.has(groupKey(price.activityId, tier.tierOrdinal)))
        throw new Error('Missing adopted waiting group or its proven empty tail')
    }
}

/** Only the loader can prove this is the actual indexed predecessor; numeric/source contradictions still fail here. */
function groupOrdinal(
  value: EvidencePredecessor,
  position: ActivityBasis,
  group: SelectedWaitingGroup,
  rule: PriceRule,
): number {
  activityBasis(value.bound.position)
  if (value.bound.position !== position || value.bound.comparison !== '<=')
    throw new Error('H predecessor has the wrong inclusive endpoint')
  if (value.settlement === null) return 0
  const row = value.settlement
  activityId(row.eventActivityId)
  if (
    row.routeId !== group.routeId ||
    row.priceActivityId !== group.priceActivityId ||
    row.tierOrdinal !== group.tierOrdinal ||
    row.eventActivityId > position ||
    row.eventActivityId <= rule.activityId
  )
    throw new Error('H predecessor has the wrong original group or position')
  if (
    row.routeEvidenceOrdinal === null ||
    row.priceEvidenceOrdinal === null ||
    row.groupEvidenceOrdinal === null
  )
    throw new Error('H group predecessor has incomplete ordinals')
  integer(row.routeEvidenceOrdinal, 'route evidence ordinal', 1)
  integer(row.priceEvidenceOrdinal, 'price evidence ordinal', 1)
  integer(row.groupEvidenceOrdinal, 'group evidence ordinal', 1)
  if (
    row.groupEvidenceOrdinal > row.priceEvidenceOrdinal ||
    row.priceEvidenceOrdinal > row.routeEvidenceOrdinal
  )
    throw new Error('H predecessor ordinals contradict their nested sequences')
  return row.groupEvidenceOrdinal
}

function evaluate(
  prices: ReadonlyMap<ActivityId, PriceRule>,
  basis: ActivityBasis,
  contributions: readonly Contribution[],
  intervals: readonly EconomicInterval[],
  exceptions: readonly SettlementEvidence[],
  fixedWeights?: readonly WeightedInterval[],
): WaitingAmounts {
  // The normal path is O(G): members are required only when there really is missing original-price evidence.
  const weights =
    exceptions.length === 0
      ? []
      : [...(fixedWeights ?? weightsAt(intervals, basis))].sort(
          (a, b) => a.start - b.start || a.measurementActivityId - b.measurementActivityId,
        )
  const extra = new Map<ActivityId, { price: PriceRule; P: bigint; V: bigint }>()
  const uniformHit = new Map<ActivityId, boolean>()
  let cursor = 0
  let Q = 0n
  let U = 0n
  let previousEvent = 0
  let unknownH = false
  let unknownU = false
  for (const row of exceptions) {
    activityId(row.eventActivityId)
    routeId(row.routeId)
    if (row.eventActivityId <= previousEvent || row.eventActivityId > basis)
      throw new Error('Unclassified settlements must be unique, ordered and within the fixed view')
    previousEvent = row.eventActivityId
    if (row.routeEvidenceOrdinal === null)
      throw new Error('Unclassified settlement has no billing evidence')
    integer(row.routeEvidenceOrdinal, 'unclassified route ordinal', 1)
    if (row.tierOrdinal !== null || row.groupEvidenceOrdinal !== null)
      throw new Error('Complete original-tier evidence cannot enter the exception path')
    let price: PriceRule | undefined
    if (row.priceActivityId === null) {
      if (row.priceEvidenceOrdinal !== null)
        throw new Error('Unassociated settlement has a fabricated price ordinal')
    } else {
      activityId(row.priceActivityId)
      price = originalRule(prices, row.priceActivityId, row.routeId)
      if (price.activityId >= row.eventActivityId || row.priceEvidenceOrdinal === null)
        throw new Error('Unclassified original price has invalid sources')
      integer(row.priceEvidenceOrdinal, 'unclassified price ordinal', 1)
      if (row.priceEvidenceOrdinal > row.routeEvidenceOrdinal)
        throw new Error('Unclassified ordinal exceeds its route')
    }
    while (cursor < weights.length && weights[cursor]!.start < row.eventActivityId) {
      Q += BigInt(weights[cursor]!.x)
      U += BigInt(weights[cursor]!.u)
      cursor++
    }
    exactInteger(Q, 'exception selected Q')
    exactInteger(U, 'exception selected U')
    if (price !== undefined && !uniformHit.has(price.activityId)) {
      uniformHit.set(
        price.activityId,
        price.tiers.every((tier) => tier.hitPrice === price.tiers[0]!.hitPrice),
      )
    }
    const uniqueHit = price !== undefined && uniformHit.get(price.activityId) === true
    if (uniqueHit) {
      const group = extra.get(price!.activityId) ?? { price: price!, P: 0n, V: 0n }
      group.P += Q
      group.V += U
      extra.set(price!.activityId, group)
    } else {
      unknownH ||= Q !== 0n
      unknownU ||= U !== 0n
    }
  }
  let H = 0
  let Hu = 0
  for (const group of contributions) {
    const hit = group.rule.tiers[group.tierOrdinal]!.hitPrice * (group.rule.tokenCorrection ?? 1)
    H = finiteAmount(H + finiteAmount(hit * group.P, 'group H'), 'H subtotal')
    Hu = finiteAmount(Hu + finiteAmount(hit * group.V, 'group Hu'), 'Hu subtotal')
  }
  // Exceptional known contributions are grouped as integers before currency multiplication, too.
  for (const group of extra.values()) {
    const hit = group.price.tiers[0]!.hitPrice * (group.price.tokenCorrection ?? 1)
    H = finiteAmount(
      H + finiteAmount(hit * exactInteger(group.P, 'exception token calls'), 'exception H'),
      'H subtotal',
    )
    Hu = finiteAmount(
      Hu + finiteAmount(hit * exactInteger(group.V, 'exception unprepared calls'), 'exception Hu'),
      'Hu subtotal',
    )
  }
  return Object.freeze({
    Hkv: unknownH ? unknownAmount(H) : knownAmount(H),
    Hu: unknownU ? unknownAmount(Hu) : knownAmount(Hu),
  })
}

/** Pure original-price read of frozen current tails. It neither accumulates history nor mutates k's writer-owned totals. */
export function readWaitingAmounts(input: GroupedWaitingInput): WaitingAmounts {
  const prices = pricesAt(input.prices, input.basisActivityId)
  const seen = new Set<string>()
  const contributions = input.groups.map((group) => {
    const rule = groupRule(prices, group)
    const key = groupKey(group.priceActivityId, group.tierOrdinal)
    if (seen.has(key)) throw new Error('Repeated waiting group')
    seen.add(key)
    signedInteger(group.compressibleTokens, 'group Q')
    integer(group.unpreparedWaitingTokens, 'group U')
    signedInteger(group.compressibleTokenCalls, 'group P')
    integer(group.unpreparedTokenCalls, 'group V')
    if (group.activityId === null) {
      if (group.compressibleTokenCalls !== 0 || group.unpreparedTokenCalls !== 0)
        throw new Error('Empty group tail has a nonempty cumulative contribution')
    } else {
      activityId(group.activityId)
      if (group.activityId < rule.activityId || group.activityId > input.basisActivityId)
        throw new Error('Waiting tail is outside its original price or view')
    }
    return {
      rule,
      tierOrdinal: group.tierOrdinal,
      P: group.compressibleTokenCalls,
      V: group.unpreparedTokenCalls,
    }
  })
  completeGroups(prices, seen)
  return evaluate(prices, input.basisActivityId, contributions, input.intervals, input.exceptions)
}

/**
 * Pure final-subset read using original samples and indexed predecessor DTOs. H uses (s,b], including
 * fork holes as legal endpoints. Input work is O(D*G); acquiring those rows remains the reader's IO cost.
 */
export function readSelectedWaitingAmounts(input: SelectedWaitingInput): WaitingAmounts {
  const prices = pricesAt(input.prices, input.basisActivityId)
  const weights = weightsAt(input.intervals, input.basisActivityId)
  const members = new Map(weights.map((weight) => [weight.measurementActivityId, weight]))
  const seen = new Set<string>()
  const contributions = input.groups.map((group) => {
    const rule = groupRule(prices, group)
    const key = groupKey(group.priceActivityId, group.tierOrdinal)
    if (seen.has(key)) throw new Error('Repeated selected waiting group')
    seen.add(key)
    const upper = groupOrdinal(group.upper, input.basisActivityId, group, rule)
    const ordinalRows = new Map<number, SettlementEvidence>()
    if (group.upper.settlement !== null) ordinalRows.set(upper, group.upper.settlement)
    const entries = new Set<number>()
    let P = 0n
    let V = 0n
    for (const entry of group.entries) {
      activityId(entry.measurementActivityId)
      const weight = members.get(entry.measurementActivityId)
      if (weight === undefined || entries.has(entry.measurementActivityId))
        throw new Error('Selected predecessor does not match one original sample')
      entries.add(entry.measurementActivityId)
      const lower = groupOrdinal(entry.lower, weight.start, group, rule)
      const calls = upper - lower
      const upperRow = group.upper.settlement
      const lowerRow = entry.lower.settlement
      if (lowerRow !== null) {
        const sameOrdinal = ordinalRows.get(lower)
        if (
          sameOrdinal !== undefined &&
          (sameOrdinal.eventActivityId !== lowerRow.eventActivityId ||
            sameOrdinal.priceEvidenceOrdinal !== lowerRow.priceEvidenceOrdinal ||
            sameOrdinal.routeEvidenceOrdinal !== lowerRow.routeEvidenceOrdinal)
        ) {
          throw new Error('Selected predecessors changed one original ordinal identity')
        }
        ordinalRows.set(lower, lowerRow)
      }
      if (
        calls < 0 ||
        (calls === 0 &&
          (upperRow?.eventActivityId !== lowerRow?.eventActivityId ||
            upperRow?.priceEvidenceOrdinal !== lowerRow?.priceEvidenceOrdinal ||
            upperRow?.routeEvidenceOrdinal !== lowerRow?.routeEvidenceOrdinal)) ||
        (calls > 0 && lowerRow !== null && upperRow!.eventActivityId <= lowerRow.eventActivityId)
      ) {
        throw new Error(
          'Selected H predecessor sequence moved backwards or changed one ordinal identity',
        )
      }
      P += BigInt(exactInteger(BigInt(weight.x) * BigInt(calls), 'selected weighted token calls'))
      V += BigInt(
        exactInteger(BigInt(weight.u) * BigInt(calls), 'selected weighted unprepared calls'),
      )
    }
    if (entries.size !== weights.length) throw new Error('Missing selected sample predecessor')
    return {
      rule,
      tierOrdinal: group.tierOrdinal,
      P: exactInteger(P, 'selected P'),
      V: exactInteger(V, 'selected V'),
    }
  })
  completeGroups(prices, seen)
  return evaluate(
    prices,
    input.basisActivityId,
    contributions,
    input.intervals,
    input.exceptions,
    weights,
  )
}
