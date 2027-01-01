import { canonicalJson } from '../storage/core/canonical-json.js'
import { activityBasis, activityId, blockNumber, rawCut, routeId } from '../storage/primitives.js'
import type { FixedContextPlanInput } from './fixed-context-readings.js'
import type { FixedContextPlanReading } from './fixed-context-types.js'
import type { DecisionLiveReference } from '../storage/maintenance/maintenance-types.js'
import type { DecisionReadSources } from './decision-read-set.js'

/** Select only the consumed existing SQL fields before cloning. These are the original
 * operation's locals, not a new source capture or a durable measurement/completion DTO. */
export function detachDecisionReadSet(
  sources: DecisionReadSources,
  plan: FixedContextPlanReading,
  liveReferences: readonly DecisionLiveReference[],
): {
  fixed: DecisionReadSources
  savedPlan: FixedContextPlanReading
  live: readonly DecisionLiveReference[]
} {
  const selected = {
    basisActivityId: sources.basisActivityId,
    inputs: sources.inputs,
    ...('task' in sources
      ? {
          task: {
            taskStartActivityId: sources.task.taskStartActivityId,
            callEndActivityId: sources.task.callEndActivityId,
            contextMeasurementActivityId: sources.task.contextMeasurementActivityId,
            context: sources.task.context,
            rawEnd: sources.task.rawEnd,
            schedulingRouteId: sources.task.schedulingRouteId,
            targets: sources.task.targets,
          },
        }
      : {
          context: sources.context,
          rawEnd: sources.rawEnd,
          schedulingRoute: sources.schedulingRoute,
          targets: sources.targets,
        }),
    tier: {
      input: {
        beforeTokens: sources.tier.input.beforeTokens,
        afterTokens: sources.tier.input.afterTokens,
      },
      previewSource: sources.tier.previewSource,
    },
    cache: {
      routes: sources.cache.routes.map((route) => ({
        routeId: route.routeId,
        route: route.route,
        referenceStatus: route.referenceStatus,
        alternatives: route.alternatives,
      })),
    },
  }
  canonicalJson(selected)
  canonicalJson(plan)
  canonicalJson(liveReferences)
  const fixed = structuredClone(selected)
  const savedPlan = structuredClone(plan)
  const live = structuredClone(liveReferences)
  return { fixed, savedPlan, live }
}

/** Pure same-I and original task/precheck coordinate checks, in their original order. */
export function checkDecisionContext(
  input: FixedContextPlanInput,
  savedPlan: FixedContextPlanReading,
  fixed: DecisionReadSources,
) {
  activityBasis(fixed.basisActivityId)
  const context = 'task' in fixed ? fixed.task.context : fixed.context
  const rawEnd = 'task' in fixed ? fixed.task.rawEnd : fixed.rawEnd
  const schedulingRouteId =
    'task' in fixed ? fixed.task.schedulingRouteId : fixed.schedulingRoute.routeId
  activityId(context.activityId)
  rawCut(rawEnd)
  if (schedulingRouteId !== null) routeId(schedulingRouteId)
  if ('task' in fixed) {
    const task = fixed.task
    activityId(task.taskStartActivityId)
    activityId(task.callEndActivityId)
    if (
      context.activityId !== task.contextMeasurementActivityId ||
      context.activityId >= task.taskStartActivityId ||
      task.taskStartActivityId >= task.callEndActivityId ||
      task.callEndActivityId > fixed.basisActivityId
    ) {
      throw new Error('Decision context lost its actual task/call end')
    }
  } else if (
    typeof fixed.schedulingRoute.provider !== 'string' ||
    fixed.schedulingRoute.provider.length === 0 ||
    typeof fixed.schedulingRoute.model !== 'string' ||
    fixed.schedulingRoute.model.length === 0
  ) {
    throw new TypeError('Precheck scheduling route is missing')
  }
  if (
    context.kind !== 'context' ||
    context.basisActivityId >= context.activityId ||
    context.activityId > fixed.basisActivityId ||
    input.capture.basisActivityId !== context.basisActivityId ||
    input.capture.dependsOnActivityId !== context.dependsOnActivityId ||
    input.capture.rawEnd !== rawEnd
  ) {
    throw new Error('Decision original I differs from its real context')
  }
  if (
    savedPlan.inputTokens !== context.inputTokens ||
    fixed.tier.input.beforeTokens !== context.inputTokens ||
    fixed.tier.input.afterTokens !== savedPlan.planTokens
  ) {
    throw new Error('Decision plan lengths differ from its fixed task/economic source')
  }
  return { context, rawEnd, schedulingRouteId }
}

/** Exact downgrade membership is checked independently of encoded/model ordering. */
export function checkDecisionChoices(
  input: FixedContextPlanInput,
  fixed: DecisionReadSources,
): void {
  const targets =
    'task' in fixed
      ? fixed.task.targets
          .filter(
            (target) =>
              target.choice.targetRepresentation !== target.interval.sample.sourceRepresentation,
          )
          .map((target) => ({
            ...target,
            blockNumber: target.choice.blockNumber,
            targetRepresentation: target.choice.targetRepresentation,
            hash: target.choice.hash,
            distilledText: target.choice.distillation?.text,
          }))
      : fixed.targets.map((target) => ({
          ...target,
          blockNumber: target.interval.sample.blockNumber,
          hash: undefined,
        }))
  if (targets.length === 0 || targets.length !== input.choices.length) {
    throw new Error('Final Native evidence requires the exact nonempty downgrade set')
  }
  const expected = new Map(targets.map((target) => [target.blockNumber, target]))
  if (expected.size !== targets.length) throw new Error('Decision target source is repeated')
  for (const choice of input.choices) {
    const number = choice.captured.block.blockNumber
    const target = expected.get(number)
    blockNumber(number)
    if (
      target === undefined ||
      (target.hash !== undefined && target.hash !== choice.captured.block.hash) ||
      target.targetRepresentation !== choice.targetRepresentation ||
      target.distilledText !== choice.distilledText ||
      target.interval.sample.blockNumber !== number ||
      target.interval.sample.sourceRepresentation !== choice.captured.block.representation
    ) {
      throw new Error('Plan choices differ from the exact original decision targets')
    }
    expected.delete(number) // Only this invocation's exact-set validation is consumed.
  }
}
