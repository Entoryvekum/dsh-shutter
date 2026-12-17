import type { FixedContextPlanReading } from './fixed-context-types.js'
import type { MeterInspectionInput } from './types.js'
import { count, fields, hash } from './decision-values.js'

/** Only the scalar/geometry contract of an already produced SAME-I plan is checked here.
 * The unique inspectFixedContextPlan remains the producer of actual p/coverage/L1/planHash;
 * this helper never approximates them, re-samples old blocks or re-encodes a second plan. */
export function checkPlan(plan: FixedContextPlanReading, original: MeterInspectionInput): void {
  fields(plan, [
    'inputTokens',
    'planTokens',
    'inputHash',
    'planHash',
    'rewritePosition',
    'coverage',
  ])
  count(plan.inputTokens)
  count(plan.planTokens)
  count(plan.rewritePosition)
  hash(plan.inputHash)
  hash(plan.planHash)
  if (
    plan.rewritePosition > Math.min(plan.inputTokens, plan.planTokens) ||
    plan.coverage.length !== original.blocks.length
  ) {
    throw new Error('Plan geometry differs from its fixed original input')
  }
  const positions = new Map(original.blocks.map((block) => [block.id, block.messageIndices[0]!]))
  const seen = new Set<string>()
  let previousStart = -1
  let previousPosition = -1
  for (const coverage of plan.coverage) {
    fields(coverage, ['id', 'ranges', 'start', 'end'])
    if (!positions.has(coverage.id) || seen.has(coverage.id) || coverage.ranges.length === 0) {
      throw new Error('Visible decision target has no unique proved Native cover')
    }
    seen.add(coverage.id)
    let end = -1
    for (const range of coverage.ranges) {
      fields(range, ['start', 'end'])
      count(range.start)
      count(range.end)
      if (range.start <= end || range.start >= range.end || range.end > plan.inputTokens) {
        throw new Error('Invalid decision target Native cover')
      }
      end = range.end
    }
    if (coverage.start !== coverage.ranges[0]!.start || coverage.end !== end) {
      throw new Error('Decision target cover bounds differ')
    }
    const position = positions.get(coverage.id)!
    if (
      coverage.start < previousStart ||
      (coverage.start === previousStart && position <= previousPosition)
    ) {
      throw new Error('Plan coverage does not follow its real encoded/model source order')
    }
    previousStart = coverage.start
    previousPosition = position
  }
}
