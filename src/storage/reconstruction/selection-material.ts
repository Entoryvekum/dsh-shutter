import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import {
  prepareReconstructionBoundary,
  prepareReconstructionFact,
} from './reconstruction-ingress.js'
import { readReconstructionFactsByIdentity } from './reconstruction-material.js'
import { prepareEvent } from '../core/source-events.js'
import { activityId, rawCut, routeId } from '../primitives.js'
import type { PayloadValue } from '../core/source-types.js'
import type {
  CallPriceBinding,
  InitializationRootSource,
  ReconstructionFact,
  RouteSource,
  TargetReconstructionInput,
} from './reconstruction-types.js'

export type Fact<K extends ReconstructionFact['kind']> = Extract<
  ReconstructionFact,
  { readonly kind: K }
>

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid reconstruction input fields')
}

export function equal(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function nonempty(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0)
    throw new TypeError('Missing reconstruction identity')
}

export function merge<K, V>(map: Map<K, V>, key: K, value: V): void {
  const previous = map.get(key)
  if (previous !== undefined && !equal(previous, value))
    throw new Error('Conflicting repeated reconstruction source identity')
  if (previous === undefined) map.set(key, value)
}

function rootSource(root: InitializationRootSource, input: TargetReconstructionInput): void {
  exact(root, 'enrollment,price,route,zeroGroups')
  const enrollment = prepareReconstructionFact(root.enrollment)
  const price = prepareReconstructionFact(root.price)
  if (
    enrollment.kind !== 'enrollment' ||
    price.kind !== 'price-adoption' ||
    enrollment.activityId !== input.boundary.source.enrollmentActivityId ||
    price.activityId <= enrollment.activityId ||
    price.activityId > input.boundary.S
  )
    throw new Error('Reconstruction lost its genuine initialization root')
  exact(root.route, 'model,provider,routeId')
  routeId(root.route.routeId)
  nonempty(root.route.provider)
  nonempty(root.route.model)
  if (
    root.route.routeId !== price.rule.routeId ||
    !Array.isArray(root.zeroGroups) ||
    root.zeroGroups.length !== price.rule.tiers.length
  )
    throw new Error('Initialization root lost its complete original route/zero groups')
  for (const [index, group] of root.zeroGroups.entries()) {
    exact(
      group,
      'activityId,compressibleTokenCalls,compressibleTokens,priceActivityId,routeId,tierOrdinal,unpreparedTokenCalls,' +
        'unpreparedWaitingTokens',
    )
    if (
      group.activityId !== price.activityId ||
      group.priceActivityId !== price.activityId ||
      group.routeId !== price.rule.routeId ||
      group.tierOrdinal !== price.rule.tiers[index]!.tierOrdinal ||
      [
        group.compressibleTokens,
        group.unpreparedWaitingTokens,
        group.compressibleTokenCalls,
        group.unpreparedTokenCalls,
      ].some((value) => value !== 0 || Object.is(value, -0))
    )
      throw new Error('Initialization root lost its actual all-tier zero evidence')
  }
}

/** Pure lossless admission. Canonical encoding validates identities/JSON only: the detached
 * public prefix below keeps original property order and is NEVER the canonical event clone. */
export function inputSource(original: TargetReconstructionInput): TargetReconstructionInput {
  canonicalJson(original)
  const input = structuredClone(original)
  exact(
    input,
    'boundary,callPrices,facts,inheritanceOwners,initialRoutes,initializationRoot,mode,payloads,rawPrefix,routes',
  )
  if (input.mode !== 'child' && input.mode !== 'same-session')
    throw new TypeError('Unknown reconstruction target mode')
  const boundary = prepareReconstructionBoundary(input.boundary)
  for (const values of [
    input.facts,
    input.routes,
    input.inheritanceOwners,
    input.callPrices,
    input.payloads,
    input.rawPrefix,
  ])
    if (!Array.isArray(values))
      throw new TypeError('Reconstruction material must be explicit arrays')
  if (input.rawPrefix.length !== boundary.C)
    throw new Error('Public reconstruction prefix has another fixed cut')
  rootSource(input.initializationRoot, input)
  return { ...input, boundary }
}

/** Index only this detached operation material; no IO or fact identity is created. */
export function indexSelectionMaterial(input: TargetReconstructionInput) {
  const { boundary } = input
  const all = readReconstructionFactsByIdentity(input.facts)
  const routes = new Map<number, RouteSource>()
  const publicEvents = input.rawPrefix.map((event, seq) => {
    const prepared = prepareEvent(event)
    if (prepared.seq !== seq)
      throw new Error('Public reconstruction prefix is not continuous from zero')
    return prepared
  })
  const bindings = new Map<number, CallPriceBinding>()
  const payloads = new Map<string, PayloadValue>()
  for (const route of input.routes) {
    exact(route, 'model,provider,routeId')
    routeId(route.routeId)
    nonempty(route.provider)
    nonempty(route.model)
    merge(routes, route.routeId, route)
  }
  for (const binding of input.callPrices) {
    exact(binding, 'callStartActivityId,priceActivityId')
    activityId(binding.callStartActivityId)
    activityId(binding.priceActivityId)
    merge(bindings, binding.callStartActivityId, binding)
  }
  for (const payload of input.payloads) {
    exact(payload, 'payloadId,value')
    if (canonicalJsonHash(payload.value).hash !== payload.payloadId)
      throw new Error('Reconstruction payload lost its complete canonical address')
    merge(payloads, payload.payloadId, payload)
  }
  const owners = new Map<string, number>()
  for (const owner of input.inheritanceOwners) {
    exact(owner, 'ownerSessionId,rawEnd')
    nonempty(owner.ownerSessionId)
    rawCut(owner.rawEnd)
    if (owners.has(owner.ownerSessionId) && owners.get(owner.ownerSessionId) !== owner.rawEnd)
      throw new Error('Conflicting inherited owner range')
    if (owner.ownerSessionId === boundary.source.sessionId)
      throw new Error('Source cannot inherit its own owner identity')
    owners.set(owner.ownerSessionId, owner.rawEnd)
  }
  return { boundary, all, routes, publicEvents, bindings, payloads, owners }
}

export type SelectionMaterial = ReturnType<typeof indexSelectionMaterial>
