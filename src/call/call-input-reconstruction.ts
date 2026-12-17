import type { MeterSelection } from './reasoning-effort.js'
import { readModelSurface } from '../source/model-context.js'
import type { ModelSurface } from '../source/model-context.js'
import { checkSessionLog, SessionLogOffset, deriveEventMessage } from '@deepseek-ai/dsh-session'
import { Session, foldSurface } from '@deepseek-ai/dsh-session-store'
import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  historicalRequestControls,
  readCallRequestControlOverrides,
  restoreRequestControls,
} from './request-controls.js'
import type { RequestControlOverrides, RequestControls } from './request-controls.js'
import {
  fixLocalRequestPart,
  fixRequestMessages,
  localRequestPartMessage,
} from './request-message.js'
import type { LocalRequestPart } from './request-message.js'
import { readForegroundInputOverride, restoreRequestMessages } from './request-message-overrides.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import {
  readShutterProjectionSource,
  projectShutterContext,
} from '../source/shutter-context-projection.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../storage/primitives.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type {
  CallInputSource,
  CallInputSourcePart,
  CallReferenceCapture,
  MaintenanceReplay,
} from '../storage/accounting/call-types.js'
import type { PayloadValue, RawRef } from '../storage/core/source-types.js'

/** Compile-time read-set of already fixed public source material, not another snapshot/activity
 * protocol. The IO owner may read through the selected references' maximum raw cut; each actual
 * input below still chooses only its own rawEnd, independently of its mixed SQL knowledge basis. */
export type CallInputMaterial = Pick<
  FixedSessionSource,
  'rawPrefix' | 'sessionHeader' | 'inheritedEventCount' | 'projectionDefinitions' | 'replayData'
> & {
  readonly capture: Pick<FixedSessionSource['capture'], 'firstManagedRawBoundary'>
}

/** Short-lived calculation value. Route/price, real call identity, actual IO ownership and
 * persisted input provenance are their own facts; none is allocated or replaced by this value. */
export interface RebuiltCallInput {
  readonly messages: readonly RequestMessage[]
  readonly controls: RequestControls & MeterSelection
}

/** Resolved parts are calculation arguments, not a second persistent descriptor. The sender
 * resolves its real sources; historical recovery resolves the exact stored addresses. Both use
 * appendParts below, so strings/raw projections cannot gain a different send meaning. */
export type ResolvedRequestInputPart =
  | { readonly raw: RawRef }
  | { readonly local: LocalRequestPart }
  | { readonly replay: RequestMessage }

interface PrefixInput {
  readonly rawEnd: RawCut
  readonly messages: readonly RequestMessage[]
  readonly projectedMessages: ReadonlyMap<SessionSeq, Message>
  readonly logged: Parameters<typeof historicalRequestControls>[0]
}

/** Pure addressed original validation; no additional source read, projection or fact is selected. */
function readRawInputPart(
  events: readonly SessionEvent[],
  ref: RawRef,
  prefix: PrefixInput,
): RequestMessage {
  activityId(ref.activityId)
  rawSeq(ref.seq)
  if (ref.seq >= prefix.rawEnd) throw new Error('Raw input part exceeds its actual fixed task cut')
  const event = events[ref.seq]
  if (
    event === undefined ||
    event.type !== ref.eventType ||
    canonicalJsonHash(event).hash !== ref.eventHash
  )
    throw new Error('Raw input part differs from its complete accepted event')
  if (
    ![
      'user/message',
      'system/message',
      'developer/message',
      'assistant/message',
      'tool/result',
    ].includes(event.type)
  )
    throw new Error('Raw input part is not a Message event')
  // Explicit raw parts may name a shadowed original or an actual replacement carrier. The
  // SAME fixed task map is authoritative; neither append-only nor current membership applies.
  const message = deriveEventMessage(event, prefix.projectedMessages)
  if (message === null)
    throw new Error(
      'Raw input part derives no actual Message; explicit empty sends require a local Message',
    )
  return fixRequestMessages([message])[0]!
}

/** Pure operation-local reader. Freeze the source lists before projections run.
 * Use the detached Session only for logged header and tool history, so its constructor
 * events never enter the raw prefix or a clock. Project messages from the actual cut
 * with the fixed definitions and Shutter ordering. Distinct-cut reuse ends here. */
function sourceReader(source: CallInputMaterial): {
  prefix(rawEnd: RawCut): PrefixInput
  surface(rawEnd: RawCut): ModelSurface
  controls(rawEnd: RawCut, overrides: RequestControlOverrides): RequestControls
  raw(ref: RawRef, prefix: PrefixInput): RequestMessage
} {
  const firstManaged = rawCut(source.capture.firstManagedRawBoundary)
  if (
    !Array.isArray(source.rawPrefix) ||
    Object.keys(source.rawPrefix).length !== source.rawPrefix.length ||
    Object.keys(source.rawPrefix).some((key, index) => key !== String(index))
  )
    throw new Error('Historical input requires its complete contiguous fixed raw prefix')
  const events = Object.freeze([...source.rawPrefix])
  const definitions = Object.freeze([...source.projectionDefinitions])
  canonicalJson(source.sessionHeader)
  const header = structuredClone(source.sessionHeader)
  const inherited = source.inheritedEventCount
  if (!Number.isSafeInteger(inherited) || inherited < 0)
    throw new Error('Historical input lost its paired inherited metadata')
  for (const [index, event] of events.entries()) {
    if (event.seq !== index || !Object.isFrozen(event))
      throw new Error('Historical raw prefix has a missing, mutable or reordered event')
  }
  if (definitions.some((definition) => !Object.isFrozen(definition)))
    throw new Error('Historical input requires fixed projection dispatch/callables')
  const cached = new Map<RawCut, PrefixInput>()
  const prefixEvents = (rawEnd: RawCut): readonly SessionEvent[] => {
    rawCut(rawEnd)
    if (rawEnd > events.length)
      throw new Error('Historical input requires its complete contiguous fixed raw prefix')
    return Object.freeze(events.slice(0, rawEnd))
  }
  const loggedControls = (prefix: readonly SessionEvent[]): PrefixInput['logged'] => {
    // DSH may append a seed marker. Only the detached array owns that write.
    // Its state derives from this validated prefix, never the live session or its checkpoint.
    const log = checkSessionLog(
      header.id,
      header,
      prefix,
      SessionLogOffset(Math.min(inherited, prefix.length)),
      'snapshot',
    )
    const detached = Session.fromData(source.replayData(log), {
      mode: 'create',
      projections: definitions,
    })
    return Object.freeze({
      loggedHeader: detached.requestHeader(),
      loggedToolHistory: detached.toolHistory(),
    })
  }
  return {
    prefix(rawEnd) {
      const previous = cached.get(rawEnd)
      if (previous !== undefined) return previous
      const prefix = prefixEvents(rawEnd)
      const logged = loggedControls(prefix)
      historicalRequestControls(logged) // Validate the fixed header even for roots that replace all messages.
      const folded = foldSurface(prefix, definitions)
      const projection = projectShutterContext(
        readModelSurface(prefix, folded),
        firstManaged,
        (seq) => readShutterProjectionSource(prefix[seq]!),
      )
      const result = Object.freeze({
        rawEnd,
        messages: Object.freeze(projection.nodes.map((node) => node.message)),
        projectedMessages: folded.projectedMessages,
        logged,
      })
      cached.set(rawEnd, result) // Pure value reuse for this operation; no fact identity/cache survives.
      return result
    },
    surface(rawEnd) {
      const prefix = prefixEvents(rawEnd)
      return readModelSurface(prefix, foldSurface(prefix, definitions))
    },
    controls(rawEnd, overrides) {
      return restoreRequestControls(loggedControls(prefixEvents(rawEnd)), overrides)
    },
    raw(ref, prefix) {
      return readRawInputPart(events, ref, prefix)
    },
  }
}

function appendParts(
  base: readonly RequestMessage[],
  parts: readonly ResolvedRequestInputPart[],
  reader: ReturnType<typeof sourceReader>,
  prefix: PrefixInput,
): readonly RequestMessage[] {
  const messages = [...base]
  for (const part of parts) {
    if (part === null || typeof part !== 'object' || Object.keys(part).length !== 1)
      throw new TypeError('A resolved input part requires exactly one actual source')
    if ('raw' in part) messages.push(reader.raw(part.raw, prefix))
    else if ('local' in part) messages.push(localRequestPartMessage(part.local))
    else if ('replay' in part) {
      const message = fixRequestMessages([part.replay])[0]!
      if (message.role !== 'assistant')
        throw new Error('A replay input part requires the actual assistant replay Message')
      messages.push(message)
    } else throw new TypeError('Unknown resolved input part')
  }
  return Object.freeze(messages)
}

/** Pure actual sender/recovery builder for ordered parts. null raw derivations are errors, not
 * silent omissions. No call start/end or SQL acceptance occurs here. The owner registers and
 * drains later actual meter/network IO; this only constructs the value it will actually send.
 * A root passes base=[] and lists its ENTIRE actual input in parts. The source prefix is used
 * for controls/raw projection, never prepended implicitly or used to undo deliberate deletion. */
export function assembleMaintenanceInput(
  source: CallInputMaterial,
  rawEnd: RawCut,
  base: unknown,
  parts: readonly ResolvedRequestInputPart[],
): { readonly messages: readonly RequestMessage[]; readonly logged: PrefixInput['logged'] } {
  const fixed = fixRequestMessages(base)
  canonicalJson(parts)
  const planned = structuredClone(parts)
  const reader = sourceReader(source)
  // Session.fromData validates projected events even for header reads. Share the
  // exact same registered projections and prefix for messages and control deltas.
  const prefix = reader.prefix(rawEnd)
  return { messages: appendParts(fixed, planned, reader, prefix), logged: prefix.logged }
}

/** Pure current surface at an explicit original cut, before the Shutter permutation. This is
 * the existing public ModelSurface vocabulary, not an input/completion wrapper. The
 * caller can prove physical replacement membership with the sole Shutter range producer. */
export function reconstructPrefixSurface(source: CallInputMaterial, rawEnd: RawCut): ModelSurface {
  return sourceReader(source).surface(rawEnd)
}

/** Pure cold controls at the adopted before's own cut. Only public logged header/tool history
 * and its exact necessary override are consulted; later headers and current config cannot
 * change the answer. It does not render an unused old model context or allocate any fact. */
export function restorePrefixRequestControls(
  source: CallInputMaterial,
  rawEnd: RawCut,
  overrides: RequestControlOverrides,
): RequestControls {
  return sourceReader(source).controls(rawEnd, overrides)
}

interface InputDictionaries {
  readonly bodies: ReadonlyMap<string, PayloadValue['value']>
  readonly replies: ReadonlyMap<ActivityId, MaintenanceReplay['replayMessage']>
}

interface InputGraph extends InputDictionaries {
  readonly roots: readonly ActivityId[]
  readonly inputs: ReadonlyMap<ActivityId, CallInputSource>
}

type MaintenanceInputSource = Extract<CallInputSource, { purpose: 'summary' | 'decision' }>
type InputReader = ReturnType<typeof sourceReader>

/** Pure content-address validation and local detachment before any source/body reconstruction. */
function payloadDictionary(
  payloads: readonly PayloadValue[],
): ReadonlyMap<string, PayloadValue['value']> {
  const bodies = new Map<string, PayloadValue['value']>()
  for (const body of structuredClone(payloads)) {
    if (bodies.has(body.payloadId) || canonicalJsonHash(body.value).hash !== body.payloadId) {
      throw new Error('Input dictionary lost its unique exact content address')
    }
    bodies.set(body.payloadId, body.value)
  }
  return bodies
}

/** Replay addresses are local calculation data, independent of the response call's input graph. */
function replayDictionary(replays: readonly MaintenanceReplay[]) {
  const replies = new Map<ActivityId, MaintenanceReplay['replayMessage']>()
  for (const reply of structuredClone(replays)) {
    activityId(reply.endActivityId)
    if (replies.has(reply.endActivityId)) throw new Error('Input replay address is repeated')
    replies.set(reply.endActivityId, reply.replayMessage)
  }
  return replies
}

/** These indexes only hold the original invocation's detached dictionary/graph locals. */
function prepareInputGraph(
  references: Pick<CallReferenceCapture, 'basisActivityId' | 'inputs'>,
  selectedStartActivityIds: readonly ActivityId[],
  payloads: readonly PayloadValue[],
  replays: readonly MaintenanceReplay[],
): InputGraph {
  const graph = { basisActivityId: references.basisActivityId, inputs: references.inputs }
  canonicalJson(graph)
  canonicalJson(selectedStartActivityIds)
  canonicalJson(payloads)
  canonicalJson(replays)
  const fixed = structuredClone(graph)
  const roots = [...new Set(selectedStartActivityIds)]
  const bodies = payloadDictionary(payloads)
  const replies = replayDictionary(replays)
  activityBasis(fixed.basisActivityId)
  const inputs = new Map<ActivityId, CallInputSource>()
  for (const input of fixed.inputs) {
    activityId(input.startActivityId)
    activityBasis(input.basisActivityId)
    rawCut(input.rawEnd)
    if (
      inputs.has(input.startActivityId) ||
      input.startActivityId > fixed.basisActivityId ||
      input.basisActivityId >= input.startActivityId
    ) {
      throw new Error('Input graph lost its unique real source order')
    }
    inputs.set(input.startActivityId, input)
  }
  for (const root of roots) {
    activityId(root)
    if (root > fixed.basisActivityId)
      throw new Error('Selected input root exceeds its fixed source basis')
  }
  return { roots, bodies, replies, inputs }
}

/** A strictly earlier same-task base chain is the sole input sharing rule. Pure graph reading. */
function inputChain(
  root: ActivityId,
  inputs: ReadonlyMap<ActivityId, CallInputSource>,
  result: ReadonlyMap<ActivityId, RebuiltCallInput>,
): readonly CallInputSource[] {
  const chain: CallInputSource[] = []
  let selected = root
  while (!result.has(selected)) {
    const input = inputs.get(selected)
    if (input === undefined) throw new Error('Selected input graph lost its real call/base source')
    chain.push(input)
    if (input.purpose === 'foreground' || input.baseCallStartActivityId === null) break
    const base = inputs.get(input.baseCallStartActivityId)
    if (
      base === undefined ||
      base.startActivityId >= input.startActivityId ||
      base.purpose === 'foreground' ||
      base.purpose !== input.purpose ||
      base.taskStartActivityId !== input.taskStartActivityId ||
      base.basisActivityId !== input.basisActivityId ||
      base.rawEnd !== input.rawEnd
    ) {
      throw new Error('Maintenance input base is not an earlier same-task fixed source')
    }
    selected = base.startActivityId
  }
  return chain
}

function payloadBody(bodies: InputDictionaries['bodies'], id: string): PayloadValue['value'] {
  if (!bodies.has(id)) throw new Error('Input graph lost its promised local payload')
  return bodies.get(id)!
}

/** Resolve stored addresses only; this does not choose another call/base/source or mint a fact. */
function storedPart(
  part: CallInputSourcePart,
  input: MaintenanceInputSource,
  dictionaries: InputDictionaries,
): ResolvedRequestInputPart {
  if (Object.keys(part).length !== 1) throw new Error('Input graph has a contradictory part source')
  if ('raw' in part) {
    if (part.raw.activityId > input.basisActivityId) {
      throw new Error('Raw part exceeds its real fixed task basis')
    }
    return { raw: part.raw }
  }
  if ('payloadId' in part) {
    return { local: fixLocalRequestPart(payloadBody(dictionaries.bodies, part.payloadId)) }
  }
  if ('replayEndActivityId' in part) {
    if (
      part.replayEndActivityId >= input.startActivityId ||
      !dictionaries.replies.has(part.replayEndActivityId)
    ) {
      throw new Error('Input graph lost its earlier actual replay source')
    }
    const replay = dictionaries.replies.get(part.replayEndActivityId)
    if (replay === null) throw new Error('Promised input replay has no actual retained Message')
    return { replay: fixRequestMessages([replay])[0]! }
  }
  throw new Error('Unknown stored input-part source')
}

/** Pure node reconstruction uses that node's actual raw cut and the original sole parts builder. */
function rebuildInput(
  input: CallInputSource,
  prefix: PrefixInput,
  reader: InputReader,
  dictionaries: InputDictionaries,
  result: ReadonlyMap<ActivityId, RebuiltCallInput>,
): RebuiltCallInput {
  let messages: readonly RequestMessage[]
  let overrides: ReturnType<typeof readCallRequestControlOverrides>
  if (input.purpose === 'foreground') {
    const override =
      input.inputOverridePayloadId === null
        ? null
        : payloadBody(dictionaries.bodies, input.inputOverridePayloadId)
    messages = restoreRequestMessages(
      prefix.messages,
      readForegroundInputOverride(override).messages,
    )
    overrides = readCallRequestControlOverrides({
      kind: 'foreground',
      generationOptions: input.generationOptions,
      inputOverride: override,
    })
  } else {
    activityId(input.taskStartActivityId)
    if (
      input.basisActivityId >= input.taskStartActivityId ||
      input.taskStartActivityId >= input.startActivityId
    ) {
      throw new Error('Maintenance input has no earlier real fixed task')
    }
    // Root parts are COMPLETE messages. Only a real base shares earlier input;
    // rawEnd supplies history/defaults, never an implicit original-message prefix.
    const base =
      input.baseCallStartActivityId === null
        ? []
        : result.get(input.baseCallStartActivityId)?.messages
    if (base === undefined) throw new Error('Maintenance base input was not reconstructed')
    const parts = input.parts.map((part) => storedPart(part, input, dictionaries))
    messages = appendParts(base, parts, reader, prefix)
    overrides = readCallRequestControlOverrides({
      kind: 'maintenance',
      generationOptions: input.generationOptions,
    })
  }
  return Object.freeze({ messages, controls: restoreRequestControls(prefix.logged, overrides) })
}

/** Rebuild ONLY the explicit real root IDs and their true maintenance bases. This graph
 * read-set is shared by actual cache/hot selection and final multi-route potential sources.
 * Participation qualifies comparison roots elsewhere; a legitimate no-pull maintenance base
 * still shares its actual input. Response-only parts never pull in that response call's input.
 * Duplicate root references share that SAME real call node, not distinct call identities.
 * Promised missing/mismatched dictionaries, FKs, parts and deltas are invariant failures, never
 * unknown cache evidence. Legitimate no-reference/unknown-reference classification is separate.
 *
 * Cost is selected graph/parts/payload bytes plus each distinct raw prefix's real reconstruction
 * and the constructed full message vectors (base-plus-parts can grow). No SQL, native/model IO,
 * fact allocation, input-completion wrapper, or cross-operation source cache is introduced. */
export function reconstructCallInputs(
  references: Pick<CallReferenceCapture, 'basisActivityId' | 'inputs'>,
  selectedStartActivityIds: readonly ActivityId[],
  source: CallInputMaterial,
  payloads: readonly PayloadValue[],
  replays: readonly MaintenanceReplay[],
): ReadonlyMap<ActivityId, RebuiltCallInput> {
  const graph = prepareInputGraph(references, selectedStartActivityIds, payloads, replays)
  const result = new Map<ActivityId, RebuiltCallInput>()
  if (graph.roots.length === 0) {
    if (graph.inputs.size !== 0)
      throw new Error('Input capture contains an unselected source graph')
    return result // Exact no selected graph: no history reconstruction is needed.
  }
  const reader = sourceReader(source)
  for (const root of graph.roots) {
    const chain = inputChain(root, graph.inputs, result)
    for (let index = chain.length - 1; index >= 0; index--) {
      const input = chain[index]!
      const prefix = reader.prefix(input.rawEnd)
      result.set(input.startActivityId, rebuildInput(input, prefix, reader, graph, result))
    }
  }
  if (result.size !== graph.inputs.size)
    throw new Error('Input capture contains an unselected source graph')
  return result
}
