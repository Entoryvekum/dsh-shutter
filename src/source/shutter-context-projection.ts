import { captureModelContext } from './model-context.js'
import type { ModelContextCapture } from './model-context.js'
import { isBase64url43, isDenseArray, isSafeInteger } from '../validation.js'
import type { Message } from '@deepseek-ai/dsh-llm'
import {
  deriveEventMessage,
  isAppendSurfaceEvent,
  isSurfaceEligibleType,
  isSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SurfaceEventType } from '@deepseek-ai/dsh-session'
import { readBlockTag } from './block-tag.js'
import { readShutterCarrier, readShutterReplacement } from './replacement-carrier.js'
import type { ReplacementCarrierMarker } from './replacement-carrier.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'

export interface ShutterContextNode {
  readonly seq: number
  readonly message: Message | null
}

export interface ShutterContextCapture<N extends ShutterContextNode = ShutterContextNode> {
  readonly rawEnd: number
  readonly nodes: readonly N[]
}

/** Pure source authentication metadata; it never owns an original conversation body. */
export type ShutterProjectionSource = {
  readonly seq: number
  readonly surfaceType: SurfaceEventType
} & (
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'start' | 'end'; readonly number: number; readonly hash: string }
  | {
      readonly kind: 'carrier'
      readonly marker: ReplacementCarrierMarker
      readonly bodyHash: string | null
    }
)

export type ShutterProjectionSourceReader = (seq: number) => ShutterProjectionSource | undefined

/** One Binding's append-only narrow source index. Immutable seqs are never overwritten or
 * trimmed with original bodies. Space follows seen surface metadata, not source bytes. */
export class ShutterProjectionMetadata {
  private readonly sources = new Map<number, ShutterProjectionSource>()
  // Only current Shutter tag/carrier envelopes, never original conversation bodies. Keeping
  // the real envelope permits public per-event projection without fabricated probes. Replaced
  // boundaries are retired after capture; already fixed readers own their detached projections.
  private readonly boundaryEvents = new Map<number, SessionEvent>()
  private observed = 0

  constructor(events: readonly SessionEvent[]) {
    for (const event of events) this.observe(event)
  }

  /** Exact synchronous source notifications own this transient update; duplicate/gapped
   * seqs fail. Neither source admission nor durable completion is represented here. */
  observe(event: SessionEvent): void {
    if (event.seq !== this.observed) throw new Error('Projection source feed is not contiguous')
    const source = readShutterProjectionSource(event)
    if (source !== undefined) {
      this.sources.set(event.seq, source)
      if (source.kind !== 'ordinary') this.boundaryEvents.set(event.seq, event)
    }
    this.observed++
  }

  /** Fix public messages and authenticate only actual current boundary envelopes synchronously.
   * No original conversation text is retained or read. Boundary space follows current tags and
   * carriers; fixed projected boundaries survive later notification/index cleanup independently.
   * Only transient references are retired here, with no source/measurement/completion writes. */
  capturePublic(session: Session): ShutterPublicContext {
    const capture = captureModelContext(session)
    if (capture.rawEnd > this.observed)
      throw new Error('Projection capture exceeds its observed source prefix')
    const membership = new Set<number>(capture.sourceSeqs)
    for (const seq of this.boundaryEvents.keys()) {
      if (!membership.has(seq)) this.boundaryEvents.delete(seq)
    }
    const sources: ShutterProjectionSource[] = []
    const boundaries: ShutterPublicBoundary[] = []
    for (const seq of capture.sourceSeqs) {
      const source = this.sources.get(seq)
      if (source === undefined) throw new Error('Projection lost its exact fixed surface source')
      sources.push(source)
      if (source.kind === 'ordinary') continue
      const event = this.boundaryEvents.get(seq)
      if (event === undefined) throw new Error('Live Session lost its actual boundary envelope')
      boundaries.push(Object.freeze({ seq, source, message: session.deriveEventMessage(event) }))
    }
    return Object.freeze({
      ...capture,
      sources: Object.freeze(sources),
      boundaries: Object.freeze(boundaries),
    })
  }

  /** Freeze one exact projection read before awaits. The returned reader owns a detached
   * classification map, so later replacement or index cleanup cannot rewrite this decision. */
  capture(capture: ShutterContextCapture): ShutterProjectionSourceReader {
    integer(capture.rawEnd)
    dense(capture.nodes)
    if (capture.rawEnd > this.observed)
      throw new Error('Projection capture exceeds its observed source prefix')
    const sources = new Map<number, ShutterProjectionSource>()
    for (const node of capture.nodes) {
      if (node === null || typeof node !== 'object') throw new TypeError('Invalid projection node')
      integer(node.seq)
      if (node.seq >= capture.rawEnd)
        throw new Error('Projection reader escaped its fixed surface source')
      const source = this.sources.get(node.seq)
      if (source === undefined) throw new Error('Projection lost its exact fixed surface source')
      sources.set(node.seq, source)
    }
    return fixedSourceReader(capture.rawEnd, sources)
  }

  /** Idempotent transient release after the owning Binding's actual readers have exited. */
  clear(): void {
    this.sources.clear()
    this.boundaryEvents.clear()
  }
}

/** This closure cannot retain the live index, its Runtime, a capture or source bodies. */
function fixedSourceReader(
  rawEnd: number,
  sources: ReadonlyMap<number, ShutterProjectionSource>,
): ShutterProjectionSourceReader {
  return Object.freeze((seq: number) => {
    integer(seq)
    if (seq >= rawEnd || !sources.has(seq))
      throw new Error('Projection reader escaped its fixed surface source')
    return sources.get(seq)!
  })
}

interface ShutterPublicBoundary extends ShutterContextNode {
  readonly source: Exclude<ShutterProjectionSource, { readonly kind: 'ordinary' }>
}

/** Public input plus only its actual projected boundaries. Ordinary messages retain public
 * order without inventing seq associations from IDs, null counts or duplicate identities. */
export interface ShutterPublicContext extends ModelContextCapture {
  readonly sources: readonly ShutterProjectionSource[]
  readonly boundaries: readonly ShutterPublicBoundary[]
}

/** Pure hot validation. Actual boundary derivations must match in public model order.
 * Initialization may supply equal detached envelopes, so identity means complete JSON equality.
 * A copied marker in another original/projection has no authority;
 * hidden boundaries must still derive null. Complete ordinary membership/ranges use cold replay. */
export function publicShutterMessages(
  capture: ShutterPublicContext,
  firstManagedRawBoundary: number,
): readonly Message[] {
  integer(capture.rawEnd)
  dense(capture.sourceSeqs)
  dense(capture.messages)
  const membership = new Set<number>(capture.sourceSeqs)
  if (
    membership.size !== capture.sourceSeqs.length ||
    capture.sourceSeqs.some((seq) => !isSafeInteger(seq, 0, 'allow') || seq >= capture.rawEnd)
  )
    throw new Error('Projection repeats or escapes its fixed raw prefix')
  dense(capture.sources)
  dense(capture.boundaries)
  if (
    capture.sources.length !== capture.sourceSeqs.length ||
    capture.sources.some((source, index) => source.seq !== capture.sourceSeqs[index])
  )
    throw new Error('Projection lost its exact fixed surface source')
  const boundaries = capture.sources.filter((source) => source.kind !== 'ordinary')
  if (
    boundaries.length !== capture.boundaries.length ||
    boundaries.some((source, index) => source !== capture.boundaries[index]!.source)
  )
    throw new Error('Actual boundary is absent from its captured public surface position')
  let seen = false
  let open = false
  for (const source of capture.sources) {
    if (source.kind === 'ordinary') {
      if (source.seq >= firstManagedRawBoundary && seen && !open)
        throw new Error('Managed original message follows an end before its successor start')
    } else {
      seen = true
      open = source.kind === 'start'
    }
  }
  const sources = new Map(capture.sources.map((source) => [source.seq, source]))
  const actual = projectShutterContext(
    { rawEnd: capture.rawEnd, nodes: capture.boundaries },
    firstManagedRawBoundary,
    (seq) => sources.get(seq),
  ).nodes
  let index = 0
  for (const message of capture.messages) {
    if (marker(message) === undefined) continue
    if (
      actual[index] === undefined ||
      canonicalJsonHash(message).hash !== canonicalJsonHash(actual[index]!.message).hash
    )
      throw new Error('Public model marker differs from its actual boundary source or order')
    index++
  }
  if (index !== actual.length) throw new Error('Actual boundary is missing from public model input')
  return capture.messages
}

export type VisibleShutterNode<N extends ShutterContextNode = ShutterContextNode> = N & {
  readonly message: Message
}
type Representation = 'raw' | 'reduced' | 'minimal' | 'distilled' | 'hidden'

export interface ShutterModelBlock {
  readonly blockNumber: number
  readonly hash: string
  readonly representation: Exclude<Representation, 'hidden'>
  readonly messageIndices: readonly number[]
}

export interface ShutterContextProjection<N extends ShutterContextNode = ShutterContextNode> {
  readonly rawEnd: number
  readonly firstManagedRawBoundary: number
  /** Exact original nonnull wrapper identities, in model order. */
  readonly nodes: readonly VisibleShutterNode<N>[]
  /** Only identities proved by real tags/carriers in this fixed prefix. */
  readonly blocks: readonly ShutterModelBlock[]
}

/** The ordered business capture proves complete originals and its last actual receipt.
 * SQL cannot derive current surface members without the public source bodies. */
export interface ShutterBlockSources {
  readonly blockNumber: number
  readonly hash: string
  readonly representation: Representation
  readonly rawSourceSeqs: readonly number[]
  readonly receiptSeq: number | null
}

export interface ShutterSourceRange {
  readonly blockNumber: number
  readonly rawSourceSeqs: readonly number[]
  readonly surfaceSourceSeqs: readonly number[]
  /** Coordinates in the original captured surface, not model indices or raw
   * seq arithmetic. Only explicitly hidden/absent surface can have null bounds. */
  readonly surfaceStartIndex: number | null
  readonly surfaceEndIndexExclusive: number | null
  readonly modelMessageIndices: readonly number[]
}

function integer(value: number, minimum = 0): void {
  if (!isSafeInteger(value, minimum, 'allow'))
    throw new TypeError('Invalid projection position or block number')
}

function dense<T>(value: readonly T[]): void {
  if (!isDenseArray(value)) throw new TypeError('Projection requires dense arrays')
}

function digest(value: string): void {
  if (!isBase64url43(value) || Buffer.from(value, 'base64url').toString('base64url') !== value)
    throw new TypeError('Invalid projection block hash')
}

interface Marker {
  readonly kind: 'start' | 'end' | 'carrier'
  readonly number: number
  readonly hash: string
  readonly representation: Representation
}

/** Pure producer-metadata validation. Copied marker text in ordinary user
 * content has no authority. Carrier wrappers are verified, not text-searched
 * to rediscover source identity or arbitrary body boundaries. */
function marker(message: Message): Marker | undefined {
  if (typeof message !== 'object' || message === null || typeof message.source?.kind !== 'string') {
    throw new TypeError('Projection nodes require actual DSH messages')
  }
  const tag = readBlockTag(message)
  if (tag !== undefined)
    return {
      kind: tag.kind === 'shutter-block-start' ? 'start' : 'end',
      number: tag.number,
      hash: tag.hash,
      representation: 'raw',
    }
  const carrier = readShutterCarrier(message)
  if (carrier === undefined) return undefined
  const source = carrier.marker
  if (source.representation === 'hidden') throw new Error('Hidden carrier cannot be model-visible')
  return {
    kind: 'carrier',
    number: source.number,
    hash: source.hash,
    representation: source.representation,
  }
}

/** Pure event-local classification shared by initialization, live notifications and cold
 * prefixes. Sole codecs authenticate markers and the complete decoded carrier text. */
export function readShutterProjectionSource(
  event: SessionEvent,
): ShutterProjectionSource | undefined {
  integer(event.seq)
  if (!isSurfaceEvent(event)) return undefined
  const original = deriveEventMessage(event)
  const replacement = readShutterReplacement(event)
  const actual = original === null ? undefined : readBlockTag(original)
  const identity = { seq: Number(event.seq), surfaceType: event.type }
  if (replacement !== undefined)
    return Object.freeze({
      ...identity,
      kind: 'carrier',
      marker: replacement.marker,
      bodyHash: replacement.text === null ? null : canonicalJsonHash(replacement.text).hash,
    })
  if (actual !== undefined)
    return Object.freeze({
      ...identity,
      kind: actual.kind === 'shutter-block-start' ? 'start' : 'end',
      number: actual.number,
      hash: actual.hash,
    })
  return Object.freeze({ ...identity, kind: 'ordinary' })
}

/** Null proves only invisibility. An authenticated actual carrier alone proves a hidden
 * boundary; ordinary custom message projection does not acquire a body-equality constraint. */
function sourceMarker(
  node: ShutterContextNode,
  rawEnd: number,
  readSource: ShutterProjectionSourceReader,
): Marker | undefined {
  const source = readSource(node.seq)
  if (
    source === undefined ||
    source.seq !== node.seq ||
    source.seq >= rawEnd ||
    !isSurfaceEligibleType(source.surfaceType)
  )
    throw new Error('Projection lost its exact fixed surface source')
  const visible = node.message === null ? undefined : marker(node.message)
  if (source.kind === 'carrier') {
    const projected = node.message === null ? undefined : readShutterCarrier(node.message)
    if (
      source.marker.representation === 'hidden'
        ? node.message !== null || source.bodyHash !== null
        : projected === undefined ||
          !sameMarker(projected.marker, source.marker) ||
          canonicalJsonHash(projected.text).hash !== source.bodyHash
    )
      throw new Error('Current carrier differs from its actual source')
    return {
      kind: 'carrier',
      number: source.marker.number,
      hash: source.marker.hash,
      representation: source.marker.representation,
    }
  }
  if (source.kind !== 'ordinary' && source.kind !== 'start' && source.kind !== 'end')
    throw new Error('Invalid projection source classification')
  if (
    visible !== undefined &&
    (source.kind === 'ordinary' ||
      visible.kind !== source.kind ||
      visible.number !== source.number ||
      visible.hash !== source.hash)
  )
    throw new Error('Projected block tag has no matching actual source')
  if (source.kind !== 'ordinary' && visible === undefined)
    throw new Error('Actual block tag is missing from its current model source')
  return visible
}

/** Pure capture validation; replacement nodes may have newer seqs at earlier
 * surface positions. Only seq uniqueness/range is required, not seq ordering. */
function validateCapture<N extends ShutterContextNode>(
  capture: ShutterContextCapture<N>,
): Map<number, number> {
  integer(capture.rawEnd)
  dense(capture.nodes)
  const indices = new Map<number, number>()
  for (const [index, node] of capture.nodes.entries()) {
    if (node === null || typeof node !== 'object') throw new TypeError('Invalid projection node')
    integer(node.seq)
    if (node.seq >= capture.rawEnd || indices.has(node.seq))
      throw new Error('Projection repeats or escapes its fixed raw prefix')
    if (node.message !== null) marker(node.message)
    indices.set(node.seq, index)
  }
  return indices
}

/** Pure authentication of one immutable capture in its actual order; no SQL, asynchronous IO,
 * lifecycle state or completion evidence. Source lookups stay within this capture;
 * carrier seq may be newer than adjacent surface seqs. The explicit lower bound is a raw
 * Session seq from fixed enrollment facts, NEVER an activityId or default 0.
 * Global initial input before the first real managed boundary remains in place.
 * A body between an end/carrier and its real successor is rejected, never reordered. */
export function projectShutterContext<N extends ShutterContextNode>(
  capture: ShutterContextCapture<N>,
  firstManagedRawBoundary: number,
  readSource: ShutterProjectionSourceReader,
): ShutterContextProjection<N> {
  if (typeof readSource !== 'function')
    throw new TypeError('Projection requires its fixed source metadata reader')
  validateCapture(capture)
  integer(firstManagedRawBoundary)
  if (firstManagedRawBoundary > capture.rawEnd)
    throw new Error('Managed boundary exceeds the fixed raw prefix')
  const ordered: VisibleShutterNode<N>[] = []
  const known = new Map<number, { marker: Marker; members: Set<N> }>()
  let active: { marker: Marker; members: Set<N> } | undefined
  for (const original of capture.nodes) {
    const tag = sourceMarker(original, capture.rawEnd, readSource)
    if (tag !== undefined && original.seq < firstManagedRawBoundary)
      throw new Error('Shutter marker precedes the managed raw boundary')
    if (
      tag === undefined &&
      original.seq >= firstManagedRawBoundary &&
      known.size !== 0 &&
      active === undefined
    )
      throw new Error('Managed original message follows an end before its successor start')
    if (original.message === null && tag === undefined) continue
    const node = original as VisibleShutterNode<N>
    if (tag?.kind === 'start') {
      if (active !== undefined || known.has(tag.number))
        throw new Error('Repeated or unclosed Shutter block start')
      const block = { marker: tag, members: new Set<N>([node]) }
      known.set(tag.number, block)
      active = block
      ordered.push(node)
    } else if (tag?.kind === 'end') {
      if (
        active === undefined ||
        active.marker.number !== tag.number ||
        active.marker.hash !== tag.hash
      )
        throw new Error('Shutter end has no matching current start')
      active.members.add(node)
      ordered.push(node)
      active = undefined
    } else if (tag?.kind === 'carrier') {
      if (active !== undefined || known.has(tag.number))
        throw new Error('Carrier conflicts with a current Shutter block')
      known.set(tag.number, {
        marker: tag,
        members: tag.representation === 'hidden' ? new Set() : new Set([node]),
      })
      if (tag.representation !== 'hidden') ordered.push(node)
    } else {
      ordered.push(node)
      if (node.seq < firstManagedRawBoundary) {
        if (active !== undefined)
          throw new Error('Unmanaged prefix interleaves managed block members')
      } else if (active !== undefined) active.members.add(node)
    }
  }
  const modelIndices = new Map(ordered.map((node, index) => [node.seq, index]))
  const blocks = [...known.values()].flatMap((block) =>
    block.marker.representation === 'hidden'
      ? []
      : [
          Object.freeze({
            blockNumber: block.marker.number,
            hash: block.marker.hash,
            representation: block.marker.representation,
            messageIndices: Object.freeze(
              [...block.members].map((node) => modelIndices.get(node.seq)!).sort((a, b) => a - b),
            ),
          }),
        ],
  )
  return Object.freeze({
    rawEnd: capture.rawEnd,
    firstManagedRawBoundary,
    nodes: Object.freeze(ordered),
    blocks: Object.freeze(blocks),
  })
}

interface SurfaceRegion {
  readonly number: number
  readonly hash: string
  readonly representation: Representation
  readonly positions: number[]
  readonly indices: number[]
}
interface SurfaceRegions {
  readonly regions: ReadonlyMap<number, SurfaceRegion>
}
interface CurrentMembers {
  readonly region: SurfaceRegion | undefined
  readonly positions: readonly number[]
  readonly seqs: number[]
  readonly indices: number[]
  readonly current: ShutterModelBlock | undefined
}

/** Pure fixed-prefix/order validation before interpreting any current boundary. */
function validateRangeProjection<N extends ShutterContextNode>(
  capture: ShutterContextCapture<N>,
  projection: ShutterContextProjection<N>,
  events: readonly SessionEvent[],
): Map<number, number> {
  const surfaceIndices = validateCapture(capture)
  if (projection.rawEnd !== capture.rawEnd)
    throw new Error('Projection belongs to another fixed raw prefix')
  integer(projection.firstManagedRawBoundary)
  if (projection.firstManagedRawBoundary > capture.rawEnd) {
    throw new Error('Managed boundary exceeds the fixed raw prefix')
  }
  const visible = capture.nodes.filter((node) => node.message !== null)
  if (
    projection.nodes.length !== visible.length ||
    projection.nodes.some((node, index) => node !== visible[index])
  )
    throw new Error('Projection does not preserve actual capture order and identities')
  dense(events)
  if (events.length !== capture.rawEnd || events.some((event, index) => event.seq !== index)) {
    throw new Error('Surface proof requires its exact complete raw prefix')
  }
  return surfaceIndices
}

/** Only actual source markers establish regions. Temporary ownership indices belong to this
 * one pure calculation; ordinary null nodes remain originals, never hidden boundaries. */
function surfaceRegions<N extends ShutterContextNode>(
  capture: ShutterContextCapture<N>,
  projection: ShutterContextProjection<N>,
  events: readonly SessionEvent[],
): SurfaceRegions {
  const regions = new Map<number, SurfaceRegion>()
  const owners = new Map<number, SurfaceRegion>()
  let active: SurfaceRegion | undefined
  let lastBoundary: number | undefined
  const register = (region: SurfaceRegion): void => {
    if (regions.has(region.number)) throw new Error('Repeated current block surface identity')
    regions.set(region.number, region)
  }
  for (const [index, node] of capture.nodes.entries()) {
    const boundary = sourceMarker(node, capture.rawEnd, (seq) =>
      readShutterProjectionSource(events[seq]!),
    )
    if (boundary?.kind === 'carrier') {
      if (active !== undefined) {
        throw new Error('Carrier conflicts with current raw members')
      }
      const source = boundary
      register({
        number: source.number,
        hash: source.hash,
        representation: source.representation,
        positions: [index],
        indices: [],
      })
      lastBoundary = source.number
    } else if (boundary?.kind === 'start') {
      if (active !== undefined) throw new Error('Current raw block start overlaps another block')
      active = {
        number: boundary.number,
        hash: boundary.hash,
        representation: 'raw',
        positions: [index],
        indices: [],
      }
      register(active)
    } else if (boundary?.kind === 'end') {
      if (
        active === undefined ||
        active.number !== boundary.number ||
        active.hash !== boundary.hash
      ) {
        throw new Error('Current raw block end has no matching actual start')
      }
      active.positions.push(index)
      lastBoundary = active.number
      active = undefined
    } else if (active !== undefined) active.positions.push(index)
    else if (lastBoundary !== undefined && node.seq >= projection.firstManagedRawBoundary)
      throw new Error('Managed original message follows an end before its successor start')
  }
  for (const region of regions.values()) {
    for (const position of region.positions) owners.set(capture.nodes[position]!.seq, region)
  }
  for (const [index, node] of projection.nodes.entries()) owners.get(node.seq)?.indices.push(index)
  return { regions }
}

/** Pure original membership validation; the same sets span every selected source so no
 * block identity or original member can silently acquire two owners. */
function validateRangeSource<N extends ShutterContextNode>(
  source: ShutterBlockSources,
  projection: ShutterContextProjection<N>,
  capture: ShutterContextCapture<N>,
  events: readonly SessionEvent[],
  numbers: Set<number>,
  rawOwners: Set<number>,
): void {
  integer(source.blockNumber, 1)
  if (numbers.has(source.blockNumber)) throw new Error('Repeated block source metadata')
  numbers.add(source.blockNumber)
  if (!['raw', 'reduced', 'minimal', 'distilled', 'hidden'].includes(source.representation)) {
    throw new TypeError('Invalid source representation')
  }
  digest(source.hash)
  dense(source.rawSourceSeqs)
  if (source.rawSourceSeqs.length === 0)
    throw new Error('Block source requires complete original membership')
  let previous = -1
  for (const seq of source.rawSourceSeqs) {
    integer(seq)
    if (
      seq <= previous ||
      seq < projection.firstManagedRawBoundary ||
      seq >= capture.rawEnd ||
      rawOwners.has(seq)
    ) {
      throw new Error('Invalid or overlapping original block source')
    }
    const original = events[seq]!
    const message = deriveEventMessage(original)
    const tag = message === null ? undefined : readBlockTag(message)
    if (
      !isAppendSurfaceEvent(original) ||
      (message !== null && readShutterCarrier(message) !== undefined) ||
      (tag !== undefined && (tag.number !== source.blockNumber || tag.hash !== source.hash))
    ) {
      throw new Error('Original metadata names another block or a representation copy')
    }
    rawOwners.add(seq)
    previous = seq
  }
  const first = deriveEventMessage(events[source.rawSourceSeqs[0]!]!)
  const start = first === null ? undefined : readBlockTag(first)
  if (
    start?.kind !== 'shutter-block-start' ||
    start.number !== source.blockNumber ||
    start.hash !== source.hash
  )
    throw new Error('Original block source does not begin at its real start')
}

/** Read just this source's existing region/model coordinates from the operation-local indices. */
function currentMembers<N extends ShutterContextNode>(
  source: ShutterBlockSources,
  surface: SurfaceRegions,
  capture: ShutterContextCapture<N>,
  known: ReadonlyMap<number, ShutterModelBlock>,
): CurrentMembers {
  const region = surface.regions.get(source.blockNumber)
  const positions = region?.positions ?? []
  if (positions.some((index, i) => index !== positions[0]! + i)) {
    throw new Error('Source surface range is incomplete or interleaved')
  }
  const seqs = positions.map((index) => capture.nodes[index]!.seq)
  const indices = region?.indices ?? []
  const current = known.get(source.blockNumber)
  return { region, positions, seqs, indices, current }
}

function validateRawRange(
  source: ShutterBlockSources,
  members: CurrentMembers,
  events: readonly SessionEvent[],
  surfaceIndices: ReadonlyMap<number, number>,
): void {
  const { region, seqs, indices, current } = members
  if (source.receiptSeq !== null)
    throw new Error('Current raw source cannot carry a replacement receipt')
  if (
    current === undefined ||
    current.hash !== source.hash ||
    current.representation !== 'raw' ||
    region?.hash !== source.hash ||
    region.representation !== 'raw' ||
    indices.length !== current.messageIndices.length ||
    indices.some((index, i) => index !== current.messageIndices[i])
  ) {
    throw new Error('Raw model range differs from its actual source')
  }
  const originals = new Set(source.rawSourceSeqs)
  for (const seq of seqs) {
    if (isAppendSurfaceEvent(events[seq]!) && !originals.has(seq)) {
      throw new Error('Current raw range lost an unchanged original member')
    }
  }
  const currentSeqs = new Set(seqs)
  for (const seq of source.rawSourceSeqs) {
    if (surfaceIndices.has(seq) && !currentSeqs.has(seq)) {
      throw new Error('Original metadata names another current surface range')
    }
  }
}

function validateCarrierRange(source: ShutterBlockSources, members: CurrentMembers): void {
  const { region, seqs, indices, current } = members
  if (source.receiptSeq === null)
    throw new Error('Compressed source requires its actual accepted receipt')
  integer(source.receiptSeq)
  if (
    region === undefined ||
    region.hash !== source.hash ||
    region.representation !== source.representation ||
    seqs.length !== 1 ||
    seqs[0] !== source.receiptSeq
  ) {
    throw new Error('Current carrier differs from its accepted receipt source')
  }
  if (source.representation === 'hidden') {
    if (indices.length !== 0 || current !== undefined) {
      throw new Error('Hidden source still has model-visible members')
    }
  } else if (
    current === undefined ||
    current.hash !== source.hash ||
    current.representation !== source.representation ||
    current.messageIndices.length !== 1 ||
    indices[0] !== current.messageIndices[0]
  ) {
    throw new Error('Visible carrier differs from its original block source')
  }
}

/** Pure same-prefix surface ownership. Actual tags/carriers define boundaries, including
 * a hidden carrier whose public model node is null. Ordinary null originals are members,
 * not guessed hidden boundaries. SDK rewrites change surface seqs without changing the
 * immutable original refs. Work and temporary indices grow with the fixed prefix/surface. */
export function readShutterSourceRanges<N extends ShutterContextNode>(
  capture: ShutterContextCapture<N>,
  projection: ShutterContextProjection<N>,
  sources: readonly ShutterBlockSources[],
  events: readonly SessionEvent[],
): readonly ShutterSourceRange[] {
  const surfaceIndices = validateRangeProjection(capture, projection, events)
  const known = new Map(projection.blocks.map((block) => [block.blockNumber, block]))
  const surface = surfaceRegions(capture, projection, events)
  dense(sources)
  const numbers = new Set<number>()
  const rawOwners = new Set<number>()
  return Object.freeze(
    sources.map((source) => {
      validateRangeSource(source, projection, capture, events, numbers, rawOwners)
      const members = currentMembers(source, surface, capture, known)
      if (source.representation === 'raw') {
        validateRawRange(source, members, events, surfaceIndices)
      } else validateCarrierRange(source, members)
      return Object.freeze({
        blockNumber: source.blockNumber,
        rawSourceSeqs: Object.freeze([...source.rawSourceSeqs]),
        surfaceSourceSeqs: Object.freeze(members.seqs),
        surfaceStartIndex: members.positions[0] ?? null,
        surfaceEndIndexExclusive:
          members.positions.length === 0 ? null : members.positions.at(-1)! + 1,
        modelMessageIndices: Object.freeze(members.indices),
      })
    }),
  )
}

/** Pure fixed marker equality; body text and current surface ownership are checked separately. */
function sameMarker(left: ReplacementCarrierMarker, right: ReplacementCarrierMarker): boolean {
  return (
    left.kind === right.kind &&
    left.decisionKey === right.decisionKey &&
    left.ownerSessionId === right.ownerSessionId &&
    left.number === right.number &&
    left.hash === right.hash &&
    left.representation === right.representation
  )
}
