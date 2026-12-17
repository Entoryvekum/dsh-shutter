import { activityId, activityBasis, rawCut, routeId } from '../storage/primitives.js'
import type { ActivityId, RouteId } from '../storage/primitives.js'
import type { CallInputSource } from '../storage/accounting/call-types.js'
import type { DecisionLiveReference } from '../storage/maintenance/maintenance-types.js'
import type { RebuiltCallInput } from '../call/call-input-reconstruction.js'
import type { checkDecisionContext } from './decision-source.js'
import type { DecisionReadSources } from './decision-read-set.js'
import { count, fields, key, raw } from './decision-values.js'

type Proof = ReadonlyMap<ActivityId, DecisionLiveReference['participation']>
type Graph = ReadonlyMap<ActivityId, CallInputSource>
type CacheRoute = DecisionReadSources['cache']['routes'][number]

/** Exact SQL-capture proofs, never a later callback into a live owner. Pure validation. */
export function decisionLiveProof(live: readonly DecisionLiveReference[], basis: number): Proof {
  if (live.length > 2) throw new Error('Decision has more than two actual live owner proofs')
  const proof = new Map<ActivityId, DecisionLiveReference['participation']>()
  for (const item of live) {
    fields(item, ['startActivityId', 'participation'])
    activityId(item.startActivityId)
    if (
      item.startActivityId > basis ||
      proof.has(item.startActivityId) ||
      !['pulled', 'unpulled'].includes(item.participation)
    ) {
      throw new Error('Invalid or repeated decision live proof')
    }
    proof.set(item.startActivityId, item.participation)
  }
  return proof
}

/** Validate all selected graph metadata before deciding which actual roots to compare. */
export function decisionInputGraph(
  fixed: DecisionReadSources,
  rebuilt: ReadonlyMap<ActivityId, RebuiltCallInput>,
): Graph {
  const graph = new Map(fixed.inputs.map((source) => [source.startActivityId, source]))
  if (
    graph.size !== fixed.inputs.length ||
    rebuilt.size !== graph.size ||
    [...rebuilt.keys()].some((id) => !graph.has(id))
  ) {
    throw new Error('Decision reconstruction differs from its exact selected source graph')
  }
  for (const source of graph.values()) {
    activityId(source.startActivityId)
    routeId(source.routeId)
    activityId(source.originalPriceActivityId)
    activityBasis(source.basisActivityId)
    rawCut(source.rawEnd)
    if (
      !['foreground', 'summary', 'decision'].includes(source.purpose) ||
      source.basisActivityId >= source.startActivityId ||
      source.originalPriceActivityId >= source.startActivityId ||
      source.startActivityId > fixed.basisActivityId
    ) {
      throw new Error('Invalid decision input graph source order')
    }
    if (source.end !== null) {
      if (source.end === undefined || ![true, false, null].includes(source.end.pullObserved)) {
        throw new Error('Invalid decision input end participation')
      }
      activityId(source.end.activityId)
      const kinds =
        source.purpose === 'foreground'
          ? ['committed', 'abandoned']
          : ['complete', 'error', 'cancelled']
      if (
        source.end.activityId <= source.startActivityId ||
        source.end.activityId > fixed.basisActivityId ||
        !kinds.includes(source.end.kind)
      ) {
        throw new Error('Invalid decision input end source')
      }
    }
  }
  return graph
}

function cacheRoot(
  alternative: CacheRoute['alternatives'][number],
  route: CacheRoute,
  graph: Graph,
  proof: Proof,
  basis: number,
): ActivityId | undefined {
  if (alternative.source.kind === 'none') {
    if (alternative.qualification !== 'none') {
      throw new Error('No-reference source has contradictory qualification')
    }
    return undefined
  }
  if (alternative.source.kind === 'unassociated') {
    if (alternative.qualification !== 'uncertain') {
      throw new Error('Opaque source cannot prove cache participation')
    }
    return undefined
  }
  const id = alternative.source.callStartActivityId
  const source = graph.get(id)
  if (source === undefined || source.routeId !== route.routeId || source.startActivityId > basis) {
    throw new Error('Decision cache root lost its exact call/route source')
  }
  const participation = proof.get(id)
  const observed =
    source.end?.pullObserved === true || (source.end === null && participation === 'pulled')
  if (source.end?.pullObserved === false || participation === 'unpulled') {
    throw new Error('Known no-pull comparison root was not excluded')
  }
  if (
    !['observed', 'uncertain'].includes(alternative.qualification) ||
    (alternative.qualification === 'observed') !== observed
  ) {
    throw new Error('Decision cache qualification contradicts its fixed original proof')
  }
  return id
}

/** Set insertion order is the declared routes/alternatives order used by Native positions. */
export function decisionCacheRoots(
  fixed: DecisionReadSources,
  graph: Graph,
  proof: Proof,
  schedulingRouteId: RouteId | null,
): Set<ActivityId> {
  const roots = new Set<ActivityId>()
  const seenRoutes = new Set<number>()
  for (const route of fixed.cache.routes) {
    routeId(route.routeId)
    if (
      seenRoutes.has(route.routeId) ||
      route.alternatives.length === 0 ||
      typeof route.route.provider !== 'string' ||
      route.route.provider.length === 0 ||
      typeof route.route.model !== 'string' ||
      route.route.model.length === 0 ||
      !['none', 'observed', 'uncertain'].includes(route.referenceStatus)
    ) {
      throw new Error('Invalid or repeated decision cache route')
    }
    seenRoutes.add(route.routeId)
    const seen = new Set<string>()
    for (const alternative of route.alternatives) {
      const identity = key(alternative.source, fixed.basisActivityId)
      if (seen.has(identity)) throw new Error('Decision cache source key is repeated')
      seen.add(identity)
      const id = cacheRoot(alternative, route, graph, proof, fixed.basisActivityId)
      if (id !== undefined) roots.add(id)
    }
  }
  if (schedulingRouteId !== null && !seenRoutes.has(schedulingRouteId)) {
    throw new Error('Decision cache sources lost their scheduling route')
  }
  return roots
}

/** Preview stays on the original m_I/b_I; later economic reference roots do not upgrade it. */
export function addDecisionPreviewRoot(
  fixed: DecisionReadSources,
  coordinates: ReturnType<typeof checkDecisionContext>,
  graph: Graph,
  roots: Set<ActivityId>,
): void {
  const { context, rawEnd, schedulingRouteId } = coordinates
  const preview = fixed.tier.previewSource
  if (schedulingRouteId === null && preview !== null) {
    throw new Error('Unregistered scheduling route cannot have a hot reference')
  }
  if (preview === null) return
  if (
    preview.contextMeasurementActivityId !== context.activityId ||
    preview.contextBasisActivityId !== context.basisActivityId ||
    preview.inputTokens !== context.inputTokens ||
    preview.routeId !== schedulingRouteId
  ) {
    throw new Error('Decision preview does not compare original m_I/b_I')
  }
  const reference = preview.reference
  if (reference.kind === 'call') {
    const source = graph.get(reference.callStartActivityId)
    raw(reference.settlement, context.basisActivityId)
    if (
      source?.purpose !== 'foreground' ||
      source.end?.kind !== 'committed' ||
      source.end.activityId !== reference.settlement.activityId ||
      source.end.pullObserved === false ||
      source.rawEnd > rawEnd ||
      source.routeId !== preview.routeId ||
      source.originalPriceActivityId !== preview.priceActivityId
    ) {
      throw new Error('Decision preview lost its real foreground hot reference')
    }
    if (reference.inputTokens !== null) count(reference.inputTokens)
    roots.add(reference.callStartActivityId)
  } else if (reference.kind === 'unknown') raw(reference.settlement, context.basisActivityId)
  else if (reference.kind !== 'no-prior')
    throw new TypeError('Unknown decision hot reference source')
}

/** Exactly the selected closure is legal. A no-pull base can still be required history;
 * participation excludes comparison roots only. The visited set is local to this check. */
export function checkDecisionClosure(
  graph: Graph,
  roots: ReadonlySet<ActivityId>,
  basis: number,
): void {
  const closure = new Set<ActivityId>()
  for (const root of roots) {
    let id = root
    while (!closure.has(id)) {
      const source = graph.get(id)
      if (source === undefined) throw new Error('Decision input lost its promised real root/base')
      activityId(source.startActivityId)
      if (source.startActivityId > basis)
        throw new Error('Decision input source exceeds economic basis')
      closure.add(id)
      if (source.purpose === 'foreground' || source.baseCallStartActivityId === null) break
      const base = graph.get(source.baseCallStartActivityId)
      if (
        base === undefined ||
        base.startActivityId >= source.startActivityId ||
        base.purpose === 'foreground' ||
        base.purpose !== source.purpose ||
        base.taskStartActivityId !== source.taskStartActivityId ||
        base.basisActivityId !== source.basisActivityId ||
        base.rawEnd !== source.rawEnd
      ) {
        throw new Error('Decision input base is not an earlier same-task source')
      }
      id = base.startActivityId
    }
  }
  if (closure.size !== graph.size)
    throw new Error('Decision input graph contains unselected sources')
}
