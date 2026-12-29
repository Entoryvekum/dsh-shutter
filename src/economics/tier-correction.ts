import { correctedTokens } from './token-correction.js'
import { isSafeInteger } from '../validation.js'
import { activityBasis } from '../storage/primitives.js'
import type {
  ActivityBasis,
  ActivityId,
  BlockNumber,
  EconomicStatus,
  RouteId,
} from '../storage/primitives.js'
import type { PriceRule, PriceTier, TierBoundary } from '../storage/accounting/economic-model.js'
import { validatePriceRule } from './prices.js'

/** The original next-tier sample, never the larger final downgrade's reduction. */
export interface TierCorrectionTarget {
  readonly blockNumber: BlockNumber
  readonly measurementActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly reclaimableTokens: number
}

/** All inputs belong to one already fixed business view; no live state is read. */
export interface TierCorrectionInput {
  /** Economic evidence bound b_E; the fixed task content can have an older b_I. */
  readonly basisActivityId: ActivityBasis
  readonly routeId: RouteId | null
  readonly enrollmentActivityId: ActivityId
  readonly receiptActivityId: ActivityId | null
  readonly price: PriceRule | null
  readonly targets: readonly TierCorrectionTarget[]
  readonly beforeTokens: number
  readonly afterTokens: number | null
}

export interface TierCorrectionSupport {
  readonly supportStartActivityId: ActivityBasis | null
  readonly reclaimableTokens: number
  readonly tierOrdinals: readonly number[]
  /** A pure query explanation, never a stored completion or execution stage. */
  readonly notApplicableReason:
    | 'empty-targets'
    | 'nonpositive-original-reduction'
    | 'nondecreasing-plan'
    | 'no-current-threshold'
    | null
}

/** An indexed predecessor, including its exact query bound and original row. */
export interface TierOrdinalPredecessor {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId
  readonly boundActivityId: ActivityBasis
  readonly inclusive: boolean
  readonly settlementActivityId: ActivityId | null
  readonly ordinal: number
}

type HotEvidence = Pick<TierBoundary, 'inputTokens' | 'normalMissTokens' | 'hotReferenceInputHash'>

export interface TierLocalOutput {
  readonly measurementActivityId: ActivityId
  readonly dependsOnActivityId: ActivityId
  readonly reasoningTokens: number
  readonly visibleOutputTokens: number
}

/** A committed first-crossing row, including R-01's permanently unknown row. */
export interface TierBoundaryEvidence extends TierBoundary {
  readonly priorOrdinal: TierOrdinalPredecessor
  readonly output: TierLocalOutput | null
}

/** The unsent fixed context has no output; an old call's output cannot fill it. */
export interface TierPreviewEvidence extends HotEvidence {
  readonly contextMeasurementActivityId: ActivityId
  readonly contextBasisActivityId: ActivityBasis
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId
  readonly resetActivityId: ActivityId
  readonly previousForegroundActivityId: ActivityId | null
  readonly previousInputTokens: number | null
  readonly hotStatus: 'known' | 'unsupported-prefix' | 'unknown' | 'no-prior'
  readonly priorOrdinal: TierOrdinalPredecessor
}

/** A real unclassified settlement cannot be promoted to a fabricated boundary. */
export interface UnclassifiedTierCrossing {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly resetActivityId: ActivityId
  readonly tierOrdinal: number
  readonly sourceSettlementActivityId: ActivityId
}

export interface TierCorrectionEvidence {
  readonly supportOrdinal: TierOrdinalPredecessor | null
  readonly boundaries: readonly TierBoundaryEvidence[]
  readonly preview: TierPreviewEvidence | null
  readonly unclassified: readonly UnclassifiedTierCrossing[]
}

export type TierTermStatus = Extract<
  EconomicStatus,
  'known' | 'not-applicable' | 'unknown' | 'omitted-positive'
>
export interface TierCorrectionTerm {
  readonly tierOrdinal: number
  readonly boundarySettlementActivityId: ActivityId | null
  readonly previewMeasurementActivityId: ActivityId | null
  readonly supportStartActivityId: ActivityBasis
  readonly priorEvidenceCalls: number
  readonly inputTokens: number
  readonly normalMissTokens: number | null
  readonly hotReferenceInputHash: string | null
  readonly outputMeasurementActivityId: ActivityId | null
  readonly termStatus: TierTermStatus
  /** Ephemeral calculation, not an additional stored per-term amount. */
  readonly amount: number | null
}

export interface TierCorrectionBlocker {
  readonly tierOrdinal: number
  readonly sourceSettlementActivityId: ActivityId
  readonly status: 'unknown' | 'omitted-positive'
}

export interface TierCorrectionResult {
  readonly modelRule: 'common-support-v1'
  readonly status: Extract<
    EconomicStatus,
    'approximate' | 'not-applicable' | 'unknown' | 'omitted-positive'
  >
  readonly amount: number | null
  readonly knownSubtotal: number
  /** Null means a necessary original price is unknown, not an empty tier set. */
  readonly support: TierCorrectionSupport | null
  readonly terms: readonly TierCorrectionTerm[]
  readonly blockers: readonly TierCorrectionBlocker[]
}

function integer(value: number, minimum: number, name: string): number {
  if (!isSafeInteger(value, minimum, 'reject')) {
    throw new TypeError(`Invalid ${name}`)
  }
  return value
}

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new TypeError(`Invalid ${name}`)
  return value
}

function exact(value: bigint, name: string): number {
  const result = Number(value)
  if (!Number.isSafeInteger(result)) throw new TypeError(`Unsafe ${name}`)
  return result
}

/** Pure original-sample support; the two sets only validate this invocation's targets. */
function targetSupport(input: TierCorrectionInput): { start: number; reclaimableTokens: number } {
  const blocks = new Set<number>()
  const measurements = new Set<number>()
  let start: number = input.receiptActivityId ?? input.enrollmentActivityId
  let sum = 0n
  for (const target of input.targets) {
    integer(target.blockNumber, 1, 'target block')
    integer(target.measurementActivityId, 1, 'target measurement')
    integer(target.basisActivityId, 0, 'target basis')
    integer(target.reclaimableTokens, -Number.MAX_SAFE_INTEGER, 'original reclaimable tokens')
    if (blocks.has(target.blockNumber) || measurements.has(target.measurementActivityId)) {
      throw new Error('Repeated target sample')
    }
    if (target.basisActivityId > input.basisActivityId) {
      throw new Error('Target exceeds the fixed view')
    }
    // A new hypothetical sample can be accepted after b while answering its original s<=b.
    if (target.basisActivityId >= target.measurementActivityId) {
      throw new Error('Target sample must follow its theoretical basis')
    }
    blocks.add(target.blockNumber)
    measurements.add(target.measurementActivityId)
    start = Math.max(start, target.basisActivityId)
    sum += BigInt(target.reclaimableTokens)
  }
  return { start, reclaimableTokens: exact(sum, 'original reduction sum') }
}

/** Pure support selection; null forbids planning ordinal reads with an unknown price. */
export function readTierSupport(input: TierCorrectionInput): TierCorrectionSupport | null {
  integer(input.basisActivityId, 0, 'basis')
  if (input.routeId === null) {
    if (input.price !== null)
      throw new Error('Unregistered scheduling route cannot have an adopted price')
  } else {
    integer(input.routeId, 1, 'route')
  }
  integer(input.enrollmentActivityId, 1, 'enrollment')
  integer(input.beforeTokens, 0, 'before tokens')
  if (input.enrollmentActivityId > input.basisActivityId) {
    throw new Error('Enrollment exceeds the fixed view')
  }
  if (input.receiptActivityId !== null) {
    integer(input.receiptActivityId, 1, 'receipt')
    if (
      input.receiptActivityId < input.enrollmentActivityId ||
      input.receiptActivityId > input.basisActivityId
    ) {
      throw new Error('Receipt is outside the managed fixed view')
    }
  }
  if (input.targets.length === 0)
    return Object.freeze({
      supportStartActivityId: null,
      reclaimableTokens: 0,
      tierOrdinals: Object.freeze([]),
      notApplicableReason: 'empty-targets',
    })
  if (input.afterTokens === null) {
    throw new Error('A nonempty downgrade set requires its measured plan')
  }
  integer(input.afterTokens, 0, 'after tokens')
  const { start, reclaimableTokens } = targetSupport(input)
  // A real crossing has threshold<=L_b; X<=0 cannot satisfy L_b-X<threshold.
  // A nondecreasing current plan independently cannot cross any threshold down.
  if (reclaimableTokens <= 0 || input.afterTokens >= input.beforeTokens)
    return Object.freeze({
      supportStartActivityId: null,
      reclaimableTokens,
      tierOrdinals: Object.freeze([]),
      notApplicableReason:
        reclaimableTokens <= 0 ? 'nonpositive-original-reduction' : 'nondecreasing-plan',
    })
  const price = input.price
  if (price === null) return null
  validatePriceRule(price)
  if (price.routeId !== input.routeId || price.activityId > input.basisActivityId) {
    throw new Error('Price differs from the fixed route or view')
  }
  const tierOrdinals = price.tiers
    .slice(1)
    .filter(
      (tier) =>
        correctedTokens(input.afterTokens!, price.tokenCorrection) < tier.lowerBoundTokens &&
        tier.lowerBoundTokens <= correctedTokens(input.beforeTokens, price.tokenCorrection),
    )
    .map((tier) => tier.tierOrdinal)
  return Object.freeze({
    supportStartActivityId: activityBasis(Math.max(start, price.activityId)),
    reclaimableTokens,
    tierOrdinals: Object.freeze(tierOrdinals),
    notApplicableReason: tierOrdinals.length === 0 ? 'no-current-threshold' : null,
  })
}

function ordinal(
  value: TierOrdinalPredecessor,
  input: TierCorrectionInput,
  bound: number,
  inclusive: boolean,
): number {
  if (
    value.routeId !== input.routeId ||
    value.priceActivityId !== input.price!.activityId ||
    value.boundActivityId !== bound ||
    value.inclusive !== inclusive
  ) {
    throw new Error('Evidence ordinal has the wrong route, price or endpoint')
  }
  integer(value.ordinal, 0, 'evidence ordinal')
  if (value.settlementActivityId === null) {
    if (value.ordinal !== 0) throw new Error('An empty predecessor must have ordinal zero')
  } else {
    integer(value.settlementActivityId, 1, 'predecessor settlement')
    if (
      value.ordinal === 0 ||
      value.settlementActivityId <= input.price!.activityId ||
      value.settlementActivityId > input.basisActivityId ||
      (inclusive ? value.settlementActivityId > bound : value.settlementActivityId >= bound)
    ) {
      throw new Error('Predecessor is outside its endpoint')
    }
  }
  return value.ordinal
}

function hot(value: HotEvidence, status: 'hot-append' | 'unsupported-prefix' | 'unknown'): void {
  integer(value.inputTokens, 0, 'boundary input')
  if (
    value.hotReferenceInputHash !== null &&
    (typeof value.hotReferenceInputHash !== 'string' || value.hotReferenceInputHash.length === 0)
  ) {
    throw new TypeError('Invalid hot reference hash')
  }
  if (status === 'hot-append') {
    if (value.normalMissTokens === null || value.hotReferenceInputHash === null) {
      throw new Error('Hot append lacks its comparison evidence')
    }
    integer(value.normalMissTokens, 0, 'normal miss tokens')
    if (value.normalMissTokens > value.inputTokens) {
      throw new Error('Normal misses exceed the full input')
    }
  } else if (
    (status !== 'unsupported-prefix' && status !== 'unknown') ||
    value.normalMissTokens !== null
  ) {
    throw new Error('Invalid unavailable hot evidence')
  }
}

interface Jump {
  readonly hit: number
  readonly miss: number
  readonly output: number
}

function jump(before: PriceTier, after: PriceTier): Jump {
  return {
    hit: after.hitPrice - before.hitPrice,
    miss: after.missPrice - after.hitPrice - (before.missPrice - before.hitPrice),
    output: after.outputPrice - before.outputPrice,
  }
}

function component(calls: number, tokens: number, price: number): number {
  if (price === 0) return 0
  return finite(exact(BigInt(calls) * BigInt(tokens), 'weighted tokens') * price, 'boundary amount')
}

function amount(
  calls: number,
  value: HotEvidence,
  output: number | null,
  prices: Jump,
): number | null {
  if (calls === 0) return 0
  if (prices.output !== 0 && output === null) return null
  return finite(
    finite(
      component(calls, value.inputTokens, prices.hit) +
        component(calls, value.normalMissTokens!, prices.miss),
      'boundary input amount',
    ) + component(calls, output ?? 0, prices.output),
    'boundary amount',
  )
}

/** Pure lower bound over all allowed missing G/O; never fills a missing reading. */
function nonnegative(prices: Jump, value: HotEvidence | null, output: number | null): boolean {
  if (output === null && prices.output < 0) return false
  const outputBound = output === null ? 0 : finite(output * prices.output, 'output lower bound')
  if (value === null) {
    return (
      finite(prices.hit + Math.min(0, prices.miss), 'unknown input coefficient') >= 0 &&
      outputBound >= 0
    )
  }
  const inputBound =
    value.normalMissTokens === null
      ? finite(value.inputTokens * (prices.hit + Math.min(0, prices.miss)), 'input lower bound')
      : finite(
          finite(value.inputTokens * prices.hit, 'hit lower bound') +
            finite(value.normalMissTokens * prices.miss, 'miss lower bound'),
          'input lower bound',
        )
  return finite(inputBound + outputBound, 'boundary lower bound') >= 0
}

function result(
  support: TierCorrectionSupport | null,
  terms: readonly TierCorrectionTerm[],
  blockers: readonly TierCorrectionBlocker[],
): TierCorrectionResult {
  let subtotal = 0
  let applies = false
  let missing = false
  let unsafe = false
  for (const term of terms) {
    if (term.termStatus === 'not-applicable') continue
    applies = true
    if (term.termStatus === 'known') {
      subtotal = finite(subtotal + term.amount!, 'J subtotal')
    } else {
      missing = true
      unsafe ||= term.termStatus === 'unknown'
    }
  }
  for (const blocker of blockers) {
    applies = true
    missing = true
    unsafe ||= blocker.status === 'unknown'
  }
  const status =
    support === null
      ? 'unknown'
      : !applies
        ? 'not-applicable'
        : unsafe
          ? 'unknown'
          : missing
            ? 'omitted-positive'
            : 'approximate'
  return Object.freeze({
    modelRule: 'common-support-v1',
    status,
    amount: status === 'approximate' ? subtotal : null,
    knownSubtotal: subtotal,
    support,
    terms: Object.freeze([...terms]),
    blockers: Object.freeze([...blockers]),
  })
}

type ReadOrdinal = (value: TierOrdinalPredecessor, bound: number, inclusive: boolean) => number

type LocalOutput = {
  readonly measurementActivityId: ActivityId
  readonly tokens: number
}

/** Witness maps belong only to this pure invocation and span every supplied tier. */
function ordinalReader(input: TierCorrectionInput): ReadOrdinal {
  const queryWitnesses = new Map<string, string>()
  const sourceWitnesses = new Map<number, number>()
  return (value, bound, inclusive) => {
    const count = ordinal(value, input, bound, inclusive)
    const key = `${bound}:${inclusive}`
    const witness = `${count}:${value.settlementActivityId}`
    if (queryWitnesses.has(key) && queryWitnesses.get(key) !== witness) {
      throw new Error('Conflicting ordinal predecessor reads')
    }
    queryWitnesses.set(key, witness)
    if (value.settlementActivityId !== null) {
      const prior = sourceWitnesses.get(value.settlementActivityId)
      if (prior !== undefined && prior !== count) {
        throw new Error('A settlement changed its price ordinal')
      }
      sourceWitnesses.set(value.settlementActivityId, count)
    }
    return count
  }
}

/** Validate identity before ignoring a foreign row; its remaining body is not consumed. */
function matchesBoundary(
  boundary: TierBoundaryEvidence,
  input: TierCorrectionInput,
  price: PriceRule,
  reset: ActivityId,
): boolean {
  integer(boundary.routeId, 1, 'boundary route')
  integer(boundary.priceActivityId, 1, 'boundary price')
  integer(boundary.resetActivityId, 1, 'boundary reset')
  integer(boundary.tierOrdinal, 0, 'boundary tier')
  return (
    boundary.routeId === input.routeId &&
    boundary.priceActivityId === price.activityId &&
    boundary.resetActivityId === reset
  )
}

/** Compare only already supplied facts; no witness or ownership escapes this invocation. */
function recordHotWitness(boundary: TierBoundaryEvidence, witnesses: Map<number, string>): void {
  const end = boundary.crossingSettlementActivityId
  const witness = JSON.stringify([
    boundary.inputTokens,
    boundary.normalMissTokens,
    boundary.hotReferenceInputHash,
    boundary.supportStatus,
  ])
  if (witnesses.has(end) && witnesses.get(end) !== witness) {
    throw new Error('One call has conflicting hot boundary vectors')
  }
  witnesses.set(end, witness)
}

/** Invocation-local indexes check one actual output per end and one source per measurement. */
function recordLocalOutput(
  boundary: TierBoundaryEvidence,
  witnesses: Map<number, string>,
  localOutputs: Map<number, LocalOutput>,
): void {
  if (boundary.output === null) return
  const output = boundary.output
  const end = boundary.crossingSettlementActivityId
  integer(output.measurementActivityId, 1, 'local output measurement')
  integer(output.reasoningTokens, 0, 'local reasoning')
  integer(output.visibleOutputTokens, 0, 'local visible output')
  if (output.dependsOnActivityId !== end) throw new Error('Output belongs to another call end')
  // Order is necessary; the loader still validates actual activity kinds/FKs.
  if (output.measurementActivityId <= end) {
    throw new Error('Output measurement must follow its call end')
  }
  const witness = JSON.stringify([end, output.reasoningTokens, output.visibleOutputTokens])
  if (
    witnesses.has(output.measurementActivityId) &&
    witnesses.get(output.measurementActivityId) !== witness
  ) {
    throw new Error('One local output measurement has conflicting source or components')
  }
  const priorOutput = localOutputs.get(end)
  if (
    priorOutput !== undefined &&
    priorOutput.measurementActivityId !== output.measurementActivityId
  ) {
    throw new Error('One call end has conflicting local output measurements')
  }
  witnesses.set(output.measurementActivityId, witness)
  localOutputs.set(end, {
    measurementActivityId: output.measurementActivityId,
    tokens: exact(
      BigInt(output.reasoningTokens) + BigInt(output.visibleOutputTokens),
      'local output tokens',
    ),
  })
}

/** All matching rows are validated, including thresholds outside current support. */
function collectBoundaries(
  input: TierCorrectionInput,
  price: PriceRule,
  reset: ActivityId,
  tiers: ReadonlyMap<number, PriceTier>,
  boundaries: readonly TierBoundaryEvidence[],
) {
  const current = new Map<number, TierBoundaryEvidence>()
  const hotWitnesses = new Map<number, string>()
  const outputWitnesses = new Map<number, string>()
  const localOutputs = new Map<number, LocalOutput>()
  for (const boundary of boundaries) {
    if (!matchesBoundary(boundary, input, price, reset)) continue
    integer(boundary.crossingSettlementActivityId, 1, 'crossing settlement')
    if (
      boundary.crossingSettlementActivityId <= Math.max(reset, price.activityId) ||
      boundary.crossingSettlementActivityId > input.basisActivityId
    ) {
      throw new Error('Boundary exceeds its price, cycle or fixed view')
    }
    if (current.has(boundary.tierOrdinal)) {
      throw new Error('Repeated first crossing in one price and receipt cycle')
    }
    const tier = tiers.get(boundary.tierOrdinal)
    if (
      tier === undefined ||
      tier.lowerBoundTokens === 0 ||
      correctedTokens(boundary.inputTokens, price.tokenCorrection) < tier.lowerBoundTokens
    ) {
      throw new Error('Boundary has no valid crossed threshold')
    }
    hot(boundary, boundary.supportStatus)
    if (
      boundary.supportStatus === 'hot-append' &&
      correctedTokens(boundary.inputTokens - boundary.normalMissTokens!, price.tokenCorrection) >=
        tier.lowerBoundTokens
    ) {
      throw new Error('Hot boundary reference already reached its threshold')
    }
    recordHotWitness(boundary, hotWitnesses)
    recordLocalOutput(boundary, outputWitnesses, localOutputs)
    current.set(boundary.tierOrdinal, boundary)
  }
  return { current, localOutputs }
}

/** Pure preview validation runs after all real boundary facts and before blockers. */
function validatePreview(
  input: TierCorrectionInput,
  price: PriceRule,
  reset: ActivityId,
  preview: TierPreviewEvidence | null,
): void {
  if (preview === null) return
  integer(preview.contextMeasurementActivityId, 1, 'preview measurement')
  integer(preview.contextBasisActivityId, 0, 'preview content basis')
  if (
    preview.contextBasisActivityId > input.basisActivityId ||
    preview.contextBasisActivityId >= preview.contextMeasurementActivityId
  ) {
    throw new Error('Preview context has a future basis or does not follow its original content')
  }
  if (
    preview.routeId !== input.routeId ||
    preview.priceActivityId !== price.activityId ||
    preview.resetActivityId !== reset ||
    preview.inputTokens !== input.beforeTokens
  ) {
    throw new Error('Preview differs from the fixed context')
  }
  if (preview.hotStatus === 'no-prior') {
    if (
      preview.previousForegroundActivityId !== null ||
      preview.previousInputTokens !== null ||
      preview.normalMissTokens !== null ||
      preview.hotReferenceInputHash !== null
    ) {
      throw new Error('No-prior preview has a reference')
    }
  } else {
    if (preview.previousForegroundActivityId === null) {
      throw new Error('Preview lacks its foreground reference')
    }
    integer(preview.previousForegroundActivityId, 1, 'preview foreground reference')
    if (
      preview.previousForegroundActivityId <= Math.max(reset, price.activityId) ||
      preview.previousForegroundActivityId > input.basisActivityId
    ) {
      throw new Error('Preview reference exceeds its price, cycle or fixed view')
    }
    if (preview.previousInputTokens !== null) {
      integer(preview.previousInputTokens, 0, 'previous foreground length')
    }
    hot(preview, preview.hotStatus === 'known' ? 'hot-append' : preview.hotStatus)
    if (
      preview.hotStatus === 'known' &&
      (preview.previousInputTokens === null ||
        preview.inputTokens - preview.previousInputTokens !== preview.normalMissTokens)
    ) {
      throw new Error('Preview hot growth differs from its reference')
    }
  }
}

/** Groups only supplied settlement facts; it never fabricates a first crossing. */
function groupUnclassified(
  input: TierCorrectionInput,
  price: PriceRule,
  reset: ActivityId,
  tiers: ReadonlyMap<number, PriceTier>,
  sources: readonly UnclassifiedTierCrossing[],
): ReadonlyMap<number, readonly UnclassifiedTierCrossing[]> {
  const groups = new Map<number, UnclassifiedTierCrossing[]>()
  for (const source of sources) {
    integer(source.routeId, 1, 'unclassified route')
    integer(source.resetActivityId, 1, 'unclassified reset')
    integer(source.tierOrdinal, 0, 'unclassified tier')
    if (source.priceActivityId !== null) integer(source.priceActivityId, 1, 'unclassified price')
    if (
      source.routeId !== input.routeId ||
      source.resetActivityId !== reset ||
      (source.priceActivityId !== null && source.priceActivityId !== price.activityId)
    )
      continue
    const tier = tiers.get(source.tierOrdinal)
    integer(source.sourceSettlementActivityId, 1, 'unclassified settlement')
    if (
      tier === undefined ||
      tier.lowerBoundTokens === 0 ||
      source.sourceSettlementActivityId <= Math.max(reset, price.activityId) ||
      source.sourceSettlementActivityId > input.basisActivityId
    ) {
      throw new Error('Unclassified settlement exceeds its threshold, cycle or fixed view')
    }
    const group = groups.get(source.tierOrdinal) ?? []
    group.push(source)
    groups.set(source.tierOrdinal, group)
  }
  return groups
}

/** Missing preview length adds only an ephemeral calculation blocker, never a stored fact. */
function blockedCrossings(
  tier: PriceTier,
  preview: TierPreviewEvidence | null,
  unclassified: ReadonlyMap<number, readonly UnclassifiedTierCrossing[]>,
  price: PriceRule,
  reset: ActivityId,
): readonly UnclassifiedTierCrossing[] {
  const blocked = [...(unclassified.get(tier.tierOrdinal) ?? [])]
  if (
    preview !== null &&
    preview.hotStatus !== 'no-prior' &&
    preview.previousInputTokens === null &&
    !blocked.some(
      (source) => source.sourceSettlementActivityId === preview.previousForegroundActivityId,
    )
  ) {
    blocked.push({
      routeId: price.routeId,
      priceActivityId: price.activityId,
      resetActivityId: reset,
      tierOrdinal: tier.tierOrdinal,
      sourceSettlementActivityId: preview.previousForegroundActivityId!,
    })
  }
  return blocked
}

interface TermInputs {
  readonly input: TierCorrectionInput
  readonly support: TierCorrectionSupport
  readonly evidence: TierCorrectionEvidence
  readonly readOrdinal: ReadOrdinal
  readonly baseOrdinal: number
  readonly preview: TierPreviewEvidence | null
  readonly localOutputs: ReadonlyMap<number, LocalOutput>
}

/** One tier's pure calculation retains the real-boundary/unsent-preview endpoint distinction. */
function readTerm(
  values: TermInputs,
  tier: PriceTier,
  prices: Jump,
  boundary: TierBoundaryEvidence | undefined,
): TierCorrectionTerm | null {
  const { input, support, evidence, readOrdinal, baseOrdinal, preview, localOutputs } = values
  const start = support.supportStartActivityId!
  const correction = input.price!.tokenCorrection
  const isPreview =
    boundary === undefined &&
    preview !== null &&
    preview.hotStatus !== 'no-prior' &&
    preview.previousInputTokens !== null &&
    correctedTokens(preview.previousInputTokens, correction) < tier.lowerBoundTokens
  if (boundary === undefined && !isPreview) return null
  const source = boundary ?? preview!
  const position = boundary?.crossingSettlementActivityId ?? input.basisActivityId
  if (boundary !== undefined && position <= start) return null
  if (
    correctedTokens(Math.max(0, source.inputTokens - support.reclaimableTokens), correction) >=
    tier.lowerBoundTokens
  ) {
    return null
  }
  const count = readOrdinal(source.priorOrdinal, position, boundary === undefined) - baseOrdinal
  if (count < 0) throw new Error('Boundary ordinal precedes its support ordinal')
  if (
    (count === 0 &&
      source.priorOrdinal.settlementActivityId !== evidence.supportOrdinal!.settlementActivityId) ||
    (count > 0 &&
      evidence.supportOrdinal!.settlementActivityId !== null &&
      source.priorOrdinal.settlementActivityId! <= evidence.supportOrdinal!.settlementActivityId)
  ) {
    throw new Error('Ordinal progress differs from its settlement sources')
  }
  const output =
    boundary === undefined ? undefined : localOutputs.get(boundary.crossingSettlementActivityId)
  // Keep the durable crossing witness raw. Charge the same rounded endpoints as the local bill.
  const inputTokens = correctedTokens(source.inputTokens, correction)
  const priced = {
    ...source,
    inputTokens,
    normalMissTokens:
      source.normalMissTokens === null
        ? null
        : inputTokens - correctedTokens(source.inputTokens - source.normalMissTokens, correction),
  }
  const outputTokens = output === undefined ? null : correctedTokens(output.tokens, correction)
  const outputMeasurement = output?.measurementActivityId ?? null
  const status =
    boundary?.supportStatus ?? (preview!.hotStatus === 'known' ? 'hot-append' : preview!.hotStatus)
  const value = status === 'hot-append' ? amount(count, priced, outputTokens, prices) : null
  const termStatus: TierTermStatus =
    status === 'unsupported-prefix'
      ? 'not-applicable'
      : value !== null
        ? 'known'
        : count === 0 || nonnegative(prices, priced, outputTokens)
          ? 'omitted-positive'
          : 'unknown'
  return Object.freeze({
    tierOrdinal: tier.tierOrdinal,
    boundarySettlementActivityId: boundary?.crossingSettlementActivityId ?? null,
    previewMeasurementActivityId:
      boundary === undefined ? preview!.contextMeasurementActivityId : null,
    supportStartActivityId: start,
    priorEvidenceCalls: count,
    inputTokens: source.inputTokens,
    normalMissTokens: source.normalMissTokens,
    hotReferenceInputHash: source.hotReferenceInputHash,
    outputMeasurementActivityId: outputMeasurement,
    termStatus,
    amount: value,
  })
}

/**
 * Pure J calculation over fixed evidence. Storage proves first-crossing uniqueness
 * and supplies indexed price-ordinal predecessors; no business state is mutated.
 * R-01 unknown boundary rows remain terms even if a coefficient would erase G.
 */
export function evaluateTierCorrection(
  input: TierCorrectionInput,
  evidence: TierCorrectionEvidence,
): TierCorrectionResult {
  const support = readTierSupport(input)
  if (
    support === null ||
    support.supportStartActivityId === null ||
    support.tierOrdinals.length === 0
  ) {
    return result(support, [], [])
  }
  const price = input.price!
  const start = support.supportStartActivityId
  const reset = input.receiptActivityId ?? input.enrollmentActivityId
  if (evidence.supportOrdinal === null) throw new Error('Missing support ordinal predecessor')
  const readOrdinal = ordinalReader(input)
  const baseOrdinal = readOrdinal(evidence.supportOrdinal, start, true)
  const tiers = new Map(price.tiers.map((tier) => [tier.tierOrdinal, tier]))
  const supported = new Set(support.tierOrdinals)
  const { current, localOutputs } = collectBoundaries(
    input,
    price,
    reset,
    tiers,
    evidence.boundaries,
  )
  const preview = evidence.preview
  validatePreview(input, price, reset, preview)
  const unclassified = groupUnclassified(input, price, reset, tiers, evidence.unclassified)
  const values: TermInputs = {
    input,
    support,
    evidence,
    readOrdinal,
    baseOrdinal,
    preview,
    localOutputs,
  }
  const terms: TierCorrectionTerm[] = []
  const blockers: TierCorrectionBlocker[] = []
  for (const [index, tier] of price.tiers.entries()) {
    if (!supported.has(tier.tierOrdinal)) continue
    const prices = jump(price.tiers[index - 1]!, tier)
    const boundary = current.get(tier.tierOrdinal)
    const blocked = blockedCrossings(tier, preview, unclassified, price, reset)
    if (boundary === undefined && support.reclaimableTokens > 0 && blocked.length !== 0) {
      for (const source of blocked) {
        blockers.push(
          Object.freeze({
            tierOrdinal: tier.tierOrdinal,
            sourceSettlementActivityId: source.sourceSettlementActivityId,
            status:
              source.priceActivityId !== null && nonnegative(prices, null, null)
                ? 'omitted-positive'
                : 'unknown',
          }),
        )
      }
      continue
    }
    const term = readTerm(values, tier, prices, boundary)
    if (term !== null) terms.push(term)
  }
  return result(support, terms, blockers)
}
