import { validRecordedChoice } from '../maintenance/block.js'
import { isDenseArray } from '../validation.js'
import type { FixedContextPlanReading } from './fixed-context-types.js'
import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { readBlockTag } from '../source/block-tag.js'
import type { ContextMeter } from './context-meter.js'
import type {
  MeterBlockCoverage,
  MeterContext,
  MeterInspectionInput,
  MeterInspectionResult,
  MeterOperation,
} from './types.js'
import {
  readShutterProjectionSource,
  publicShutterMessages,
  projectShutterContext,
  readShutterSourceRanges,
} from '../source/shutter-context-projection.js'
import type {
  ShutterPublicContext,
  ShutterContextCapture,
  ShutterContextNode,
  ShutterProjectionSourceReader,
  ShutterSourceRange,
} from '../source/shutter-context-projection.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { parseRequestControlOverrides } from '../call/request-controls.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../storage/primitives.js'
import type {
  BlockReading,
  ContextCapture,
  ContextReading,
} from '../storage/accounting/context-types.js'
import type {
  CapturedBlock,
  CurrentBlockRating,
  PreparedSummaryReference,
} from '../storage/maintenance/block-types.js'
import type { BlockRepresentation } from '../storage/primitives.js'

/** Cold texts resolved from an already accepted summary, never a model's unaccepted output.
 * A later first summary can create a new hypothesis for old I; it cannot revise I or an old sample. */
export interface PreparedBlockText {
  readonly summary: PreparedSummaryReference
  readonly rating: CurrentBlockRating
  readonly reduced: string
  readonly minimal: string
}

export interface BlockMeasurementMaterial {
  /** The exact block object in capture.blocks; no second metadata/ownership protocol. */
  readonly captured: CapturedBlock
  /** Only compressed current sources need cold originals. These are complete sources.raw members,
   * including nulls, with the SAME fixed prefix's public message projection applied. A live Session
   * read after async IO is not such a projection. Current raw uses its already captured surface. */
  readonly rawModelNodes: readonly ShutterContextNode[] | null
  readonly prepared: PreparedBlockText | null
}

export interface FixedBlockReadingsInput {
  readonly capture: Pick<
    ContextCapture,
    'basisActivityId' | 'rawEnd' | 'dependsOnActivityId' | 'firstManagedRawBoundary' | 'blocks'
  >
  readonly surface: ShutterContextCapture
  /** Borrowed from the SAME fixed public source. It supplies actual carrier/null metadata;
   * model messages and immutable original membership are not substitutes for surface provenance. */
  readonly rawPrefix: readonly SessionEvent[]
  readonly controls: Pick<MeterContext, 'tools' | 'toolHistory' | 'reasoningEffort' | 'system'>
  readonly controlOverrides: ContextReading['controlOverrides']
  /** Only newly needed interval/volume/hypothesis samples, not every old candidate on every request. */
  readonly targets: readonly BlockMeasurementMaterial[]
}

export interface FixedBlockReadings {
  readonly context: ContextReading
  readonly blocks: readonly BlockReading[]
  /** Current I's full-encoding coverage, independent of prefix readings and actual plan p. */
  readonly coverage: readonly MeterBlockCoverage[]
}

export interface FixedContextPlanChoice {
  readonly captured: CapturedBlock
  readonly targetRepresentation: Exclude<BlockRepresentation, 'raw'>
  readonly distilledText?: string
  readonly prepared: PreparedBlockText | null
}
export interface FixedContextPlanInput extends Omit<FixedBlockReadingsInput, 'targets'> {
  /** Actual D only. Old candidates keep their original four-tier sample identities. */
  readonly choices: readonly FixedContextPlanChoice[]
}

interface FixedInput {
  readonly context: MeterContext
  readonly ranges: readonly ShutterSourceRange[]
  readonly source: Omit<ContextReading, 'inputTokens'>
}

/** Pure detached metric data, not a persisted input wrapper. The copied content/schema/history
 * consists of DSH's serializable vocabulary. Freeze it before any attachment resolver can reenter. */
function detached<T>(value: T): T {
  const copy = structuredClone(value)
  const freeze = (item: unknown): void => {
    if (item === null || typeof item !== 'object') return
    for (const child of Object.values(item)) freeze(child)
    Object.freeze(item)
  }
  freeze(copy)
  return copy
}

/** Copy the message header by value and detach all metric-relevant content. Opaque source/replay
 * metadata is not traversed/frozen and is never consulted by ContextMeter. No new Message ID exists. */
function detachedMessage<T extends RequestMessage>(message: T): T {
  const copy = Object.assign({}, message, { content: detached(message.content) })
  Object.freeze(copy)
  return copy
}

function dense(values: readonly unknown[]): void {
  if (!isDenseArray(values)) throw new TypeError('Fixed measurement arrays must be dense')
}

/** Pure matching of the actual marker sources; a nonnull column alone is not a start/end proof. */
function rawEndpoints(
  captured: CapturedBlock,
  start: ShutterContextNode | undefined,
  end: ShutterContextNode | undefined,
): ShutterContextNode {
  const block = captured.block
  const startTag =
    start?.message === null || start === undefined ? undefined : readBlockTag(start.message)
  const endTag = end?.message === null || end === undefined ? undefined : readBlockTag(end.message)
  if (
    startTag?.kind !== 'shutter-block-start' ||
    endTag?.kind !== 'shutter-block-end' ||
    startTag.number !== block.blockNumber ||
    endTag.number !== block.blockNumber ||
    startTag.hash !== block.hash ||
    endTag.hash !== block.hash
  )
    throw new Error('Raw hypothesis lacks its real matching start/end')
  return start!
}

/** Pure model-input preparation shared by hot ordinary readings and cold block/plan geometry.
 * Original membership and carrier provenance remain fixedInput's separate complete-prefix proof. */
function modelInput(
  capture: Pick<
    ContextCapture,
    'basisActivityId' | 'rawEnd' | 'dependsOnActivityId' | 'firstManagedRawBoundary'
  >,
  surface: ShutterContextCapture,
  readSource: ShutterProjectionSourceReader,
  inputControls: FixedBlockReadingsInput['controls'],
  controlOverrides: ContextReading['controlOverrides'],
) {
  const projection = projectShutterContext(surface, capture.firstManagedRawBoundary, readSource)
  return {
    projection,
    ...messageInput(
      capture,
      surface.rawEnd,
      projection.nodes.map((node) => node.message),
      inputControls,
      controlOverrides,
    ),
  }
}

/** Pure common request preparation. Hot messages are public SDK derivations; cold messages
 * additionally carry exact replayed seq geometry. Neither path invents a durable input identity. */
function messageInput(
  capture: Pick<
    ContextCapture,
    'basisActivityId' | 'rawEnd' | 'dependsOnActivityId' | 'firstManagedRawBoundary'
  >,
  rawEnd: number,
  messages: readonly Message[],
  inputControls: FixedBlockReadingsInput['controls'],
  controlOverrides: ContextReading['controlOverrides'],
) {
  activityBasis(capture.basisActivityId)
  rawCut(capture.rawEnd)
  rawCut(capture.firstManagedRawBoundary)
  if (capture.dependsOnActivityId === null)
    throw new Error('A context reading requires a real processed raw source')
  activityId(capture.dependsOnActivityId)
  if (capture.dependsOnActivityId > capture.basisActivityId || rawEnd !== capture.rawEnd)
    throw new Error('Context source or surface differs from its fixed basis')
  if (messages.length === 0)
    throw new Error(
      'Request precheck requires a nonempty actual model context; after has its own source',
    )
  // All metric content detaches before Native/resolver reentry. This pure operation neither
  // captures a new Session cut nor allocates a call/measurement/observation identity.
  parseRequestControlOverrides(controlOverrides)
  const hasSystem = Object.hasOwn(inputControls, 'system')
  const system = inputControls.system
  if (hasSystem && (typeof system !== 'string' || !system.isWellFormed()))
    throw new TypeError('Fixed system control must be a well-formed string')
  const controls: FixedBlockReadingsInput['controls'] = Object.freeze({
    tools: detached(inputControls.tools),
    ...(inputControls.toolHistory === undefined
      ? {}
      : { toolHistory: detached(inputControls.toolHistory) }),
    ...(inputControls.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: inputControls.reasoningEffort }),
    ...(hasSystem && typeof system === 'string' ? { system } : {}),
  })
  return {
    context: {
      ...controls,
      messages: messages.map(detachedMessage),
    },
    source: Object.freeze({
      dependsOnActivityId: capture.dependsOnActivityId,
      basisActivityId: capture.basisActivityId,
      controlOverrides,
    }),
  }
}

/** Pure fixed-source validation. SQL proves complete membership and accepted FK/kinds; this checks
 * the supplied source relationships and same-capture geometry without inventing missing evidence. */
function fixedInput(
  input: Omit<FixedBlockReadingsInput, 'targets'>,
  targets: readonly CapturedBlock[],
): FixedInput {
  const capture = input.capture
  const model = modelInput(
    capture,
    input.surface,
    (seq) => readShutterProjectionSource(input.rawPrefix[seq]!),
    input.controls,
    input.controlOverrides,
  )
  dense(capture.blocks)
  dense(targets)
  const captured = new Set(capture.blocks)
  const numbers = new Set<number>()
  for (const target of targets) {
    const block = target.block
    blockNumber(block.blockNumber)
    if (
      !captured.has(target) ||
      numbers.has(block.blockNumber) ||
      target.sources.blockNumber !== block.blockNumber
    )
      throw new Error('Target is not one distinct block of this capture')
    numbers.add(block.blockNumber)
    if (
      block.hash === null ||
      block.startTagSeq === null ||
      block.endTagSeq === null ||
      block.sealActivityId === null
    )
      throw new Error('Sampling requires a sealed block with its real start identity')
    if (block.representation === 'hidden')
      throw new Error(
        'Hidden blocks do not create new visible candidates or guessed insertion cuts',
      )
    activityId(block.sealActivityId)
    if (block.sealActivityId > capture.basisActivityId)
      throw new Error('Block seal exceeds the fixed context')
    for (const ref of target.sources.receipt === null
      ? target.sources.raw
      : [...target.sources.raw, target.sources.receipt]) {
      activityId(ref.activityId)
      if (ref.activityId > capture.basisActivityId || ref.seq >= capture.rawEnd)
        throw new Error('Block source exceeds the fixed context')
    }
  }
  const projection = model.projection
  const surfaceNodes = new Map(input.surface.nodes.map((node) => [node.seq, node]))
  for (const target of targets)
    if (target.block.representation === 'raw') {
      rawEndpoints(
        target,
        surfaceNodes.get(target.block.startTagSeq!),
        surfaceNodes.get(target.block.endTagSeq!),
      )
    }
  const ranges = readShutterSourceRanges(
    input.surface,
    projection,
    targets.map((target) => ({
      blockNumber: target.block.blockNumber,
      hash: target.block.hash,
      representation: target.block.representation,
      rawSourceSeqs: target.sources.raw.map((ref) => ref.seq),
      receiptSeq: target.sources.receipt?.seq ?? null,
    })),
    input.rawPrefix,
  )
  for (const range of ranges) {
    const indices = range.modelMessageIndices
    if (indices.length === 0 || indices.some((index, i) => index !== indices[0]! + i))
      throw new Error(
        'Target has no proved contiguous model range; no insertion cut can be guessed',
      )
  }
  return { ranges, context: model.context, source: model.source }
}

/** Pure preparation of the ONE fixed original I and its explicit target geometry. Plan and
 * final economic comparisons share fixedInput's source validation, projection and detached
 * controls; this is the existing native input vocabulary, not a new input/measurement fact.
 * No IO occurs and no live Session/current config is read. */
export function prepareFixedContextInput(
  input: Omit<FixedBlockReadingsInput, 'targets'>,
  targets: readonly CapturedBlock[],
): MeterInspectionInput {
  const fixed = fixedInput(input, targets)
  return Object.freeze({
    id: 'I',
    context: fixed.context,
    blocks: Object.freeze(
      fixed.ranges.map((range) =>
        Object.freeze({ id: String(range.blockNumber), messageIndices: range.modelMessageIndices }),
      ),
    ),
  })
}

function sameSummary(a: PreparedSummaryReference, b: PreparedSummaryReference): boolean {
  return (
    a.completionActivityId === b.completionActivityId &&
    a.reducedPayloadId === b.reducedPayloadId &&
    a.minimalPayloadId === b.minimalPayloadId &&
    a.auditPayloadId === b.auditPayloadId
  )
}

/** Pure accepted-reference checks. Body/FK authenticity is the fixed reader's contract and remains
 * the writer's acceptance check; syntactically valid model output alone is not accepted provenance. */
export function validatePreparedBlockText(
  captured: CapturedBlock,
  prepared: PreparedBlockText | null,
  basis: ContextCapture['basisActivityId'],
): PreparedBlockText | null {
  activityBasis(basis)
  const block = captured.block
  if (
    (block.summary !== null && block.summary.completionActivityId > basis) ||
    (block.rating !== null && block.rating.activityId > basis)
  )
    throw new Error('Captured summary/rating exceeds the fixed context basis')
  if (prepared === null) {
    if (block.summary !== null || block.rating !== null || block.representation !== 'raw')
      throw new Error('Prepared source requires its accepted summary and rating material')
    return null
  }
  activityId(prepared.summary.completionActivityId)
  activityId(prepared.rating.activityId)
  for (const id of [
    prepared.summary.reducedPayloadId,
    prepared.summary.minimalPayloadId,
    prepared.summary.auditPayloadId,
  ]) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
      throw new TypeError('Summary requires its accepted payload references')
  }
  if (
    typeof prepared.reduced !== 'string' ||
    !prepared.reduced.isWellFormed() ||
    typeof prepared.minimal !== 'string' ||
    !prepared.minimal.isWellFormed()
  )
    throw new TypeError('Summary texts must be well-formed strings')
  if (
    canonicalJsonHash(prepared.reduced).hash !== prepared.summary.reducedPayloadId ||
    canonicalJsonHash(prepared.minimal).hash !== prepared.summary.minimalPayloadId
  )
    throw new Error('Cold summary text differs from its accepted content identity')
  if (block.summary === null) {
    if (
      block.rating !== null ||
      block.representation !== 'raw' ||
      prepared.rating.activityId !== prepared.summary.completionActivityId
    )
      throw new Error('A late first hypothesis requires its real initial summary rating')
    if (prepared.summary.completionActivityId <= basis)
      throw new Error('A first summary absent from I must have been accepted after its basis')
  } else if (
    block.rating === null ||
    !sameSummary(block.summary, prepared.summary) ||
    canonicalJson(block.rating) !== canonicalJson(prepared.rating)
  )
    throw new Error('Summary or rating changed from the fixed context source')
  return prepared
}

/** Temporary hypothetical RequestMessage only: no DSH/event/activity identity is allocated. */
function summaryMessage(
  captured: CapturedBlock,
  representation: 'reduced' | 'minimal' | 'distilled',
  body: string,
): RequestMessage {
  const block = captured.block
  const identity = `${block.blockNumber}|${block.hash!.slice(0, 8)}|${representation}`
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `<shutter_block_start:${identity}>\n${body}\n<shutter_block_end:${identity}>`,
      },
    ],
  }
}

/** Complete fixed raw membership is supplied separately from the carrier. Real tags bound
 * that original order; no hypothetical input repairs or reorders missing boundaries. */
function rawMessages(
  captured: CapturedBlock,
  nodes: readonly ShutterContextNode[] | null,
): readonly Message[] {
  if (nodes === null)
    throw new Error('Compressed raw hypothesis requires complete fixed original model sources')
  dense(nodes)
  if (
    nodes.length !== captured.sources.raw.length ||
    nodes.some((node, index) => node.seq !== captured.sources.raw[index]!.seq)
  )
    throw new Error('Raw hypothesis does not match complete original membership')
  const block = captured.block
  const end = nodes.at(-1)
  const start = rawEndpoints(captured, nodes[0], end)
  if (start.seq !== block.startTagSeq || end!.seq !== block.endTagSeq)
    throw new Error('Raw hypothesis does not have its actual start/end at its original boundaries')
  for (const node of nodes)
    if (node.message !== null) {
      const tag = readBlockTag(node.message)
      if (tag !== undefined && node !== start && node !== end)
        throw new Error('Raw hypothesis contains another block marker')
    }
  return nodes.flatMap((node) => (node.message === null ? [] : [detachedMessage(node.message)]))
}

/** Pure same-I replacement; model positions are never native cache positions or raw replacement seqs. */
function replace(
  context: MeterContext,
  range: ShutterSourceRange,
  messages: readonly RequestMessage[],
): MeterContext {
  const indices = range.modelMessageIndices
  return {
    ...context,
    messages: [
      ...context.messages.slice(0, indices[0]!),
      ...messages,
      ...context.messages.slice(indices.at(-1)! + 1),
    ],
  }
}

/** An empty remaining hypothesis is a real full-recipe prefix, not an empty unknown reference. */
function hypothesisInput(id: string, context: MeterContext): MeterInspectionInput {
  return context.messages.length === 0
    ? { id, prefix: context, blocks: [] }
    : { id, context, blocks: [] }
}

/** Pure plan geometry normalization. Source/choice arrays retain their own identities and
 * mappings; only the returned Native coverage is ordered by its actual encoded start. Shared
 * BPE/template coordinates tie by first original model-message position, never block number. */
function planCoverage(
  blocks: readonly MeterBlockCoverage[],
  input: MeterInspectionInput,
): readonly MeterBlockCoverage[] {
  const positions = new Map(input.blocks.map((block) => [block.id, block.messageIndices[0]!]))
  for (const block of blocks)
    if (
      block.start === null ||
      block.end === null ||
      block.ranges.length === 0 ||
      !positions.has(block.id)
    )
      throw new Error('Visible plan target lacks its real Native coverage')
  return Object.freeze(
    [...blocks].sort(
      (left, right) =>
        left.start! - right.start! || positions.get(left.id)! - positions.get(right.id)!,
    ),
  )
}

/** Transient IO aggregation only. A caller can reject early; every issued native responsibility is
 * observed to its actual exit before aggregate actual settles, including distinct late failures. */
function operation<T>(
  result: Promise<T>,
  issued: readonly MeterOperation<unknown>[],
): MeterOperation<T> {
  const actual = Promise.allSettled(issued.map((item) => item.actual)).then((outcomes) => {
    const errors = outcomes
      .filter((outcome) => outcome.status === 'rejected')
      .map((outcome) => outcome.reason as unknown)
    if (errors.length !== 0)
      throw errors.every((error) => error === errors[0])
        ? errors[0]
        : new AggregateError(errors, 'Fixed-context native operations failed')
  })
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(result, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** Hot ordinary measurement uses actual public message order and authenticated projected
 * boundaries, never guesses ordinary seqs from IDs. Its IO/actual owns only Native work;
 * cold block sampling separately proves complete original/source membership. */
export function measureCapturedModelContext(
  capture: Pick<
    ContextCapture,
    'basisActivityId' | 'rawEnd' | 'dependsOnActivityId' | 'firstManagedRawBoundary'
  >,
  surface: ShutterPublicContext,
  controls: FixedBlockReadingsInput['controls'],
  controlOverrides: ContextReading['controlOverrides'],
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<ContextReading> {
  let fixed: ReturnType<typeof messageInput>
  try {
    fixed = messageInput(
      capture,
      surface.rawEnd,
      publicShutterMessages(surface, capture.firstManagedRawBoundary),
      controls,
      controlOverrides,
    )
  } catch (cause) {
    return operation(Promise.reject(cause), [])
  }
  const native = meter.countRequest(fixed.context, signal)
  return operation(
    native.then((inputTokens) => Object.freeze({ ...fixed.source, inputTokens })),
    [native],
  )
}

interface BlockInspectionRow {
  readonly blockNumber: BlockReading['blockNumber']
  readonly ratingActivityId: BlockReading['ratingActivityId']
  readonly sourceRepresentation: BlockRepresentation
  readonly ids: Record<Exclude<BlockRepresentation, 'distilled'>, string | null>
}

/** Pure interpretation of the original inspection/prefix results; no IO or fact is added. */
function decodeBlockReadings(
  fixed: FixedInput,
  rows: readonly BlockInspectionRow[],
  measured: Awaited<ReturnType<ContextMeter['inspect']>>,
  prefixTokens: readonly number[],
): FixedBlockReadings {
  const byId = new Map(measured.inputs.map((item) => [item.id, item]))
  const blocks = rows.map((row, index): BlockReading =>
    Object.freeze({
      blockNumber: row.blockNumber,
      ratingActivityId: row.ratingActivityId,
      sourceRepresentation: row.sourceRepresentation,
      rawContextTokens: byId.get(row.ids.raw!)!.inputTokens,
      hiddenContextTokens: byId.get(row.ids.hidden!)!.inputTokens,
      reducedContextTokens:
        row.ids.reduced === null ? null : byId.get(row.ids.reduced)!.inputTokens,
      minimalContextTokens:
        row.ids.minimal === null ? null : byId.get(row.ids.minimal)!.inputTokens,
      prefixContextTokens: prefixTokens[index]!,
    }),
  )
  return Object.freeze({
    context: Object.freeze({ ...fixed.source, inputTokens: byId.get('I')!.inputTokens }),
    blocks: Object.freeze(blocks),
    coverage: measured.inputs[0]!.blocks,
  })
}

/**
 * Read new block hypotheses against exactly one fixed, nonempty actual request I. This is the request
 * precheck producer, not an after writer. No Block, SQL, interval, volume reference
 * or business identity is changed. Raw/hidden differences and next-tier differences remain signed.
 * With N surface nodes and R requested original-source members, current projection/range validation
 * costs O(N log N + R). Full renders/encodings and serialized buffers grow with targets * complete-I,
 * plus cold raw hypotheses/text and prefix encodings; bulk JSONL does not make this O(I). Temporary
 * arrays cost O(targets * N), wire buffers O(targets * complete-I). Status reads must not invoke it
 * to fabricate a missing stored sample. No historical samples are enumerated or installed here.
 */
export function measureFixedBlockReadings(
  input: FixedBlockReadingsInput,
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<FixedBlockReadings> {
  let fixed: FixedInput
  let rows: BlockInspectionRow[]
  let inputs: MeterInspectionInput[]
  try {
    dense(input.targets)
    fixed = fixedInput(
      input,
      input.targets.map((target) => target.captured),
    )
    inputs = [
      {
        id: 'I',
        context: fixed.context,
        blocks: fixed.ranges.map((range) => ({
          id: String(range.blockNumber),
          messageIndices: range.modelMessageIndices,
        })),
      },
    ]
    rows = input.targets.map((target, index) => {
      const captured = target.captured
      const block = captured.block
      const range = fixed.ranges[index]!
      const prepared = validatePreparedBlockText(
        captured,
        target.prepared,
        fixed.source.basisActivityId,
      )
      if (block.representation === 'raw' && target.rawModelNodes !== null)
        throw new Error(
          'Current raw must use its already fixed surface, not a second raw projection',
        )
      const ids: Record<Exclude<BlockRepresentation, 'distilled'>, string | null> = {
        raw: null,
        reduced: null,
        minimal: null,
        hidden: null,
      }
      for (const representation of ['raw', 'reduced', 'minimal', 'hidden'] as const) {
        if ((representation === 'reduced' || representation === 'minimal') && prepared === null)
          continue
        if (representation === block.representation) {
          ids[representation] = 'I'
          continue
        }
        const messages =
          representation === 'raw'
            ? rawMessages(captured, target.rawModelNodes)
            : representation === 'hidden'
              ? []
              : [summaryMessage(captured, representation, prepared![representation])]
        const id = `block-${block.blockNumber}-${representation}`
        ids[representation] = id
        inputs.push(hypothesisInput(id, replace(fixed.context, range, messages)))
      }
      return {
        blockNumber: block.blockNumber,
        ratingActivityId: prepared?.rating.activityId ?? null,
        sourceRepresentation: block.representation,
        ids,
      }
    })
  } catch (cause) {
    return operation(Promise.reject(cause), [])
  }
  // Every payload is converted/fixed synchronously before this function returns. These are actual
  // IO operations, not accepted measurement identities; the caller registers aggregate actual.
  const inspection = meter.inspect({ inputs, comparisons: [] }, signal)
  const prefixes = fixed.ranges.map((range) =>
    meter.countPrefix(
      {
        ...fixed.context,
        messages: fixed.context.messages.slice(0, range.modelMessageIndices[0]!),
      },
      signal,
    ),
  )
  const result = Promise.all([inspection, Promise.all(prefixes)]).then(
    ([measured, prefixTokens]) => {
      return decodeBlockReadings(fixed, rows, measured, prefixTokens)
    },
  )
  return operation(result, [inspection, ...prefixes])
}

function distilledBody(choice: FixedContextPlanChoice): string {
  const body = choice.distilledText
  if (choice.captured.block.representation !== 'minimal' || !body?.trim() || !body.isWellFormed())
    throw new Error('Invalid minimal to distilled proposal')
  return body
}

/** Read each new proposal and its hidden baseline on the same unmodified decision I.
 * Pure inspection outside Ordered. Reused precheck proposals never pass through here. */
export function measureDistillations(
  input: FixedContextPlanInput,
  planTokens: number,
  sameContextHidden: ReadonlyMap<number, number>,
  meter: ContextMeter,
  signal: AbortSignal,
) {
  const choices = input.choices.filter((choice) => choice.targetRepresentation === 'distilled')
  const fixed = fixedInput(
    input,
    choices.map((choice) => choice.captured),
  )
  const lengths = new Map<string, number>()
  const inputs: MeterInspectionInput[] = []
  for (const [index, choice] of choices.entries()) {
    const range = fixed.ranges[index]!
    const number = range.blockNumber
    // Only a singleton downgrade is identical to the whole plan. A hidden
    // baseline is reusable only with the same ordinary context measurement.
    if (input.choices.length === 1) lengths.set('distilled-' + number, planTokens)
    else {
      const message = summaryMessage(choice.captured, 'distilled', distilledBody(choice))
      inputs.push(hypothesisInput('distilled-' + number, replace(fixed.context, range, [message])))
    }
    const hidden = sameContextHidden.get(number)
    if (hidden !== undefined) lengths.set('hidden-' + number, hidden)
    else inputs.push(hypothesisInput('hidden-' + number, replace(fixed.context, range, [])))
  }
  const collect = () =>
    new Map(
      choices.map((choice) => {
        const number = choice.captured.block.blockNumber
        const contextTokens = lengths.get('distilled-' + number)
        const hiddenTokens = lengths.get('hidden-' + number)
        if (contextTokens === undefined || hiddenTokens === undefined)
          throw new Error('Missing distilled measurement')
        return [number, { text: distilledBody(choice), contextTokens, hiddenTokens }]
      }),
    )
  if (!inputs.length) return operation(Promise.resolve(collect()), [])
  const inspection = meter.inspect({ inputs, comparisons: [] }, signal)
  return operation(
    inspection.then((result) => {
      for (const item of result.inputs) lengths.set(item.id, item.inputTokens)
      return collect()
    }),
    [inspection],
  )
}

/** Read the actual whole-batch plan against the same fixed I. This does not resample old candidates,
 * authorize their choices, adopt before, or infer net/p from an additive block sample. After shared
 * projection/source validation, choices cost O(D log D) to order and O(N + chosen text) to splice;
 * exactly I and the complete plan are inspected, rather than four full encodings per old candidate. */
export function inspectFixedContextPlan(
  input: FixedContextPlanInput,
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<FixedContextPlanReading> {
  let original: MeterInspectionInput
  let plan: MeterContext
  try {
    dense(input.choices)
    if (input.choices.length === 0)
      throw new Error('An empty downgrade set has no plan or rewrite position')
    original = prepareFixedContextInput(
      input,
      input.choices.map((choice) => choice.captured),
    )
    const context = original.context
    if (context === undefined) throw new Error('Fixed original input unexpectedly became a prefix')
    const changes = input.choices
      .map((choice, index) => {
        if (
          choice.targetRepresentation === choice.captured.block.representation ||
          !validRecordedChoice(
            choice.captured.block.representation,
            choice.targetRepresentation,
            choice.distilledText !== undefined,
          )
        )
          throw new Error('A plan choice must strictly downgrade its fixed source')
        const prepared = validatePreparedBlockText(
          choice.captured,
          choice.prepared,
          input.capture.basisActivityId,
        )
        if (prepared === null)
          throw new Error('A downgrade requires an already accepted complete summary')
        return {
          indices: original.blocks[index]!.messageIndices,
          messages:
            choice.targetRepresentation === 'hidden'
              ? []
              : [
                  summaryMessage(
                    choice.captured,
                    choice.targetRepresentation,
                    choice.targetRepresentation === 'distilled'
                      ? distilledBody(choice)
                      : prepared[choice.targetRepresentation],
                  ),
                ],
        }
      })
      .sort((a, b) => a.indices[0]! - b.indices[0]!)
    let cursor = 0
    const messages: RequestMessage[] = []
    for (const change of changes) {
      const start = change.indices[0]!
      const end = change.indices.at(-1)! + 1
      if (start < cursor) throw new Error('Plan ranges overlap')
      for (let index = cursor; index < start; index++) messages.push(context.messages[index]!)
      for (const message of change.messages) messages.push(message)
      cursor = end
    }
    for (let index = cursor; index < context.messages.length; index++)
      messages.push(context.messages[index]!)
    plan = { ...context, messages }
  } catch (cause) {
    return operation(Promise.reject(cause), [])
  }
  const inspection = meter.inspect(
    {
      inputs: [original, hypothesisInput('plan', plan)],
      comparisons: [{ id: 'rewrite', left: 'I', right: 'plan' }],
    },
    signal,
  )
  return operation(
    inspection.then((result: MeterInspectionResult) =>
      Object.freeze({
        inputTokens: result.inputs[0]!.inputTokens,
        planTokens: result.inputs[1]!.inputTokens,
        inputHash: result.inputs[0]!.inputHash,
        planHash: result.inputs[1]!.inputHash,
        rewritePosition: result.comparisons[0]!.firstDifferenceTokens,
        coverage: planCoverage(result.inputs[0]!.blocks, original),
      }),
    ),
    [inspection],
  )
}
