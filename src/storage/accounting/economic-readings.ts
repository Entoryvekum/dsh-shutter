import { hasSortedEnumerableKeys, isBase64url43, isSafeInteger } from '../../validation.js'
import { canonicalJson } from '../core/canonical-json.js'
import { activityId, rawSeq, routeId } from '../primitives.js'
import type {
  DecisionEconomicEvidence,
  DecisionPlanReading,
  DecisionReferenceSource,
  PrecheckEconomicReading,
} from '../maintenance/maintenance-types.js'

/** Pure common exact/scalar ingress; no price/source qualification or IO occurs here. */
export function exactEconomicFields(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasSortedEnumerableKeys(value, keys)
  )
    throw new TypeError('Invalid complete decision field set')
}
export function economicCount(value: number): void {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Invalid complete decision token/position')
}
export function economicDigest(value: string): void {
  if (!isBase64url43(value) || Buffer.from(value, 'base64url').toString('base64url') !== value)
    throw new TypeError('Invalid Native encoding identity')
}
export function economicSourceKey(source: DecisionReferenceSource): string {
  return canonicalJson(source)
}

export function validateEconomicComparisons(
  value: Pick<DecisionEconomicEvidence, 'routes' | 'preview'>,
): void {
  if (!Array.isArray(value.routes))
    throw new TypeError('Decision route comparisons must be explicit')
  const routes = new Set<number>()
  for (const route of value.routes) {
    exactEconomicFields(route, 'comparisons,routeId')
    routeId(route.routeId)
    if (
      routes.has(route.routeId) ||
      !Array.isArray(route.comparisons) ||
      route.comparisons.length === 0
    )
      throw new TypeError('Decision comparisons repeat a route or omit its sources')
    routes.add(route.routeId)
    const keys = new Set<string>()
    for (const comparison of route.comparisons) {
      exactEconomicFields(comparison, 'referenceInputHash,sharedPrefixTokens,source')
      const source = comparison.source
      if (source.kind === 'none') exactEconomicFields(source, 'kind')
      else if (source.kind === 'call') {
        exactEconomicFields(source, 'callStartActivityId,kind')
        activityId(source.callStartActivityId)
      } else if (source.kind === 'unassociated') {
        exactEconomicFields(source, 'kind,raw')
        exactEconomicFields(source.raw, 'activityId,eventHash,eventType,seq')
        activityId(source.raw.activityId)
        rawSeq(source.raw.seq)
        if (
          typeof source.raw.eventType !== 'string' ||
          source.raw.eventType.length === 0 ||
          !/^[0-9a-f]{64}$/.test(source.raw.eventHash)
        )
          throw new TypeError('Invalid comparison raw identity')
      } else throw new TypeError('Unknown comparison source')
      const key = economicSourceKey(source)
      if (keys.has(key)) throw new TypeError('Repeated comparison source')
      keys.add(key)
      if (comparison.referenceInputHash !== null) economicDigest(comparison.referenceInputHash)
      if (comparison.sharedPrefixTokens !== null) economicCount(comparison.sharedPrefixTokens)
      if (source.kind === 'none') {
        if (comparison.referenceInputHash !== null || comparison.sharedPrefixTokens !== 0)
          throw new TypeError('None comparison must retain its proved zero prefix')
      } else if (
        (comparison.referenceInputHash === null) !==
        (comparison.sharedPrefixTokens === null)
      )
        throw new TypeError('Comparison hash/prefix must be paired')
      if (source.kind === 'unassociated' && comparison.referenceInputHash !== null)
        throw new TypeError('Opaque unassociated input cannot supply a comparison')
    }
  }
  if (value.preview !== null) {
    exactEconomicFields(
      value.preview,
      'normalMissTokens,referenceInputHash,referenceInputTokens,status',
    )
    if (!['no-prior', 'known', 'unknown', 'unsupported-prefix'].includes(value.preview.status))
      throw new TypeError('Invalid preview hot status')
    if (value.preview.referenceInputHash !== null) economicDigest(value.preview.referenceInputHash)
    if (value.preview.referenceInputTokens !== null)
      economicCount(value.preview.referenceInputTokens)
    if (value.preview.normalMissTokens !== null) economicCount(value.preview.normalMissTokens)
    const hot = value.preview
    if (
      hot.status === 'no-prior'
        ? hot.referenceInputHash !== null ||
          hot.referenceInputTokens !== null ||
          hot.normalMissTokens !== null
        : hot.status === 'known'
          ? hot.referenceInputHash === null ||
            hot.referenceInputTokens === null ||
            hot.normalMissTokens === null
          : hot.status === 'unsupported-prefix'
            ? hot.referenceInputHash === null ||
              hot.referenceInputTokens === null ||
              hot.normalMissTokens !== null
            : hot.normalMissTokens !== null
    )
      throw new TypeError('Preview hot status contradicts its evidence shape')
  }
}

/** Pure actual full-input plan validation shared by final and precheck ingress. */
export function validateEconomicPlan(plan: DecisionPlanReading): void {
  exactEconomicFields(plan, 'coverage,inputHash,inputTokens,planHash,planTokens,rewritePosition')
  economicCount(plan.inputTokens)
  economicCount(plan.planTokens)
  economicCount(plan.rewritePosition)
  economicDigest(plan.inputHash)
  economicDigest(plan.planHash)
  if (
    plan.rewritePosition > Math.min(plan.inputTokens, plan.planTokens) ||
    !Array.isArray(plan.coverage)
  )
    throw new TypeError('Plan rewrite position escapes its complete encoding')
  const ids = new Set<string>()
  for (const coverage of plan.coverage) {
    exactEconomicFields(coverage, 'end,id,ranges,start')
    if (
      typeof coverage.id !== 'string' ||
      !/^[1-9][0-9]*$/.test(coverage.id) ||
      !Number.isSafeInteger(Number(coverage.id)) ||
      ids.has(coverage.id) ||
      !Array.isArray(coverage.ranges)
    )
      throw new TypeError('Invalid or repeated plan coverage identity')
    ids.add(coverage.id)
    let prior = 0
    for (const range of coverage.ranges) {
      exactEconomicFields(range, 'end,start')
      economicCount(range.start)
      economicCount(range.end)
      if (range.start < prior || range.end <= range.start || range.end > plan.inputTokens)
        throw new TypeError('Invalid plan coverage range')
      prior = range.end
    }
    if (coverage.start !== null) economicCount(coverage.start)
    if (coverage.end !== null) economicCount(coverage.end)
    if (
      coverage.ranges.length === 0
        ? coverage.start !== null || coverage.end !== null
        : coverage.start !== coverage.ranges[0]!.start ||
          coverage.end !== coverage.ranges.at(-1)!.end
    )
      throw new TypeError('Plan coverage envelope contradicts its ranges')
  }
}

/** Pure detached Native witness selection, with no fake task/end or qualification setter. */
export function preparePrecheckEconomicReading(
  original: PrecheckEconomicReading,
): PrecheckEconomicReading {
  const input = JSON.parse(canonicalJson(original)) as PrecheckEconomicReading
  exactEconomicFields(input, 'plan,preview,routes')
  validateEconomicPlan(input.plan)
  validateEconomicComparisons(input)
  for (const route of input.routes)
    for (const comparison of route.comparisons)
      if (
        comparison.sharedPrefixTokens !== null &&
        comparison.sharedPrefixTokens > input.plan.inputTokens
      )
        throw new TypeError('Comparison exceeds complete I')
  return input
}
