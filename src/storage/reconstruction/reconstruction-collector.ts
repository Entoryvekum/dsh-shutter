import type { SessionEvent, SessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { canonicalJson } from '../core/canonical-json.js'
import { prepareInitialization } from './initialize.js'
import type { Binding, SourcePin } from '../core/owner.js'
import { prepareReconstructionBoundary } from './reconstruction-ingress.js'
import type {
  CallPriceBinding,
  ReconstructionBoundary,
  ReconstructionFact,
  ReconstructionSourceResource,
  RouteSource,
  TargetReconstructionInput,
} from './reconstruction-types.js'
import type { SessionStore } from '../session-store.js'
import { prepareEvent } from '../core/source-events.js'
import { readReconstructionPayloadIds } from './reconstruction-material.js'
import { activityBasis, rawCut } from '../primitives.js'
import type { PayloadValue } from '../core/source-types.js'
import type { RawCut } from '../primitives.js'

/** Detached operation material only. Neither SQL acceptance nor target publication is implied. */
export interface CollectedReconstructionSource {
  readonly input: TargetReconstructionInput
  readonly sessionHeader: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
}
export type OnlineReconstructionRequest = Pick<
  TargetReconstructionInput,
  'mode' | 'initialRoutes'
> & { readonly rawEnd: RawCut }

// This bounds individual SQL requests, not the selected history or its payload bytes.
const PAGE_SIZE = 128

/** Transient merge by the original primary key. A repeated source must prove identical full content. */
function merge<Key, Value>(target: Map<Key, Value>, key: Key, value: Value): void {
  const existing = target.get(key)
  if (existing === undefined) target.set(key, value)
  else if (canonicalJson(existing) !== canonicalJson(value))
    throw new Error('Conflicting reconstruction source identity')
}

/** Pure accepted-source identity proof over this operation's already detached fixed cut. */
export function checkReconstructionRawPrefix(
  events: readonly SessionEvent[],
  end: RawCut,
  facts: readonly ReconstructionFact[],
): readonly SessionEvent[] {
  if (events.length !== end)
    throw new Error('Public reconstruction source lost its fixed durable prefix')
  const sources = new Map<number, Extract<ReconstructionFact, { kind: 'raw-event' }>>()
  for (const fact of facts)
    if (fact.kind === 'raw-event') {
      if (fact.raw.seq >= end || sources.has(fact.raw.seq))
        throw new Error('Reconstruction source repeats or exceeds its raw cut')
      sources.set(fact.raw.seq, fact)
    }
  if (sources.size !== end)
    throw new Error('Reconstruction source has an incomplete accepted raw prefix')
  for (const [seq, original] of events.entries()) {
    const prepared = prepareEvent(original)
    const source = sources.get(seq)!
    if (
      prepared.seq !== seq ||
      source.raw.eventType !== prepared.eventType ||
      source.raw.eventHash !== prepared.eventHash
    ) {
      throw new Error(
        'Public reconstruction prefix disagrees with its accepted complete raw source',
      )
    }
  }
  return events
}

/** Pure exact collection request ingress shared by the real online/offline callers. */
export function prepareReconstructionCollectionRequest(
  original: OnlineReconstructionRequest,
): OnlineReconstructionRequest {
  canonicalJson(original)
  const request = structuredClone(original)
  if (
    !['child', 'same-session'].includes(request.mode) ||
    !Object.hasOwn(request, 'initialRoutes') ||
    Object.keys(request).sort().join(',') !== 'initialRoutes,mode,rawEnd'
  )
    throw new TypeError('Invalid reconstruction collection request')
  if (request.initialRoutes !== null)
    prepareInitialization({ routes: request.initialRoutes, rawEvents: [] })
  return { ...request, rawEnd: rawCut(request.rawEnd) }
}

/** Pure public aliasing/JSON/seq proof and one order-preserving detach of the selected cut. */
export function detachReconstructionPrefix(
  result: SessionHandleReadResult,
  end: RawCut,
): readonly SessionEvent[] {
  if (result.eventState !== 'detached' && result.eventState !== 'shared-frozen')
    throw new Error('Invalid public reconstruction eventState')
  if (result.events.length < end)
    throw new Error('Public reconstruction source lost its fixed durable prefix')
  return result.events.slice(0, end).map((event, seq) => {
    canonicalJson(event)
    if (event.seq !== seq)
      throw new Error('Public reconstruction source is not a contiguous prefix')
    if (result.eventState === 'shared-frozen' && !Object.isFrozen(event))
      throw new Error('Shared public reconstruction event is mutable')
    return structuredClone(event)
  })
}

type ReconstructionMaterial = Pick<
  TargetReconstructionInput,
  'facts' | 'routes' | 'inheritanceOwners' | 'callPrices' | 'initializationRoot' | 'payloads'
>
/** Only this operation's fixed-S facts merge by complete original identity; no source is decoded twice. */
function mergeReconstructionFacts(
  facts: Map<number, ReconstructionFact>,
  boundary: ReconstructionBoundary,
  values: readonly ReconstructionFact[],
): void {
  // The actual domain reader already uses the sole source decoder. Keep those original
  // immutable facts; only operation bounds and repeated primary-key content are merged here.
  for (const fact of values) {
    if (fact.activityId > boundary.S)
      throw new Error('Reconstruction source crossed its fixed acceptance bound')
    merge(facts, fact.activityId, fact)
  }
}

/** Only the two actual source-domain methods are shared. An online Pin owns its individual
 * reads; offline null means the caller already owns this finite FileResource operation. */
export async function readFixedReconstructionMaterial(
  source: Pick<ReconstructionSourceResource, 'readReconstructionSourceBatch' | 'readPayloads'>,
  boundary: ReconstructionBoundary,
  signal: AbortSignal,
  pin: SourcePin | null,
): Promise<ReconstructionMaterial> {
  const facts = new Map<number, ReconstructionFact>()
  const routes = new Map<number, RouteSource>()
  const callPrices = new Map<number, CallPriceBinding>()
  const payloads = new Map<string, PayloadValue>()
  const readBatch = (
    input: Parameters<ReconstructionSourceResource['readReconstructionSourceBatch']>[0],
  ) => {
    signal.throwIfAborted()
    const actual =
      pin === null
        ? source.readReconstructionSourceBatch(input)
        : pin.run(() => source.readReconstructionSourceBatch(input))
    return actual.then((batch) => {
      if (canonicalJson(batch.boundary) !== canonicalJson(boundary))
        throw new Error('Reconstruction batch changed its fixed boundary')
      return batch
    })
  }
  const addFacts = (values: readonly ReconstructionFact[]): void =>
    mergeReconstructionFacts(facts, boundary, values)
  const addRoutes = (values: readonly RouteSource[]): void => {
    for (const route of values) merge(routes, route.routeId, route)
  }
  let after = activityBasis(0)
  for (;;) {
    const page = await readBatch({
      kind: 'prefix',
      boundary,
      afterActivityId: after,
      limit: PAGE_SIZE,
    })
    if (page.kind !== 'prefix') throw new Error('Wrong reconstruction prefix response')
    if (
      page.facts.some((fact) => fact.activityId <= after || fact.activityId > boundary.T) ||
      page.nextAfterActivityId !== (page.facts.at(-1)?.activityId ?? after) ||
      (page.hasMore && page.nextAfterActivityId <= after)
    )
      throw new Error('Reconstruction prefix did not make actual progress')
    addFacts(page.facts)
    addRoutes(page.routes)
    if (!page.hasMore) break
    after = page.nextAfterActivityId
  }
  const roots = [...facts.values()]
    .filter((fact) => fact.kind === 'summary-batch-start')
    .map((fact) => fact.activityId)
  for (let offset = 0; offset < roots.length; offset += PAGE_SIZE) {
    const batch = await readBatch({
      kind: 'summary-continuation',
      boundary,
      batchStartActivityIds: roots.slice(offset, offset + PAGE_SIZE),
    })
    if (batch.kind !== 'summary-continuation')
      throw new Error('Wrong reconstruction summary response')
    addFacts(batch.facts)
    addRoutes(batch.routes)
  }
  const starts = [...facts.values()]
    .filter(
      (fact) => fact.kind === 'foreground-request-start' || fact.kind === 'maintenance-call-start',
    )
    .map((fact) => fact.activityId)
  for (let offset = 0; offset < starts.length; offset += PAGE_SIZE) {
    const batch = await readBatch({
      kind: 'original-prices',
      boundary,
      callStartActivityIds: starts.slice(offset, offset + PAGE_SIZE),
    })
    if (batch.kind !== 'original-prices')
      throw new Error('Wrong reconstruction original price response')
    addFacts(batch.prices)
    addRoutes(batch.routes)
    for (const price of batch.bindings) merge(callPrices, price.callStartActivityId, price)
  }
  const root = await readBatch({ kind: 'initialization-root', boundary })
  if (root.kind !== 'initialization-root')
    throw new Error('Wrong reconstruction initialization response')
  const selected = [...facts.values()]
  const ids = readReconstructionPayloadIds(selected)
  for (let offset = 0; offset < ids.length; offset += PAGE_SIZE) {
    signal.throwIfAborted()
    const input = { payloadIds: ids.slice(offset, offset + PAGE_SIZE) }
    const values = await (pin === null
      ? source.readPayloads(input)
      : pin.run(() => source.readPayloads(input)))
    for (const value of values) merge(payloads, value.payloadId, value)
  }
  signal.throwIfAborted()
  return {
    facts: selected,
    routes: [...routes.values()],
    inheritanceOwners: root.inheritanceOwners,
    callPrices: [...callPrices.values()],
    initializationRoot: root.root,
    payloads: [...payloads.values()],
  }
}

/**
 * Borrow the exact published generation at one short ordered position. The returned Promise is
 * actual ownership, not an abortable waiter: callers may use waitForExecution separately. Cancel
 * stops unissued business reads; every issued lexical read/close and Pin return still finishes.
 */
export function collectOnlineReconstructionSource(
  binding: Binding<SessionStore>,
  original: OnlineReconstructionRequest,
  signal?: AbortSignal,
): Promise<CollectedReconstructionSource> {
  const { request, C, agent, persistence } = fixOnlineReconstructionSource(
    binding,
    original,
    signal,
  )
  return binding.run(async (bindingSignal) => {
    const cancellation =
      signal === undefined ? bindingSignal : AbortSignal.any([bindingSignal, signal])
    let pin: SourcePin | undefined
    try {
      const fixed = await binding.ordered.captureCurrent(async () => {
        cancellation.throwIfAborted()
        binding.assertPublished()
        if (C > agent.session.seq)
          throw new Error('Reconstruction cut exceeds the actual Session prefix')
        const expectedHeader = structuredClone(agent.session.header)
        const expectedInherited = agent.session.inheritedEventCount
        pin = binding.borrowSource()
        const boundary = await pin.run(() =>
          binding.store.captureReconstructionSource({ rawEnd: C }),
        )
        if (boundary.source.sessionId !== agent.id)
          throw new Error('Reconstruction source belongs to another Session')
        return {
          boundary: prepareReconstructionBoundary(boundary),
          expectedHeader,
          expectedInherited,
        }
      })
      const sourcePin = pin!
      cancellation.throwIfAborted()
      // A live appended/accepted message is not yet a durable seed. Checkpoint this actual
      // Session after releasing the short S/C/T position, under the same Pin responsibility.
      // A later physical tail is allowed, but neither it nor S-later SQL joins the fixed cut.
      const checkpointed = await sourcePin.run(() => agent.ctx.sessions.flush(agent.session))
      if (!checkpointed)
        throw new Error('Online reconstruction source has no actual Session checkpoint owner')
      cancellation.throwIfAborted()
      // One registration owns open, the issued read, and its uncancellable lexical close.
      // Detach never asks for new Binding admission merely to close this same read handle.
      const body = await sourcePin.run(async () => {
        const handle = await persistence.open(agent.id, 'read')
        let failure: { readonly cause: unknown } | undefined
        try {
          const { sessionHeader, inheritedEventCount } = captureReconstructionHandleMetadata(
            handle,
            agent.id,
            fixed.expectedHeader,
            fixed.expectedInherited,
          )
          cancellation.throwIfAborted()
          const read = handle.read(0)
          const result = await read
          if (inheritedEventCount > result.events.length)
            throw new Error('Public reconstruction handle lost its inherited prefix')
          // Actual public read supplies durability; eventState only describes aliasing.
          const events = detachReconstructionPrefix(result, C)
          return { events, sessionHeader, inheritedEventCount }
        } catch (cause) {
          failure = { cause }
          throw cause
        } finally {
          try {
            await sourcePin.closeReadHandle(handle)
          } catch (cause) {
            // The exact Pin retains failed public close under this Binding/Owner. SQL or
            // a completed read cannot turn that failure into resource release proof.
            const errors = failure === undefined ? [cause] : [failure.cause, cause]
            if (failure !== undefined)
              throw new AggregateError(errors, 'Reconstruction read and handle close failed', {
                cause: failure.cause,
              })
            throw cause
          }
        }
      })
      const { boundary } = fixed
      const material = await readFixedReconstructionMaterial(
        binding.store,
        fixed.boundary,
        cancellation,
        sourcePin,
      )
      cancellation.throwIfAborted()
      return assembleCollectedReconstructionSource(request, boundary, material, body, C)
    } finally {
      await pin?.release()
    }
  })
}

/** Pure final fixed-prefix/fact proof and assembly of the existing detached source result. */
function assembleCollectedReconstructionSource(
  request: OnlineReconstructionRequest,
  boundary: ReconstructionBoundary,
  material: ReconstructionMaterial,
  body: {
    readonly events: readonly SessionEvent[]
    readonly sessionHeader: SessionHeader
    readonly inheritedEventCount: SessionLogOffset
  },
  C: RawCut,
): CollectedReconstructionSource {
  return {
    input: {
      mode: request.mode,
      boundary,
      ...material,
      rawPrefix: checkReconstructionRawPrefix(body.events, C, material.facts),
      initialRoutes: request.initialRoutes,
    },
    sessionHeader: body.sessionHeader,
    inheritedEventCount: body.inheritedEventCount,
  }
}

/** Synchronous ingress and borrowed identity fixation only; no Pin, read or resource acquisition. */
function fixOnlineReconstructionSource(
  binding: Binding<SessionStore>,
  original: OnlineReconstructionRequest,
  signal: AbortSignal | undefined,
) {
  binding.assertPublished()
  signal?.throwIfAborted()
  const request = prepareReconstructionCollectionRequest(original)
  const C = request.rawEnd
  const owner = binding.coordinator
  const agent = owner.agent
  const persistence = agent.ctx.get('sessionPersistence')
  if (persistence === undefined || persistence.identity !== owner.persistenceIdentity)
    throw new Error('Reconstruction persistence identity mismatch')
  return { request, C, agent, persistence }
}

/** Synchronous metadata/lineage proof from the same actual public handle before issuing its read. */
function captureReconstructionHandleMetadata(
  handle: SessionHandle,
  sessionId: string,
  expected: SessionHeader,
  expectedInherited: SessionLogOffset,
): { readonly sessionHeader: SessionHeader; readonly inheritedEventCount: SessionLogOffset } {
  const sessionHeader = structuredClone(handle.header)
  const inheritedEventCount = handle.inheritedEventCount
  // SessionHeader defines omitted delegationDepth as zero. Official JSONL writes
  // that zero explicitly; compare this documented field semantics without rewriting
  // the real stored header that is returned for seed construction.
  const storedHeader = {
    ...sessionHeader,
    delegationDepth: sessionHeader.delegationDepth ?? 0,
  }
  const expectedHeader = {
    ...expected,
    delegationDepth: expected.delegationDepth ?? 0,
  }
  if (
    handle.id !== sessionId ||
    handle.access !== 'read' ||
    sessionHeader.id !== sessionId ||
    canonicalJson(storedHeader) !== canonicalJson(expectedHeader) ||
    inheritedEventCount !== expectedInherited ||
    !Number.isSafeInteger(inheritedEventCount) ||
    inheritedEventCount < 0 ||
    (!sessionHeader.isSeeded && inheritedEventCount !== 0)
  ) {
    throw new Error('Public reconstruction handle metadata or lineage mismatch')
  }
  return { sessionHeader, inheritedEventCount }
}
