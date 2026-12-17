import { canonicalJson } from '../storage/core/canonical-json.js'
import type { ActivityId } from '../storage/primitives.js'
import type { NormalHotEvidence } from '../storage/accounting/economic-model.js'
import type {
  DecisionEconomicEvidence,
  DecisionLiveReference,
} from '../storage/maintenance/maintenance-types.js'
import type { FixedContextPlanReading } from './fixed-context-types.js'
import type { MeterInspectionResult } from './types.js'
import type { DecisionReadSources } from './decision-read-set.js'

function checkCurrentInput(result: MeterInspectionResult, plan: FixedContextPlanReading): void {
  const current = result.inputs[0]!
  const coverage = new Map(plan.coverage.map((block) => [block.id, block]))
  if (
    current.inputTokens !== plan.inputTokens ||
    current.inputHash !== plan.inputHash ||
    current.blocks.length !== coverage.size ||
    current.blocks.some((block) => canonicalJson(block) !== canonicalJson(coverage.get(block.id)))
  ) {
    throw new Error('Actual decision I differs from its real fixed plan hash/length/coverage')
  }
}

function comparisonReader(
  result: MeterInspectionResult,
  positions: ReadonlyMap<ActivityId, number>,
) {
  return (id: ActivityId) => {
    const index = positions.get(id)!
    return { input: result.inputs[index]!, comparison: result.comparisons[index - 1]! }
  }
}

function previewEvidence(
  fixed: DecisionReadSources,
  inputTokens: number,
  compared: ReturnType<typeof comparisonReader>,
): NormalHotEvidence | null {
  const hot = fixed.tier.previewSource?.reference
  if (hot?.kind === 'no-prior' || hot?.kind === 'unknown') {
    return {
      status: hot.kind,
      referenceInputHash: null,
      referenceInputTokens: null,
      normalMissTokens: null,
    }
  }
  if (hot?.kind !== 'call') return null
  const value = compared(hot.callStartActivityId)
  if (hot.inputTokens !== null && hot.inputTokens !== value.input.inputTokens) {
    throw new Error('Preview original input length contradicts actual Native reconstruction')
  }
  return {
    status: value.comparison.leftIsPrefix ? 'known' : 'unsupported-prefix',
    referenceInputHash: value.input.inputHash,
    referenceInputTokens: value.input.inputTokens,
    normalMissTokens: value.comparison.leftIsPrefix ? inputTokens - value.input.inputTokens : null,
  }
}

function routeEvidence(
  route: DecisionReadSources['cache']['routes'][number],
  compared: ReturnType<typeof comparisonReader>,
): DecisionEconomicEvidence['routes'][number] {
  const comparisons = route.alternatives.map((alternative) => {
    const source =
      alternative.source.kind === 'unassociated'
        ? Object.freeze({ ...alternative.source, raw: Object.freeze(alternative.source.raw) })
        : Object.freeze(alternative.source)
    if (source.kind === 'none') {
      return Object.freeze({ source, referenceInputHash: null, sharedPrefixTokens: 0 })
    }
    if (source.kind === 'unassociated') {
      return Object.freeze({ source, referenceInputHash: null, sharedPrefixTokens: null })
    }
    const value = compared(source.callStartActivityId)
    return Object.freeze({
      source,
      referenceInputHash: value.input.inputHash,
      sharedPrefixTokens: value.comparison.sharedPrefixTokens,
    })
  })
  return Object.freeze({ routeId: route.routeId, comparisons: Object.freeze(comparisons) })
}

/** Pure adjudication of one completed native result. Business identities and unknown
 * vectors are preserved; this never changes the successful native actual-exit promise. */
export function decisionEconomicEvidence(
  result: MeterInspectionResult,
  plan: FixedContextPlanReading,
  fixed: DecisionReadSources,
  live: readonly DecisionLiveReference[],
  positions: ReadonlyMap<ActivityId, number>,
): DecisionEconomicEvidence {
  checkCurrentInput(result, plan)
  const current = result.inputs[0]!
  const compared = comparisonReader(result, positions)
  const preview = previewEvidence(fixed, current.inputTokens, compared)
  return Object.freeze({
    basisActivityId: fixed.basisActivityId,
    liveReferences: Object.freeze(live.map((item) => Object.freeze(item))),
    routes: Object.freeze(fixed.cache.routes.map((route) => routeEvidence(route, compared))),
    preview: preview === null ? null : Object.freeze(preview),
  })
}
