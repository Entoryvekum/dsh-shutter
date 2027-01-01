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
  readonly J: EconomicAmount
  readonly Bnow: EconomicAmount
  readonly Hquality: EconomicAmount
}
export interface EconomicComparison {
  /** Policy comparison quantities, not assertions that an ignored unknown quality term became zero. */
  readonly H: EconomicAmount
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
  const terms = [input.Hkv, input.J, input.Bnow, input.Hquality]
  for (const term of terms) validateAmount(term)
  if ([input.Hkv, input.Bnow, input.Hquality].some((term) => term.status === 'omitted-positive')) {
    throw new Error('Only J may omit a proved nonnegative unknown contribution')
  }
  if (terms.every((term) => term.status === 'not-applicable')) {
    return Object.freeze({
      H: notApplicableAmount(),
      qualityIgnored: false,
    })
  }
  if ([input.Hkv, input.Bnow].some((term) => term.status === 'not-applicable')) {
    throw new Error(
      'Waiting and cache benefits cannot mix an empty downgrade scope with nonempty economics',
    )
  }
  const qualityIgnored = input.Hquality.status === 'unknown'
  const H = sumPolicyTerms([
    input.Hkv,
    input.J,
    input.Bnow,
    ...(qualityIgnored ? [] : [input.Hquality]),
  ])
  return Object.freeze({ H, qualityIgnored })
}

/** Precheck only. The prior economic refusal changes the cost hurdle, never the benefit. */
export function decisionThreshold(
  H: EconomicAmount,
  K: EconomicAmount,
  retry: boolean,
  upper: number,
) {
  validateAmount(H)
  validateSetupCost(K)
  if (finiteAmount(upper, 'upper tolerance') < 0) throw new Error('Invalid upper tolerance')
  const benefit = comparisonAmount(H)
  const cost = comparisonAmount(K)
  const threshold =
    cost === null ? null : finiteAmount(retry ? (1 + upper) * cost : cost, 'decision threshold')
  return {
    benefit,
    threshold,
    exceeded: benefit !== null && threshold !== null && benefit > threshold,
  }
}

export interface EconomicAuthorizationInput {
  readonly downgradeCount: number
  /** Actual measured complete task I and its complete same-I plan; never the sum of block differences. */
  readonly beforeTokens: number
  readonly afterTokens: number | null
  readonly force: boolean
  readonly exhausted: boolean
  readonly H: EconomicAmount
  readonly K: EconomicAmount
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
  validateAmount(input.H)
  validateSetupCost(input.K)
  if (typeof input.force !== 'boolean' || typeof input.exhausted !== 'boolean')
    throw new TypeError('Invalid authorization intent or exhaustion')
  if (input.downgradeCount === 0) {
    if (input.H.status !== 'not-applicable' || input.K.status !== 'not-applicable')
      throw new Error('Empty downgrades require inapplicable economics')
    return Object.freeze({ allowed: false, netTokens: null, reason: 'empty-targets' })
  }
  if (input.H.status === 'not-applicable' || input.K.status === 'not-applicable')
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
  const H = comparisonAmount(input.H)
  if (H === null || input.K.amount === null)
    return Object.freeze({ allowed: false, netTokens, reason: 'economic-unknown' })
  const allowed = H > input.K.amount
  return Object.freeze({
    allowed,
    netTokens,
    reason: allowed ? 'economic-threshold' : 'below-threshold',
  })
}
