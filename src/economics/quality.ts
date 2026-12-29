import { isContextExhausted, readContextQuality, readQualityCorrection } from './context-quality.js'
import { correctedTokens } from './token-correction.js'
import { activityBasis, activityId, routeId } from '../storage/primitives.js'
import type { ActivityBasis, ActivityId } from '../storage/primitives.js'
import type { PriceRule, QualityUsageGroup } from '../storage/accounting/economic-model.js'
import {
  finiteAmount,
  integer,
  knownAmount,
  notApplicableAmount,
  unknownAmount,
  validateSetupCost,
} from './amount.js'
import type { EconomicAmount } from './amount.js'
import { priceTierQuantities, validatePriceRule, validateProviderQuantities } from './prices.js'

/** Narrow adopted measurement data for this calculation, not another persisted measurement kind. */
export interface QualityMeasurement {
  readonly activityId: ActivityId
  readonly dependsOnActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly inputTokens: number
  readonly tokenCorrection?: number
  readonly baselineMeasurementActivityId: ActivityId
}
export interface QualityContributionInput {
  readonly basisActivityId: ActivityBasis
  readonly targetCount: number
  readonly current: QualityMeasurement | null
  readonly baseline: QualityMeasurement | null
  /** Null is a consistent indexed proof of no adopted exhaustion fact, not an omitted query. */
  readonly firstExhaustion: QualityMeasurement | null
  readonly prices: readonly PriceRule[]
  /** Null is unavailable accounting; an empty array is the proved empty, known-zero period. */
  readonly groups: readonly QualityUsageGroup[] | null
}
export interface QualityContribution {
  readonly modelRule: 'token-quality-v1'
  readonly contribution: EconomicAmount
  /** Null means this amount was unnecessary, not an assertion that the period cost was zero. */
  readonly foregroundCost: EconomicAmount | null
  readonly contextTokens: number | null
  readonly relativeSuccess: number | null
  readonly exhausted: boolean
  readonly exhaustedMeasurementActivityId: ActivityId | null
  readonly exhaustedContextTokens: number | null
  readonly reason: 'unobserved' | 'usage' | 'setup-cost' | null
}

function measurement(value: QualityMeasurement, basis: ActivityBasis): void {
  activityId(value.activityId)
  activityId(value.dependsOnActivityId)
  activityBasis(value.basisActivityId)
  activityId(value.baselineMeasurementActivityId)
  integer(value.inputTokens, 'quality context tokens')
  correctedTokens(value.inputTokens, value.tokenCorrection)
  if (
    value.basisActivityId > basis ||
    value.dependsOnActivityId > basis ||
    value.dependsOnActivityId >= value.activityId ||
    value.basisActivityId >= value.activityId ||
    value.baselineMeasurementActivityId > value.activityId
  )
    throw new Error('Quality measurement has invalid accepted sources')
}

/** Pure complete source proof before applying the context curve or pricing usage. */
function validateMeasurements(input: QualityContributionInput): void {
  if (input.current !== null) measurement(input.current, input.basisActivityId)
  if (input.baseline !== null) measurement(input.baseline, input.basisActivityId)
  if (input.firstExhaustion !== null) {
    measurement(input.firstExhaustion, input.basisActivityId)
    if (
      !isContextExhausted(input.firstExhaustion.inputTokens, input.firstExhaustion.tokenCorrection)
    )
      throw new Error('Exhaustion source is below the hard endpoint')
  }
  const current = input.current
  const baseline = input.baseline
  if ((current === null) !== (baseline === null))
    throw new Error('Quality current and baseline references must be paired')
  if (
    current !== null &&
    baseline !== null &&
    (current.baselineMeasurementActivityId !== baseline.activityId ||
      baseline.baselineMeasurementActivityId !== baseline.activityId ||
      baseline.activityId > current.activityId ||
      baseline.basisActivityId > current.basisActivityId)
  )
    throw new Error('Quality baseline differs from the adopted current input')
}

function localPeriod(
  input: QualityContributionInput,
  priceAmounts: boolean,
): EconomicAmount | null {
  const prices = new Map<ActivityId, PriceRule>()
  for (const rule of input.prices) {
    validatePriceRule(rule)
    if (rule.activityId > input.basisActivityId || prices.has(rule.activityId))
      throw new Error('Repeated or future quality price')
    prices.set(rule.activityId, rule)
  }
  if (input.groups === null) return priceAmounts ? unknownAmount(0) : null
  const seen = new Set<string>()
  const priced: { rule: PriceRule; group: QualityUsageGroup }[] = []
  let unresolved = false
  for (const group of input.groups) {
    routeId(group.routeId)
    validateProviderQuantities(group)
    integer(group.unresolvedCalls, 'quality unresolved calls')
    const key = `${group.routeId}:${group.priceActivityId}:${group.tierOrdinal}`
    if (seen.has(key)) throw new Error('Repeated quality usage group')
    seen.add(key)
    if (group.priceActivityId === null && group.tierOrdinal !== null)
      throw new Error('Unassociated quality usage has a fabricated tier')
    const rule = group.priceActivityId === null ? undefined : prices.get(group.priceActivityId)
    if (group.priceActivityId !== null && (rule === undefined || rule.routeId !== group.routeId))
      throw new Error('Quality original price source is missing or mismatched')
    if (group.tierOrdinal === null) {
      if (
        group.uncachedInput !== 0 ||
        group.cacheRead !== 0 ||
        group.cacheWrite !== 0 ||
        group.output !== 0
      )
        throw new Error('Unknown quality group contains priced usage')
      unresolved ||= group.unresolvedCalls !== 0
    } else {
      integer(group.tierOrdinal, 'quality original tier')
      if (rule!.tiers[group.tierOrdinal] === undefined || group.unresolvedCalls !== 0)
        throw new Error('Priced quality group has invalid completion evidence')
      priced.push({ rule: rule!, group })
    }
  }
  if (!priceAmounts) return null
  let subtotal = 0
  for (const { rule, group } of priced) {
    subtotal = finiteAmount(
      subtotal + priceTierQuantities(rule.tiers[group.tierOrdinal!]!, group),
      'quality foreground subtotal',
    )
  }
  return unresolved ? unknownAmount(subtotal) : knownAmount(subtotal)
}

/**
 * Pure whole-context correction from one fixed baseline-period local view. The writer owns
 * admission of measurements, current-period transitions and the first-exhaustion fact; this function
 * neither installs a baseline nor borrows late usage into an already accepted economic decision.
 */
export function readQualityContribution(
  input: QualityContributionInput,
  K: EconomicAmount,
): QualityContribution {
  activityBasis(input.basisActivityId)
  integer(input.targetCount, 'quality target count')
  validateSetupCost(K)
  validateMeasurements(input)
  const current = input.current
  const baseline = input.baseline
  const contextTokens =
    current === null ? null : correctedTokens(current.inputTokens, current.tokenCorrection)
  const baselineTokens =
    baseline === null ? null : correctedTokens(baseline.inputTokens, baseline.tokenCorrection)
  const curve = contextTokens === null ? null : readContextQuality(contextTokens)
  if (curve?.kind === 'exhausted' && input.firstExhaustion === null) {
    throw new Error('Adopted exhausted current input is missing its indexed first-exhaustion fact')
  }
  const exhaustedSource = input.firstExhaustion
  const base = {
    modelRule: 'token-quality-v1' as const,
    contextTokens,
    relativeSuccess: exhaustedSource !== null ? 0 : (curve?.relativeSuccess ?? null),
    exhausted: exhaustedSource !== null,
    exhaustedMeasurementActivityId: exhaustedSource?.activityId ?? null,
    exhaustedContextTokens:
      exhaustedSource === null
        ? null
        : correctedTokens(exhaustedSource.inputTokens, exhaustedSource.tokenCorrection),
  }
  if (input.targetCount === 0)
    return Object.freeze({
      ...base,
      contribution: notApplicableAmount(),
      foregroundCost: null,
      reason: null,
    })
  if (base.exhausted)
    return Object.freeze({
      ...base,
      contribution: notApplicableAmount(),
      foregroundCost: null,
      reason: null,
    })
  if (current === null || baseline === null || curve === null) {
    return Object.freeze({
      ...base,
      contribution: unknownAmount(0),
      foregroundCost: null,
      reason: 'unobserved',
    })
  }
  if (curve.kind !== 'finite') throw new Error('Unreported quality exhaustion')
  const growth = Math.max(0, contextTokens! - baselineTokens!)
  if (curve.logDecayPerToken === 0 || growth === 0) {
    // Supplied source contradictions are still damage; unnecessary currency arithmetic is not requested.
    localPeriod(input, false)
    return Object.freeze({
      ...base,
      contribution: knownAmount(0),
      foregroundCost: null,
      reason: null,
    })
  }
  const A = localPeriod(input, true)!
  if (K.amount === null)
    return Object.freeze({
      ...base,
      contribution: unknownAmount(0),
      foregroundCost: A,
      reason: 'setup-cost',
    })
  if (A.amount === null)
    return Object.freeze({
      ...base,
      contribution: unknownAmount(0),
      foregroundCost: A,
      reason: 'usage',
    })
  const result = readQualityCorrection({
    contextTokens: contextTokens!,
    contextGrowthTokens: growth,
    cycleCost: finiteAmount(A.amount + K.amount, 'quality cycle cost'),
  })
  if (result.kind !== 'finite') throw new Error('Quality curve changed within a fixed calculation')
  return Object.freeze({
    ...base,
    contribution: knownAmount(result.HQuality, 'approximate'),
    foregroundCost: A,
    reason: null,
  })
}
