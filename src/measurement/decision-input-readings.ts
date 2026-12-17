import type { RebuiltCallInput } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from './context-meter.js'
import type { MeterContext, MeterInspectionInput, MeterOperation } from './types.js'
import { prepareFixedContextInput } from './fixed-context-readings.js'
import type { FixedContextPlanInput } from './fixed-context-readings.js'
import type { FixedContextPlanReading } from './fixed-context-types.js'
import type { ActivityId } from '../storage/primitives.js'
import type {
  DecisionEconomicEvidence,
  DecisionLiveReference,
} from '../storage/maintenance/maintenance-types.js'
import type { DecisionReadSources } from './decision-read-set.js'
import {
  detachDecisionReadSet,
  checkDecisionContext,
  checkDecisionChoices,
} from './decision-source.js'
import { checkPlan } from './decision-plan.js'
import { meterInput } from './decision-values.js'
import {
  decisionLiveProof,
  decisionInputGraph,
  decisionCacheRoots,
  addDecisionPreviewRoot,
  checkDecisionClosure,
} from './decision-references.js'
import { decisionEconomicEvidence } from './decision-result.js'

/** Associate the caller's result with this exact actual IO proof; no ownership is replaced. */
function operation<T>(waiter: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(waiter, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** One same-I full inspection for final decision or ordinary precheck economic evidence. The coordinator already owns the
 * Ordered capture→compare→complete action, the original fixed input and its SourcePin. It lends
 * the EXACT liveReferences used for SQL capture, never later owner callbacks. `rebuilt` comes
 * from sole reconstructCallInputs with all cache/preview real roots and their actual bases.
 *
 * No H/J/B/K/price/quality arithmetic or SQL occurs here. Input controlOverrides is checked by
 * the sole fixed builder; AcceptedQualityMeasurement has NO controls column to compare. Same-I
 * proof is original basis/depends/rawEnd plus actual I hash/L0 matching the real plan/m_I.
 * Native cache/comparison values may be reused; real call/measurement identities never merge.
 * Cost includes explicit graph metadata and cold reconstruction bytes outside this function,
 * plus O((R+Z)*I) full renders/comparisons and O((R+Z)*N) message/wire buffers. No all-history
 * query/cache, additive geometry, new input-completion shell or arbitrary amount setter exists. */
export function measureDecisionEconomicEvidence(
  input: FixedContextPlanInput,
  plan: FixedContextPlanReading,
  sources: DecisionReadSources,
  liveReferences: readonly DecisionLiveReference[],
  rebuilt: ReadonlyMap<ActivityId, RebuiltCallInput>,
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<DecisionEconomicEvidence> {
  let fixed: DecisionReadSources
  let original: MeterInspectionInput
  let savedPlan: FixedContextPlanReading
  let live: readonly DecisionLiveReference[]
  const contexts = new Map<ActivityId, MeterContext>()
  const positions = new Map<ActivityId, number>()
  try {
    signal?.throwIfAborted()
    ;({ fixed, savedPlan, live } = detachDecisionReadSet(sources, plan, liveReferences))
    const coordinates = checkDecisionContext(input, savedPlan, fixed)
    checkDecisionChoices(input, fixed)
    original = prepareFixedContextInput(
      input,
      input.choices.map((choice) => choice.captured),
    )
    checkPlan(savedPlan, original)
    const proof = decisionLiveProof(live, fixed.basisActivityId)
    const graph = decisionInputGraph(fixed, rebuilt)
    const roots = decisionCacheRoots(fixed, graph, proof, coordinates.schedulingRouteId)
    addDecisionPreviewRoot(fixed, coordinates, graph, roots)
    checkDecisionClosure(graph, roots, fixed.basisActivityId)
    for (const id of roots) {
      const value = rebuilt.get(id)
      if (value === undefined)
        throw new Error('Decision comparison lost its promised reconstructed input')
      contexts.set(id, meterInput(value))
    }
  } catch (cause) {
    return operation(Promise.reject(cause), Promise.resolve())
  }

  const inputs: MeterInspectionInput[] = [original]
  const comparisons: { id: string; left: string; right: string }[] = []
  for (const [id, context] of contexts) {
    positions.set(id, inputs.length)
    inputs.push({ id: `reference:${id}`, context, blocks: [] })
    comparisons.push({ id: `compare:${id}`, left: `reference:${id}`, right: 'I' })
  }
  const native = meter.inspect({ inputs, comparisons }, signal)
  const waiter = native.then((result) =>
    decisionEconomicEvidence(result, savedPlan, fixed, live, positions),
  )
  return operation(waiter, native.actual)
}
