import { correctedTokens } from './token-correction.js'
import { activityBasis, activityId, routeId } from '../storage/primitives.js'
import type {
  ActivityBasis,
  ActivityId,
  BlockNumber,
  BlockRepresentation,
  RouteId,
} from '../storage/primitives.js'
import type {
  BlockSample,
  CacheAlternative,
  PriceRule,
} from '../storage/accounting/economic-model.js'
import { selectPriceTier } from '../storage/accounting/price-rule.js'
import {
  exactInteger,
  finiteAmount,
  integer,
  knownAmount,
  notApplicableAmount,
  unknownAmount,
} from './amount.js'
import type { EconomicAmount } from './amount.js'
import { representationTokens, validateBlockSample } from './volume.js'

export interface CacheTarget {
  readonly distilledReduction?: number
  readonly sample: BlockSample
  readonly targetRepresentation: BlockRepresentation
  readonly rangeStart: number
  readonly rangeEnd: number
}
export interface CacheRoute {
  readonly routeId: RouteId
  readonly price: PriceRule | null
  readonly referenceStatus: 'none' | 'observed' | 'uncertain'
  /** The reader supplies the complete, source-ordered potential-reference set, never just its latest intent. */
  readonly alternatives: readonly CacheAlternative[]
}
export interface CacheEconomicsInput {
  readonly basisActivityId: ActivityBasis
  /** Null is the reader's proved unregistered scheduling route, never an anonymous route row. */
  readonly schedulingRouteId: RouteId | null
  readonly beforeTokens: number
  readonly afterTokens: number | null
  readonly rewritePosition: number | null
  /** Actual source order in the fixed I, including provenance ties. Block number is not a substitute. */
  readonly targets: readonly CacheTarget[]
  readonly routes: readonly CacheRoute[]
}
export interface CacheRouteEvidence {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly postTierOrdinal: number | null
  readonly referenceStatus: CacheRoute['referenceStatus']
  readonly referenceInputHash: string | null
  readonly sharedPrefixTokens: number | null
  readonly rewritePosition: number
  readonly rebuildTokens: number | null
  readonly intersectionStatus: 'none' | 'known' | 'unknown'
  readonly alternatives: readonly CacheAlternative[]
  readonly cost: EconomicAmount
}
export interface UncachedTargetEvidence {
  readonly blockNumber: BlockNumber
  readonly classification: 'uncached' | 'cached' | 'excluded-boundary' | 'unknown'
  readonly rangeStart: number
  readonly rangeEnd: number
}
export interface CacheEconomics {
  readonly modelRule: 'fixed-source-cache-v1'
  readonly Kcache: EconomicAmount
  readonly Bnow: EconomicAmount
  readonly fixedRebuildTokens: number | null
  readonly routes: readonly CacheRouteEvidence[]
  readonly targets: readonly UncachedTargetEvidence[]
}

interface WeightedTarget extends CacheTarget {
  readonly reduction: number
}
const representations: readonly BlockRepresentation[] = [
  'raw',
  'reduced',
  'minimal',
  'distilled',
  'hidden',
]

/** Pure validation of frozen geometry and original samples; it does not capture or repair a model input. */
function targetsAt(input: CacheEconomicsInput): WeightedTarget[] {
  const blocks = new Set<BlockNumber>()
  const measurements = new Set<ActivityId>()
  let previousStart = -1
  return input.targets.map((target) => {
    const sample = target.sample
    validateBlockSample(sample)
    if (
      sample.ratingActivityId === null ||
      sample.basisActivityId > input.basisActivityId ||
      blocks.has(sample.blockNumber) ||
      measurements.has(sample.activityId)
    )
      throw new Error('Cache target lacks one legal original prepared sample')
    const source = representations.indexOf(sample.sourceRepresentation)
    const selected = representations.indexOf(target.targetRepresentation)
    if (source < 0 || selected <= source)
      throw new Error('Cache target must strictly downgrade its source representation')
    if (target.targetRepresentation === 'distilled') {
      if (
        sample.sourceRepresentation !== 'minimal' ||
        !Number.isSafeInteger(target.distilledReduction)
      )
        throw new Error('Expected the signed decision-context reduction of a minimal block')
    } else if (target.distilledReduction !== undefined)
      throw new Error('Unexpected distillation measurement')
    integer(target.rangeStart, 'source range start')
    integer(target.rangeEnd, 'source range end')
    if (
      target.rangeStart < previousStart ||
      target.rangeEnd < target.rangeStart ||
      target.rangeEnd > input.beforeTokens
    ) {
      throw new Error(
        'Source ranges must follow the fixed input order and stay inside its complete encoding',
      )
    }
    previousStart = target.rangeStart
    blocks.add(sample.blockNumber)
    measurements.add(sample.activityId)
    return {
      ...target,
      reduction:
        target.distilledReduction ??
        exactInteger(
          BigInt(representationTokens(sample, sample.sourceRepresentation)) -
            BigInt(representationTokens(sample, target.targetRepresentation)),
          'selected source reduction',
        ),
    }
  })
}

/** Pure shape checks. A genuinely missing comparison remains null; hashes are opaque inspection identities. */
function alternativesAt(route: CacheRoute, beforeTokens: number): readonly CacheAlternative[] {
  if (route.alternatives.length === 0)
    throw new Error('Potential cache references cannot be an empty set')
  let observed = 0
  let none = 0
  let uncertain = 0
  const alternatives = route.alternatives.map((alternative, index) => {
    const { qualification, referenceInputHash: hash, sharedPrefixTokens: c } = alternative
    if (qualification === 'none') {
      none++
      if (index !== 0 || hash !== null || c !== 0)
        throw new Error('No-reference alternative has fabricated comparison evidence or order')
      integer(c, 'no-reference shared prefix')
    } else if (qualification === 'observed' || qualification === 'uncertain') {
      if (qualification === 'observed') {
        observed++
        if (index !== 0 || c === null)
          throw new Error('Observed reference lacks its fixed comparison or order')
      } else uncertain++
      if (c === null) {
        if (hash !== null)
          throw new Error('Unavailable cache comparison has a fabricated partial identity')
      } else {
        integer(c, 'shared complete-input prefix')
        if (c > beforeTokens || typeof hash !== 'string' || hash.length === 0)
          throw new Error('Cache comparison exceeds the fixed input or lacks its identity')
      }
    } else throw new Error('Unknown cache qualification')
    return Object.freeze({ qualification, referenceInputHash: hash, sharedPrefixTokens: c })
  })
  if (route.referenceStatus === 'none') {
    if (none !== 1 || alternatives.length !== 1)
      throw new Error('No-reference route has other potential inputs')
  } else if (route.referenceStatus === 'observed') {
    if (observed !== 1 || alternatives.length !== 1)
      throw new Error('Observed route has unresolved potential inputs')
  } else if (route.referenceStatus === 'uncertain') {
    if (uncertain === 0 || observed + none !== 1 || observed > 1 || none > 1)
      throw new Error('Uncertain route lacks its observed-or-none anchor and unknown intents')
  } else throw new Error('Unknown route reference status')
  return Object.freeze(alternatives)
}

/** Pure equality proof over every legal branch. Null is not an omitted zero branch. */
function commonValue(values: readonly (number | null)[]): number | null {
  const first = values[0]!
  return first !== null && values.every((value) => value === first) ? first : null
}

function classify(target: CacheTarget, c: number | null): UncachedTargetEvidence['classification'] {
  if (c === null) return 'unknown'
  if (target.rangeStart >= c) return 'uncached'
  return target.rangeEnd <= c ? 'cached' : 'excluded-boundary'
}

/**
 * Pure proof for a genuinely unknown c∈[0,L0]. Uncached membership changes only after each rangeStart;
 * zero total alone is insufficient. Equal-start signed differences may cancel without known geometry.
 */
function invariantUncachedReduction(
  targets: readonly WeightedTarget[],
  beforeTokens: number,
): number | null {
  const byStart = new Map<number, bigint>()
  let all = 0n
  for (const target of targets) {
    const value = BigInt(target.reduction)
    byStart.set(target.rangeStart, (byStart.get(target.rangeStart) ?? 0n) + value)
    all += value
  }
  for (const [start, reduction] of byStart)
    if (start < beforeTokens && reduction !== 0n) return null
  return exactInteger(all, 'invariant uncached reduction')
}

function uncachedBenefit(
  targets: readonly WeightedTarget[],
  alternatives: readonly CacheAlternative[],
  delta: number | null,
  beforeTokens: number,
): { amount: EconomicAmount; targets: readonly UncachedTargetEvidence[] } {
  const classes = targets.map(() => new Set<UncachedTargetEvidence['classification']>())
  const reductions: (number | null)[] = []
  let invariant: number | null | undefined
  for (const alternative of alternatives) {
    let sum = 0n
    for (const [index, target] of targets.entries()) {
      const classification = classify(target, alternative.sharedPrefixTokens)
      classes[index]!.add(classification)
      if (delta !== 0 && classification === 'uncached') sum += BigInt(target.reduction)
    }
    if (delta === 0) continue // No unnecessary X is measured or asserted from a zero coefficient.
    if (alternative.sharedPrefixTokens === null) {
      if (invariant === undefined) invariant = invariantUncachedReduction(targets, beforeTokens)
      reductions.push(invariant)
    } else reductions.push(exactInteger(sum, 'uncached source reduction'))
  }
  const evidence = Object.freeze(
    targets.map((target, index) =>
      Object.freeze({
        blockNumber: target.sample.blockNumber,
        classification:
          classes[index]!.size === 1
            ? classes[index]!.values().next().value!
            : ('unknown' as const),
        rangeStart: target.rangeStart,
        rangeEnd: target.rangeEnd,
      }),
    ),
  )
  if (delta === 0 || reductions.every((value) => value === 0))
    return { amount: knownAmount(0), targets: evidence }
  if (delta === null) return { amount: unknownAmount(0), targets: evidence }
  const amounts = reductions.map((value) =>
    value === null ? null : finiteAmount(delta * value, 'uncached benefit'),
  )
  const amount = commonValue(amounts)
  return { amount: amount === null ? unknownAmount(0) : knownAmount(amount), targets: evidence }
}

/** Pure evidence for the scheduling route at its post-plan tier. */
function readCacheRoute(input: CacheEconomicsInput, route: CacheRoute, p: number, fixed: number) {
  const alternatives = alternativesAt(route, input.beforeTokens)
  const price = route.price
  let delta: number | null = null
  let tierOrdinal: number | null = null
  if (price !== null) {
    activityId(price.activityId)
    if (price.routeId !== route.routeId || price.activityId > input.basisActivityId)
      throw new Error('Cache price differs from its route or fixed view')
    const tier = selectPriceTier(price, correctedTokens(input.afterTokens!, price.tokenCorrection))
    // Geometry remains in raw recipe tokens. Convert the per-token premium once for both K and B.
    delta = finiteAmount(
      (tier.missPrice - tier.hitPrice) * (price.tokenCorrection ?? 1),
      'post-plan miss premium',
    )
    tierOrdinal = tier.tierOrdinal
  }
  const rebuilds = alternatives.map((alternative) => {
    if (fixed <= 0 || p >= input.beforeTokens) return 0
    const c = alternative.sharedPrefixTokens
    return c === null ? null : Math.max(0, Math.min(input.beforeTokens - p, fixed, c - p))
  })
  const allZero = rebuilds.every((value) => value === 0)
  const costs = rebuilds.map((value) =>
    delta === 0 || value === 0
      ? 0
      : delta === null || value === null
        ? null
        : finiteAmount(delta * value, 'route cache rebuild cost'),
  )
  const cost = commonValue(costs)
  const c = commonValue(alternatives.map((alternative) => alternative.sharedPrefixTokens))
  const firstHash = alternatives[0]!.referenceInputHash
  const evidence: CacheRouteEvidence = Object.freeze({
    routeId: route.routeId,
    priceActivityId: price?.activityId ?? null,
    postTierOrdinal: tierOrdinal,
    referenceStatus: route.referenceStatus,
    referenceInputHash: alternatives.every(
      (alternative) => alternative.referenceInputHash === firstHash,
    )
      ? firstHash
      : null,
    sharedPrefixTokens: c,
    rewritePosition: p,
    rebuildTokens: commonValue(rebuilds),
    intersectionStatus: allZero
      ? 'none'
      : rebuilds.every((value) => value !== null && value > 0)
        ? 'known'
        : 'unknown',
    alternatives,
    cost: cost === null ? unknownAmount(0) : knownAmount(cost),
  })
  return { evidence, alternatives, delta, price, cost }
}

/**
 * Pure K/B from one fixed input and the reader's complete potential-reference set. No IO, price
 * adoption, cache reset, authorization or persistence happens here. WA02–04 remain explicit model rules.
 */
export function readCacheEconomics(input: CacheEconomicsInput): CacheEconomics {
  activityBasis(input.basisActivityId)
  if (input.schedulingRouteId !== null) routeId(input.schedulingRouteId)
  integer(input.beforeTokens, 'complete before tokens')
  if (input.targets.length === 0)
    return Object.freeze({
      modelRule: 'fixed-source-cache-v1',
      Kcache: notApplicableAmount(),
      Bnow: notApplicableAmount(),
      fixedRebuildTokens: null,
      routes: Object.freeze([]),
      targets: Object.freeze([]),
    })
  if (input.afterTokens === null || input.rewritePosition === null)
    throw new Error(
      'Nonempty cache economics requires the complete measured plan and rewrite position',
    )
  integer(input.afterTokens, 'complete plan tokens')
  integer(input.rewritePosition, 'complete-input rewrite position')
  if (input.rewritePosition > Math.min(input.beforeTokens, input.afterTokens))
    throw new Error('Rewrite position exceeds its complete inputs')
  const targets = targetsAt(input)
  const anchor = targets[0]!.sample
  const p = input.rewritePosition
  const fixed = exactInteger(
    BigInt(representationTokens(anchor, anchor.sourceRepresentation)) -
      BigInt(anchor.prefixContextTokens),
    'fixed rebuild budget',
  )
  const routes = input.routes.filter((route) => routeId(route.routeId) === input.schedulingRouteId)
  if (routes.length > 1) throw new Error('Repeated relevant cache route')
  const main = routes[0] === undefined ? undefined : readCacheRoute(input, routes[0], p, fixed)
  const subtotal = finiteAmount(
    (main?.cost ?? 0) + (main?.price?.fixedCost ?? 0),
    'setup cost with fixed cost',
  )
  const missing = main === undefined || main.price === null || main.cost === null
  let benefit: ReturnType<typeof uncachedBenefit>
  if (input.schedulingRouteId === null) {
    // No call/price can belong to an unregistered s. Its no-prior branch is proved;
    // the SAME benefit formula still preserves signed X=0 without inventing δ or F.
    benefit = uncachedBenefit(
      targets,
      [{ qualification: 'none', referenceInputHash: null, sharedPrefixTokens: 0 }],
      null,
      input.beforeTokens,
    )
  } else {
    if (main === undefined) throw new Error('Scheduling route is missing from cache economics')
    benefit = uncachedBenefit(targets, main.alternatives, main.delta, input.beforeTokens)
  }
  return Object.freeze({
    modelRule: 'fixed-source-cache-v1',
    Kcache: missing ? unknownAmount(subtotal) : knownAmount(subtotal),
    Bnow: benefit.amount,
    fixedRebuildTokens: fixed,
    routes: Object.freeze(main === undefined ? [] : [main.evidence]),
    targets: benefit.targets,
  })
}
