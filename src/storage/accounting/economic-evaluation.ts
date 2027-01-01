import { readCacheEconomics } from '../../economics/cache.js'
import { readQualityContribution } from '../../economics/quality.js'
import { combineEconomicAmounts } from '../../economics/comparison.js'
import { evaluateTierCorrection } from '../../economics/tier-correction.js'
import type { TierPreviewEvidence } from '../../economics/tier-correction.js'
import { DomainCommandRejected } from '../core/sql-domain.js'
import {
  economicSourceKey as sourceKey,
  preparePrecheckEconomicReading,
} from './economic-readings.js'
import type {
  DecisionEconomicSources,
  PrecheckEconomicSources,
  PrecheckEconomicReading,
  PrecheckEconomicEvaluation,
} from '../maintenance/maintenance-types.js'
import type { NormalHotEvidence } from './economic-model.js'
import type { RouteId } from '../primitives.js'

/** Pure structural source shared by real final D and precheck; no task/end is manufactured. */
export interface FixedEconomicSources extends Pick<
  PrecheckEconomicSources,
  'basisActivityId' | 'context' | 'targets' | 'waiting' | 'tier' | 'cache' | 'quality'
> {
  readonly schedulingRouteId: RouteId | null
}
function preview(
  source: DecisionEconomicSources['tier']['previewSource'],
  witness: NormalHotEvidence | null,
): TierPreviewEvidence | null {
  if (source === null) {
    if (witness !== null) throw new DomainCommandRejected('This J scope has no preview source')
    return null
  }
  if (witness === null) throw new DomainCommandRejected('Missing actual preview comparison')
  const { reference, ...fixed } = source
  if (reference.kind === 'no-prior') {
    if (
      witness.status !== 'no-prior' ||
      witness.referenceInputHash !== null ||
      witness.referenceInputTokens !== null ||
      witness.normalMissTokens !== null
    )
      throw new DomainCommandRejected('Preview invented a prior input')
  } else if (reference.kind === 'unknown') {
    if (
      witness.status !== 'unknown' ||
      witness.referenceInputHash !== null ||
      witness.referenceInputTokens !== null ||
      witness.normalMissTokens !== null
    )
      throw new DomainCommandRejected('Opaque hot reference cannot supply a comparison')
  } else {
    if (
      witness.status === 'no-prior' ||
      (reference.inputTokens !== null && witness.referenceInputTokens !== reference.inputTokens)
    )
      throw new DomainCommandRejected('Preview changed its actual hot input')
    if (
      witness.status === 'known' &&
      (witness.referenceInputHash === null ||
        witness.referenceInputTokens === null ||
        witness.normalMissTokens === null ||
        fixed.inputTokens - witness.referenceInputTokens !== witness.normalMissTokens)
    )
      throw new DomainCommandRejected('Known preview lacks exact append evidence')
    if (
      witness.status === 'unsupported-prefix' &&
      (witness.referenceInputHash === null ||
        witness.referenceInputTokens === null ||
        witness.normalMissTokens !== null)
    )
      throw new DomainCommandRejected('Unsupported preview lost its actual comparison')
    if (witness.status === 'unknown' && witness.normalMissTokens !== null)
      throw new DomainCommandRejected('Unknown preview cannot invent normal misses')
  }
  return {
    ...fixed,
    hotStatus: witness.status,
    normalMissTokens: witness.normalMissTokens,
    hotReferenceInputHash: witness.referenceInputHash,
    previousForegroundActivityId:
      reference.kind === 'no-prior' ? null : reference.settlement.activityId,
    previousInputTokens: witness.referenceInputTokens,
  }
}

/** Pure same-I composition of sole H/J/K/B/quality algorithms; no SQL or authorization write. */
export function evaluateFixedEconomicSources(
  source: FixedEconomicSources,
  supplied: PrecheckEconomicReading,
): PrecheckEconomicEvaluation {
  const reading = preparePrecheckEconomicReading(supplied)
  if (
    source.tier.input.beforeTokens !== reading.plan.inputTokens ||
    source.tier.input.afterTokens !== reading.plan.planTokens
  )
    throw new DomainCommandRejected('Economic plan changed the captured complete input lengths')
  const plan = reading.plan
  const D = source.targets.map((target) => target.interval)
  if (plan.inputTokens !== source.context.inputTokens)
    throw new DomainCommandRejected('Plan does not measure the original complete I')
  const byBlock = new Map(
    D.map((interval) => [String(interval.sample.blockNumber), interval.sample]),
  )
  const choices = new Map(
    source.targets.map((target) => [String(target.interval.sample.blockNumber), target]),
  )
  if (plan.coverage.length !== D.length)
    throw new DomainCommandRejected('Plan coverage must describe exactly D')
  let prior = -1
  const targets = plan.coverage.map((coverage) => {
    const sample = byBlock.get(coverage.id)
    const choice = choices.get(coverage.id)
    if (
      sample === undefined ||
      choice === undefined ||
      coverage.start === null ||
      coverage.end === null ||
      coverage.end <= coverage.start ||
      coverage.start < prior
    )
      throw new DomainCommandRejected('Visible D lost its actual ordered complete-input coverage')
    prior = coverage.start
    return {
      sample,
      targetRepresentation: choice.targetRepresentation,
      ...(choice.distilledReduction === undefined
        ? {}
        : { distilledReduction: choice.distilledReduction }),
      rangeStart: coverage.start,
      rangeEnd: coverage.end,
    }
  })
  const routes = new Map(reading.routes.map((route) => [route.routeId, route]))
  if (routes.size !== source.cache.routes.length)
    throw new DomainCommandRejected('Economic evidence must cover every actual route')
  const cache = readCacheEconomics({
    basisActivityId: source.basisActivityId,
    schedulingRouteId: source.schedulingRouteId,
    beforeTokens: plan.inputTokens,
    afterTokens: plan.planTokens,
    rewritePosition: plan.rewritePosition,
    targets,
    routes: source.cache.routes.map((route) => {
      const native = routes.get(route.routeId)
      if (native === undefined || native.comparisons.length !== route.alternatives.length)
        throw new DomainCommandRejected('Missing actual cache alternative')
      return {
        routeId: route.routeId,
        price: route.price,
        referenceStatus: route.referenceStatus,
        alternatives: route.alternatives.map((alternative, index) => {
          const comparison = native.comparisons[index]!
          if (sourceKey(comparison.source) !== sourceKey(alternative.source))
            throw new DomainCommandRejected(
              'Cache comparison source/order does not match its fixed SQL source',
            )
          if (alternative.qualification === 'observed' && comparison.sharedPrefixTokens === null)
            throw new DomainCommandRejected('Observed source lost its promised complete comparison')
          return {
            qualification: alternative.qualification,
            referenceInputHash: comparison.referenceInputHash,
            sharedPrefixTokens: comparison.sharedPrefixTokens,
          }
        }),
      }
    }),
  })
  const tier = evaluateTierCorrection(source.tier.input, {
    ...source.tier.evidence,
    preview: preview(source.tier.previewSource, reading.preview),
  })
  const H = source.waiting
  const quality = readQualityContribution(source.quality, cache.Kcache)
  const comparison = combineEconomicAmounts({
    Hkv: H.Hkv,
    J: tier,
    Bnow: cache.Bnow,
    Hquality: quality.contribution,
  })
  return { H, tier, cache, quality, comparison }
}
