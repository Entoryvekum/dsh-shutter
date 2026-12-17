import { isSafeInteger } from '../validation.js'
import type { ContextMeter } from './context-meter.js'
import type {
  MeterContext,
  MeterInspectionInput,
  MeterInspectionResult,
  MeterOperation,
} from './types.js'
import type { RebuiltCallInput } from '../call/call-input-reconstruction.js'
import type { ForegroundLiveReference } from '../source/foreground-source-owner.js'
import { fixRequestMessages } from '../call/request-message.js'
import { captureRequestControls, nativeRequestControls } from '../call/request-controls.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { activityId, routeId } from '../storage/primitives.js'
import type { ActivityId } from '../storage/primitives.js'
import type {
  CallCacheInput,
  CallInputSource,
  CallReferenceCapture,
} from '../storage/accounting/call-types.js'
import type { NormalHotEvidence } from '../storage/accounting/economic-model.js'

/** A pure read from an exact live execution owner, not a caller-supplied set of supposedly sent
 * IDs. Maintenance owners can lend this same structural read-only view; no foreground execution
 * behavior or purpose inference is reused. The coordinator lends only owners of THIS Binding;
 * scoped numeric start/route/price IDs are not cross-session identities. */
export interface ActualReferenceOwner {
  readonly readReference: () => ForegroundLiveReference | undefined
}

/** Pure transient reads from the real executions. Capture their qualification before IO;
 * these views neither own the executions nor introduce another input/completion fact. */
export function readActualReferenceOwners(
  owners: readonly ActualReferenceOwner[],
): readonly ForegroundLiveReference[] {
  return owners.flatMap((owner) => {
    const view = owner.readReference()
    return view === undefined ? [] : [view]
  })
}

/** Only the enclosing query position can change without invalidating a pure comparison.
 * Start/price/reset/selected inputs, terminal qualification and live participation must
 * still match when the real begin transaction adopts its result. No IO or state change. */
export function sameActualCallReferences(
  left: CallReferenceCapture,
  right: CallReferenceCapture,
  leftOwners: readonly ForegroundLiveReference[],
  rightOwners: readonly ForegroundLiveReference[],
): boolean {
  const { basisActivityId: _leftBasis, ...leftSources } = left
  const { basisActivityId: _rightBasis, ...rightSources } = right
  const qualifications = (owners: readonly ForegroundLiveReference[]) =>
    owners.map((view) => ({
      startActivityId: view.startActivityId,
      routeId: view.routeId,
      originalPriceActivityId: view.originalPriceActivityId,
      inputTokens: view.inputTokens,
      participation: view.participation,
    }))
  return (
    // Generation/control payload order can affect encoding even with equal JSON values.
    JSON.stringify(leftSources) === JSON.stringify(rightSources) &&
    canonicalJson(qualifications(leftOwners)) === canonicalJson(qualifications(rightOwners))
  )
}

/** Current actual input and its two independent narrow comparisons. This is a calculation
 * return value, not a measurement/call/completion identity. Only a FOREGROUND begin saves
 * normalHot; maintenance callers consume cacheInput without writing those foreground columns. */
export interface ActualCallInputReading {
  readonly inputTokens: number
  readonly inputHash: string
  readonly cacheInput: CallCacheInput
  readonly normalHot: NormalHotEvidence
}

function input(value: RebuiltCallInput): MeterContext {
  return Object.freeze({
    messages: fixRequestMessages(value.messages),
    ...nativeRequestControls(value.controls),
  })
}
function ownerInput(view: ForegroundLiveReference, original: RebuiltCallInput): MeterContext {
  const { messages, signal: _signal, sessionId: _sessionId, ...controls } = view.input
  const actual = captureRequestControls(controls)
  if (actual.reasoningEffort !== original.controls.reasoningEffort)
    throw new Error('Live actual input contradicts its promised reconstruction')
  const { meterEffort } = original.controls
  return input({
    messages,
    controls: meterEffort === undefined ? actual : { ...actual, meterEffort },
  })
}
function equalInput(left: MeterContext, right: MeterContext): boolean {
  const { messages: a, ...aControls } = left
  const { messages: b, ...bControls } = right
  // Current message values have their proved semantic equality; tools/history keep their
  // independent order-sensitive serialization. Neither serialized string becomes rendered data.
  return (
    canonicalJson(a) === canonicalJson(b) && JSON.stringify(aControls) === JSON.stringify(bControls)
  )
}
function count(value: number): void {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid live actual input length')
}
function operation<T>(waiter: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(waiter, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

interface FixedComparisons {
  readonly current: MeterContext
  readonly fixed: CallReferenceCapture
  readonly contexts: ReadonlyMap<ActivityId, MeterContext>
  readonly sources: ReadonlyMap<ActivityId, CallInputSource>
  readonly ids: ReadonlySet<ActivityId>
}

type OwnerReading = Pick<ForegroundLiveReference, 'participation' | 'inputTokens'>
type OwnerReadings = ReadonlyMap<ActivityId, OwnerReading>

/** Pure synchronous fixation; these are only the original operation's input/index locals. */
function fixComparisons(
  actual: RebuiltCallInput,
  references: CallReferenceCapture,
  rebuilt: ReadonlyMap<ActivityId, RebuiltCallInput>,
): FixedComparisons {
  const current = input(actual)
  canonicalJson(references)
  const fixed = structuredClone(references)
  if (
    !['none', 'call', 'unassociated'].includes(fixed.cache.kind) ||
    !['no-prior', 'call', 'unknown'].includes(fixed.hot.kind)
  ) {
    throw new TypeError('Unknown actual reference source')
  }
  const contexts = new Map<ActivityId, MeterContext>()
  const sources = new Map<ActivityId, CallInputSource>()
  for (const source of fixed.inputs) {
    activityId(source.startActivityId)
    if (sources.has(source.startActivityId))
      throw new Error('Selected actual source identity is repeated')
    sources.set(source.startActivityId, source)
  }
  const ids = new Set<ActivityId>()
  if (fixed.cache.kind === 'call') ids.add(fixed.cache.callStartActivityId)
  if (fixed.hot.kind === 'call') ids.add(fixed.hot.callStartActivityId)
  for (const id of ids) {
    const source = sources.get(id)
    const value = rebuilt.get(id)
    if (source === undefined || value === undefined) {
      throw new Error('Actual comparison lost its promised selected input source')
    }
    contexts.set(id, input(value))
  }
  return { current, fixed, contexts, sources, ids }
}

/** Lend pure views only after fixing every callable identity/receiver and all compared inputs. */
function readOwners(
  liveOwners: readonly ActualReferenceOwner[],
  comparisons: FixedComparisons,
  rebuilt: ReadonlyMap<ActivityId, RebuiltCallInput>,
): OwnerReadings {
  const { ids, sources, contexts } = comparisons
  const owners = new Map<ActivityId, OwnerReading>()
  const readers = liveOwners.map((owner) => ({ owner, read: owner.readReference }))
  for (const { owner, read } of readers) {
    const view = Reflect.apply(read, owner, []) as ForegroundLiveReference | undefined
    if (view === undefined) continue
    activityId(view.startActivityId)
    routeId(view.routeId)
    activityId(view.originalPriceActivityId)
    count(view.inputTokens)
    if (!['unpulled', 'observed-pull', 'exited-unpulled'].includes(view.participation)) {
      throw new TypeError('Unknown live participation proof')
    }
    // Source selection/exclusions already belong to the ordered reader.
    if (!ids.has(view.startActivityId)) continue
    const source = sources.get(view.startActivityId)!
    if (
      view.routeId !== source.routeId ||
      view.originalPriceActivityId !== source.originalPriceActivityId
    ) {
      throw new Error('Live reference does not match its complete real start/route/original price')
    }
    if (owners.has(view.startActivityId)) {
      throw new Error('Selected actual reference has more than one live owner view')
    }
    if (
      !equalInput(
        contexts.get(view.startActivityId)!,
        ownerInput(view, rebuilt.get(view.startActivityId)!),
      )
    ) {
      throw new Error('Live actual input contradicts its promised reconstruction')
    }
    owners.set(
      view.startActivityId,
      Object.freeze({
        participation: view.participation,
        inputTokens: view.inputTokens,
      }),
    )
  }
  return owners
}

/** Pure qualification checks remain cache-first, then the independent committed hot source. */
function validateReferences(comparisons: FixedComparisons, owners: OwnerReadings): void {
  const { fixed, sources } = comparisons
  if (fixed.cache.kind === 'call') {
    const source = sources.get(fixed.cache.callStartActivityId)!
    const live = owners.get(source.startActivityId)
    if (
      source.end?.pullObserved === false ||
      (live !== undefined && live.participation !== 'observed-pull')
    ) {
      throw new Error('Known no-pull references must be excluded before actual comparison')
    }
    if (
      !['observed', 'uncertain'].includes(fixed.cache.qualification) ||
      (fixed.cache.qualification === 'observed') !== (source.end?.pullObserved === true)
    ) {
      throw new Error('Selected reference qualification contradicts its real end')
    }
  }
  if (fixed.hot.kind === 'call') {
    const source = sources.get(fixed.hot.callStartActivityId)!
    if (
      source.purpose !== 'foreground' ||
      source.end?.kind !== 'committed' ||
      source.end.activityId !== fixed.hot.settlement.activityId ||
      fixed.adoptedPrice === null ||
      source.originalPriceActivityId !== fixed.adoptedPrice.activityId ||
      source.routeId !== fixed.routeId
    ) {
      throw new Error('Normal-hot reference lost its actual foreground settlement/original price')
    }
    if (fixed.hot.inputTokens !== null) count(fixed.hot.inputTokens)
  }
}

/** Pure invocation-local batch geometry: cache then hot insertion order shares only encoding. */
function inspectionInputs(current: MeterContext, contexts: ReadonlyMap<ActivityId, MeterContext>) {
  const inputs: MeterInspectionInput[] = [{ id: 'I', context: current, blocks: [] }]
  const comparisons: { id: string; left: string; right: string }[] = []
  const positions = new Map<ActivityId, number>()
  for (const [id, context] of contexts) {
    positions.set(id, inputs.length)
    inputs.push({ id: `reference:${id}`, context, blocks: [] })
    comparisons.push({ id: `compare:${id}`, left: `reference:${id}`, right: 'I' })
  }
  return { inputs, comparisons, positions }
}

function compared(
  id: ActivityId,
  positions: ReadonlyMap<ActivityId, number>,
  result: MeterInspectionResult,
) {
  const index = positions.get(id)!
  return { input: result.inputs[index]!, prefix: result.comparisons[index - 1]! }
}

/** No-reference and opaque unassociated inputs retain their separate source discriminants. */
function cacheReading(
  cache: CallReferenceCapture['cache'],
  positions: ReadonlyMap<ActivityId, number>,
  owners: OwnerReadings,
  result: MeterInspectionResult,
): CallCacheInput {
  if (cache.kind === 'none') {
    return {
      referenceStatus: 'none',
      referenceInputHash: null,
      sharedPrefixTokens: 0,
      estimationRule: 'ideal-prefix-v1',
    }
  }
  if (cache.kind === 'unassociated') {
    return {
      referenceStatus: 'intent-assumed',
      referenceInputHash: null,
      sharedPrefixTokens: null,
      estimationRule: 'ideal-prefix-v1',
    }
  }
  const id = cache.callStartActivityId
  const value = compared(id, positions, result)
  return {
    referenceStatus:
      cache.qualification === 'observed' || owners.get(id)?.participation === 'observed-pull'
        ? 'observed'
        : 'intent-assumed',
    referenceInputHash: value.input.inputHash,
    sharedPrefixTokens: value.prefix.sharedPrefixTokens,
    estimationRule: 'ideal-prefix-v1',
  }
}

/** The complete committed input comparison alone decides known versus unsupported hot prefix. */
function hotReading(
  hot: CallReferenceCapture['hot'],
  positions: ReadonlyMap<ActivityId, number>,
  result: MeterInspectionResult,
): NormalHotEvidence {
  if (hot.kind === 'no-prior') {
    return {
      status: 'no-prior',
      referenceInputHash: null,
      referenceInputTokens: null,
      normalMissTokens: null,
    }
  }
  if (hot.kind === 'unknown') {
    return {
      status: 'unknown',
      referenceInputHash: null,
      referenceInputTokens: null,
      normalMissTokens: null,
    }
  }
  const value = compared(hot.callStartActivityId, positions, result)
  if (hot.inputTokens !== null && value.input.inputTokens !== hot.inputTokens) {
    throw new Error('Committed normal-hot input length contradicts its exact reconstruction')
  }
  return {
    status: value.prefix.leftIsPrefix ? 'known' : 'unsupported-prefix',
    referenceInputHash: value.input.inputHash,
    referenceInputTokens: value.input.inputTokens,
    normalMissTokens: value.prefix.leftIsPrefix
      ? result.inputs[0]!.inputTokens - value.input.inputTokens
      : null,
  }
}

/** Pure result interpretation still lends the already-issued Native actual on every mapping error. */
function decodeReading(
  fixed: CallReferenceCapture,
  owners: OwnerReadings,
  positions: ReadonlyMap<ActivityId, number>,
  result: MeterInspectionResult,
): ActualCallInputReading {
  for (const [id, owner] of owners) {
    if (result.inputs[positions.get(id)!]!.inputTokens !== owner.inputTokens) {
      throw new Error('Live original input length contradicts its exact native reconstruction')
    }
  }
  const cacheInput = cacheReading(fixed.cache, positions, owners, result)
  const normalHot = hotReading(fixed.hot, positions, result)
  return Object.freeze({
    inputTokens: result.inputs[0]!.inputTokens,
    inputHash: result.inputs[0]!.inputHash,
    cacheInput: Object.freeze(cacheInput),
    normalHot: Object.freeze(normalHot),
  })
}

/** Fix I/M/A and owner evidence before native conversion or the first await, then use ONE actual
 * inspector operation. Work/memory include selected source-graph metadata, the lent owner views
 * and these at most three complete inputs/bytes, not all historical calls. Same cache/hot source
 * shares encoding/comparison, never call identity.
 *
 * The caller already holds its real first-pull ordering boundary and has registered its execution
 * with Binding/SourcePin. It must also register/await this operation.actual: waiter cancellation is
 * not native exit. This helper performs no SQL, price adoption, source selection, network pull,
 * publication or owner release. Mapping/invariant failures still lend the exact native actual.
 * No-reference and unavailable-reference cases use the explicit source discriminants; missing
 * promised reconstruction or contradictory observed evidence is an error, never a guessed zero. */
export function measureActualCallInput(
  actual: RebuiltCallInput,
  references: CallReferenceCapture,
  rebuilt: ReadonlyMap<ActivityId, RebuiltCallInput>,
  liveOwners: readonly ActualReferenceOwner[],
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<ActualCallInputReading> {
  let fixed: CallReferenceCapture
  let current: MeterContext
  let contexts: ReadonlyMap<ActivityId, MeterContext>
  let owners: OwnerReadings
  try {
    const prepared = fixComparisons(actual, references, rebuilt)
    fixed = prepared.fixed
    current = prepared.current
    contexts = prepared.contexts
    owners = readOwners(liveOwners, prepared, rebuilt)
    validateReferences(prepared, owners)
  } catch (cause: unknown) {
    return operation(Promise.reject(cause), Promise.resolve())
  }
  const { inputs, comparisons, positions } = inspectionInputs(current, contexts)
  const native = meter.inspect({ inputs, comparisons }, signal)
  const waiter = native.then((result) => decodeReading(fixed, owners, positions, result))
  return operation(waiter, native.actual)
}
