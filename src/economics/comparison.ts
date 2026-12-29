import {
  exactInteger,
  finiteAmount,
  integer,
  knownAmount,
  notApplicableAmount,
  unknownAmount,
  comparisonAmount,
  validateAmount,
  validateSetupCost,
} from './amount.js'
import type { EconomicAmount } from './amount.js'

export interface EconomicComponents {
  readonly Hkv: EconomicAmount
  readonly Hu: EconomicAmount
  readonly J: EconomicAmount
  readonly Bnow: EconomicAmount
  readonly Hquality: EconomicAmount
}
export interface EconomicComparison {
  /** Policy comparison quantities, not assertions that an ignored unknown quality term became zero. */
  readonly Hmin: EconomicAmount
  readonly Hmax: EconomicAmount
  readonly qualityIgnored: boolean
}

/** Pure policy arithmetic. A subtotal is complete only if every included source term is complete. */
function sumPolicyTerms(terms: readonly EconomicAmount[]): EconomicAmount {
  let subtotal = 0
  let missing = false
  let omitted = false
  let approximate = false
  for (const term of terms) {
    subtotal = finiteAmount(subtotal + term.knownSubtotal, 'policy amount subtotal')
    missing ||= term.status === 'unknown'
    omitted ||= term.status === 'omitted-positive'
    approximate ||= term.status === 'approximate'
  }
  if (missing) return unknownAmount(subtotal)
  if (omitted)
    return Object.freeze({ status: 'omitted-positive', amount: null, knownSubtotal: subtotal })
  return knownAmount(subtotal, approximate ? 'approximate' : 'known')
}

/**
 * Pure composition of the one approved fee decomposition. Only unknown quality is ignored under
 * its existing policy; only J's proved nonnegative unknown part can supply a lower-bound comparison.
 * No source result is mutated, adopted or persisted by constructing these policy quantities.
 */
export function combineEconomicAmounts(input: EconomicComponents): EconomicComparison {
  const terms = [input.Hkv, input.Hu, input.J, input.Bnow, input.Hquality]
  for (const term of terms) validateAmount(term)
  if (
    [input.Hkv, input.Hu, input.Bnow, input.Hquality].some(
      (term) => term.status === 'omitted-positive',
    )
  ) {
    throw new Error('Only J may omit a proved nonnegative unknown contribution')
  }
  if (terms.every((term) => term.status === 'not-applicable')) {
    return Object.freeze({
      Hmin: notApplicableAmount(),
      Hmax: notApplicableAmount(),
      qualityIgnored: false,
    })
  }
  if ([input.Hkv, input.Hu, input.Bnow].some((term) => term.status === 'not-applicable')) {
    throw new Error(
      'Waiting and cache benefits cannot mix an empty downgrade scope with nonempty economics',
    )
  }
  const qualityIgnored = input.Hquality.status === 'unknown'
  const Hmin = sumPolicyTerms([
    input.Hkv,
    input.J,
    input.Bnow,
    ...(qualityIgnored ? [] : [input.Hquality]),
  ])
  return Object.freeze({ Hmin, Hmax: sumPolicyTerms([Hmin, input.Hu]), qualityIgnored })
}

/** The same strict lower threshold applies before and after model selection.
 * Hmax is an observation only. Unknown evidence cannot admit a decision. */
export function decisionThreshold(Hmin: EconomicAmount, K: EconomicAmount, lowerTolerance: number) {
  validateAmount(Hmin)
  validateSetupCost(K)
  if (finiteAmount(lowerTolerance, 'lower tolerance') < 0 || lowerTolerance >= 1)
    throw new Error('Invalid lower tolerance')
  const benefit = comparisonAmount(Hmin)
  const cost = comparisonAmount(K)
  const threshold =
    cost === null ? null : finiteAmount((1 - lowerTolerance) * cost, 'lower threshold')
  return {
    benefit,
    threshold,
    exceeded: benefit !== null && threshold !== null && benefit > threshold,
  }
}

export function exceedsDecisionThreshold(
  Hmin: EconomicAmount,
  K: EconomicAmount,
  lowerTolerance: number,
): boolean {
  return decisionThreshold(Hmin, K, lowerTolerance).exceeded
}

export interface EconomicAuthorizationInput {
  readonly downgradeCount: number
  /** Actual measured complete task I and its complete same-I plan; never the sum of block differences. */
  readonly beforeTokens: number
  readonly afterTokens: number | null
  readonly force: boolean
  readonly exhausted: boolean
  readonly Hmin: EconomicAmount
  readonly K: EconomicAmount
  readonly lowerTolerance: number
}
export interface EconomicAuthorization {
  /** Necessary economic/net/exhaustion checks only; choices, protection, ratings and source ranges remain writer checks. */
  readonly allowed: boolean
  readonly netTokens: number | null
  readonly reason:
    | 'empty-targets'
    | 'hard-exhaustion'
    | 'nonpositive-net'
    | 'force'
    | 'economic-unknown'
    | 'below-threshold'
    | 'economic-threshold'
}

/**
 * Pure necessary authorization check. Force preserves legitimate unknown amounts and bypasses timing,
 * but cannot hide damaged inputs or waive actual net/exhaustion. A historical consistency check may
 * supply frozen original scalars; this never grants permission to rejudge an existing authorization.
 */
export function readEconomicAuthorization(
  input: EconomicAuthorizationInput,
): EconomicAuthorization {
  integer(input.downgradeCount, 'actual downgrade count')
  integer(input.beforeTokens, 'complete task input')
  validateAmount(input.Hmin)
  validateSetupCost(input.K)
  if (typeof input.force !== 'boolean' || typeof input.exhausted !== 'boolean')
    throw new TypeError('Invalid authorization intent or exhaustion')
  if (finiteAmount(input.lowerTolerance, 'lower tolerance') < 0 || input.lowerTolerance >= 1)
    throw new Error('Invalid lower tolerance')
  if (input.downgradeCount === 0) {
    if (input.Hmin.status !== 'not-applicable' || input.K.status !== 'not-applicable')
      throw new Error('Empty downgrades require inapplicable economics')
    return Object.freeze({ allowed: false, netTokens: null, reason: 'empty-targets' })
  }
  if (input.Hmin.status === 'not-applicable' || input.K.status === 'not-applicable')
    throw new Error('Nonempty downgrades have inapplicable economic sources')
  if (input.afterTokens === null)
    throw new Error('Nonempty authorization requires its actual complete plan measurement')
  integer(input.afterTokens, 'complete plan input')
  const netTokens = exactInteger(
    BigInt(input.beforeTokens) - BigInt(input.afterTokens),
    'complete batch net',
  )
  if (input.exhausted)
    return Object.freeze({ allowed: false, netTokens, reason: 'hard-exhaustion' })
  if (netTokens <= 0) return Object.freeze({ allowed: false, netTokens, reason: 'nonpositive-net' })
  if (input.force) return Object.freeze({ allowed: true, netTokens, reason: 'force' })
  const Hmin = comparisonAmount(input.Hmin)
  if (Hmin === null || input.K.amount === null)
    return Object.freeze({ allowed: false, netTokens, reason: 'economic-unknown' })
  const allowed = exceedsDecisionThreshold(input.Hmin, input.K, input.lowerTolerance)
  return Object.freeze({
    allowed,
    netTokens,
    reason: allowed ? 'economic-threshold' : 'below-threshold',
  })
}
