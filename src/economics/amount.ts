import { isSafeInteger } from '../validation.js'
import type { EconomicStatus } from '../storage/primitives.js'

/** A calculation result, never a stored replacement for its source facts. */
export interface EconomicAmount {
  readonly status: EconomicStatus
  readonly amount: number | null
  readonly knownSubtotal: number
}

/** Pure numeric boundary checks; failures are damaged inputs, not missing evidence. */
export function integer(value: number, field: string, minimum = 0): number {
  if (!isSafeInteger(value, minimum, 'reject')) throw new TypeError(`Invalid ${field}`)
  return value
}

export function signedInteger(value: number, field: string): number {
  return integer(value, field, -Number.MAX_SAFE_INTEGER)
}

export function exactInteger(value: bigint, field: string): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new RangeError(`Unsafe ${field}`)
  return number
}

/** Pure currency arithmetic. Negative estimates are legal; infinity is not. */
export function finiteAmount(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new RangeError(`Non-finite ${field}`)
  return value === 0 ? 0 : value
}

export function knownAmount(
  value: number,
  status: 'known' | 'approximate' = 'known',
): EconomicAmount {
  const amount = finiteAmount(value, 'economic amount')
  return Object.freeze({ status, amount, knownSubtotal: amount })
}

export function unknownAmount(knownSubtotal: number): EconomicAmount {
  return Object.freeze({
    status: 'unknown',
    amount: null,
    knownSubtotal: finiteAmount(knownSubtotal, 'known subtotal'),
  })
}

export function notApplicableAmount(): EconomicAmount {
  return Object.freeze({ status: 'not-applicable', amount: null, knownSubtotal: 0 })
}

/** Pure validation of an already calculated result; this never promotes a subtotal to a total. */
export function validateAmount(value: EconomicAmount): void {
  finiteAmount(value.knownSubtotal, 'known subtotal')
  switch (value.status) {
    case 'known':
    case 'approximate':
      if (
        value.amount === null ||
        finiteAmount(value.amount, 'complete amount') !== value.knownSubtotal
      ) {
        throw new Error('Complete amount differs from its subtotal')
      }
      return
    case 'unknown':
    case 'omitted-positive':
      if (value.amount !== null) throw new Error('Incomplete economic amount must remain null')
      return
    case 'not-applicable':
      if (value.amount !== null || value.knownSubtotal !== 0)
        throw new Error('Inapplicable amount has a contribution')
      return
    default:
      throw new Error('Unknown economic status')
  }
}

/** Only an explicitly proved omitted-positive lower bound may use its known part for comparison. */
export function comparisonAmount(value: EconomicAmount): number | null {
  validateAmount(value)
  if (value.status === 'known' || value.status === 'approximate') return value.amount
  return value.status === 'omitted-positive' ? value.knownSubtotal : null
}

/** Pure K invariant: F and every δR are nonnegative, including any known part of an incomplete K. */
export function validateSetupCost(value: EconomicAmount): void {
  validateAmount(value)
  if (
    value.status === 'omitted-positive' ||
    value.knownSubtotal < 0 ||
    (value.amount !== null && value.amount < 0)
  ) {
    throw new Error(
      'Setup cost and its known subtotal must be nonnegative and cannot omit unknown contributions',
    )
  }
}
