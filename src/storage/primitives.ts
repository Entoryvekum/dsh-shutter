import { isSafeInteger } from '../validation.js'

/** Scalar orders and closed vocabulary. Pure checks only; no DTO, SQL or resource dependency. */
/** The two persisted orders are distinct; range positions need not name an existing row. */
declare const activityIdBrand: unique symbol

declare const rawSeqBrand: unique symbol

declare const rawCutBrand: unique symbol

declare const activityBasisBrand: unique symbol

declare const storageRootBrand: unique symbol

declare const blockNumberBrand: unique symbol

declare const routeIdBrand: unique symbol

export type ActivityId = number & { readonly [activityIdBrand]: true }

export type RawSeq = number & { readonly [rawSeqBrand]: true }

export type RawCut = number & { readonly [rawCutBrand]: true }

export type ActivityBasis = number & { readonly [activityBasisBrand]: true }

export type StorageRoot = string & { readonly [storageRootBrand]: true }

export type BlockNumber = number & { readonly [blockNumberBrand]: true }

export type RouteId = number & { readonly [routeIdBrand]: true }

export const ACTIVITY_KINDS = [
  'raw-event',
  'enrollment',
  'block-seal',
  'foreground-request-start',
  'foreground-request-end',
  'summary-batch-start',
  'summary-batch-end',
  'maintenance-call-start',
  'maintenance-call-end',
  'summary-validation',
  'decision-task-start',
  'decision',
  'local-measurement',
  'foreground-history-measurement',
  'block-measurement',
  'provider-measurement',
  'block-expiry',
  'price-adoption',
  'maintenance-instruction',
  'before-adoption',
] as const

export type ActivityKind = (typeof ACTIVITY_KINDS)[number]

/** Pure boundary checks. A zero basis/cut is legal even though an activity identity starts at one. */
export function activityId(value: number): ActivityId {
  if (!isSafeInteger(value, 1, 'allow')) throw new TypeError('Invalid activity identity')
  return value as ActivityId
}

export function rawSeq(value: number): RawSeq {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid raw sequence')
  return value as RawSeq
}

export function rawCut(value: number): RawCut {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid raw range end')
  return value as RawCut
}

export function activityBasis(value: number): ActivityBasis {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid activity basis')
  return value as ActivityBasis
}

export function blockNumber(value: number): BlockNumber {
  if (!isSafeInteger(value, 1, 'allow')) throw new TypeError('Invalid block number')
  return value as BlockNumber
}

export function routeId(value: number): RouteId {
  if (!isSafeInteger(value, 1, 'allow')) throw new TypeError('Invalid route identity')
  return value as RouteId
}

export type BlockRepresentation = 'raw' | 'reduced' | 'minimal' | 'hidden'

export type RetentionLevel = 0 | 1 | 2 | 3 | 4

export type FinalRetentionLevel = Exclude<RetentionLevel, 0>

export type CallPurpose = 'foreground' | 'summary' | 'decision'

export type EconomicStatus =
  'known' | 'not-applicable' | 'unknown' | 'approximate' | 'omitted-positive'

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue }
