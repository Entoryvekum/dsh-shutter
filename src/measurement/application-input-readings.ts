import { adoptSessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  reconstructPrefixSurface,
  restorePrefixRequestControls,
} from '../call/call-input-reconstruction.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from './context-meter.js'
import type { MeterOperation } from './types.js'
import { nativeRequestControls } from '../call/request-controls.js'
import { readShutterReplacement } from '../source/replacement-carrier.js'
import {
  readShutterProjectionSource,
  projectShutterContext,
  readShutterSourceRanges,
} from '../source/shutter-context-projection.js'
import type { ShutterSourceRange } from '../source/shutter-context-projection.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { prepareHistorySource } from '../storage/accounting/context-source.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../storage/primitives.js'
import type {
  AdoptedBeforeSource,
  AfterReading,
  ApplicationTarget,
} from '../storage/maintenance/maintenance-types.js'
import type { HistorySource } from '../storage/accounting/context-types.js'
import type { RawRef } from '../storage/core/source-types.js'
import type { RawCut } from '../storage/primitives.js'

/** Only fields actually consumed from the existing SQL execution target. No sample/summary,
 * authorization or current-state projection is copied into another protocol or cache. */
type Target = Pick<ApplicationTarget, 'choice' | 'original' | 'receipt'>

/** Pure same-operation detachment before any user projection or native resolver can reenter.
 * Reuse the existing material vocabulary and immutable public events, not a new snapshot/fact.
 * Public pure projections retain their fixed function identities and original receiver contract. */
function fixedSource(source: CallInputMaterial): CallInputMaterial {
  canonicalJson(source.sessionHeader)
  return Object.freeze({
    rawPrefix: Object.freeze([...source.rawPrefix]),
    sessionHeader: structuredClone(source.sessionHeader),
    inheritedEventCount: source.inheritedEventCount,
    replayData: source.replayData,
    projectionDefinitions: Object.freeze([...source.projectionDefinitions]),
    capture: Object.freeze({
      firstManagedRawBoundary: rawCut(source.capture.firstManagedRawBoundary),
    }),
  })
}

/** Pure full-envelope proof. Original append ownership comes from the SQL selection; current
 * physical/model ownership comes independently from the public same-cut surface below. */
function referencedEvent(source: CallInputMaterial, ref: RawRef, cut: RawCut): SessionEvent {
  activityId(ref.activityId)
  rawSeq(ref.seq)
  const event = source.rawPrefix[ref.seq]
  if (
    ref.seq >= cut ||
    event === undefined ||
    Number(event.seq) !== Number(ref.seq) ||
    event.type !== ref.eventType ||
    canonicalJsonHash(event).hash !== ref.eventHash
  )
    throw new Error('Application source differs from its complete accepted raw reference')
  return event
}

function targetRange(source: CallInputMaterial, target: Target, cut: RawCut): ShutterSourceRange {
  rawCut(cut)
  blockNumber(target.choice.blockNumber)
  if (!['reduced', 'minimal', 'distilled', 'hidden'].includes(target.choice.targetRepresentation))
    throw new TypeError('Application target has no actual downgrade representation')
  for (const ref of target.original) referencedEvent(source, ref, cut)
  const old =
    target.receipt === null
      ? null
      : readShutterReplacement(referencedEvent(source, target.receipt, cut))
  if (
    target.receipt !== null &&
    (old === undefined ||
      old === null ||
      old.marker.number !== target.choice.blockNumber ||
      old.marker.hash !== target.choice.hash)
  )
    throw new Error('Application lost its actual accepted prior carrier')
  const surface = reconstructPrefixSurface(source, cut)
  const projection = projectShutterContext(surface, source.capture.firstManagedRawBoundary, (seq) =>
    readShutterProjectionSource(source.rawPrefix[seq]!),
  )
  const ranges = readShutterSourceRanges(
    surface,
    projection,
    [
      {
        blockNumber: target.choice.blockNumber,
        hash: target.choice.hash,
        representation: old?.marker.representation ?? 'raw',
        rawSourceSeqs: target.original.map((ref) => ref.seq),
        receiptSeq: target.receipt?.seq ?? null,
      },
    ],
    source.rawPrefix.slice(0, cut),
  )
  const result = ranges[0]!
  if (
    result.surfaceStartIndex === null ||
    result.surfaceEndIndexExclusive === null ||
    result.surfaceSourceSeqs.length === 0
  )
    throw new Error('Application target has no proved actual surface range')
  return result
}

/** Pure actual-send range. Complete raw refs/receipt are fixed before public model projection;
 * ordinary SDK replacements may yield new nonmonotonic surface seqs. No before is adopted,
 * authorization re-evaluated or IO issued here. Cost follows prefix/projection and selected refs. */
export function readApplicationTargetRange(
  source: CallInputMaterial,
  target: Target,
  rawEnd: RawCut,
): ShutterSourceRange {
  canonicalJson({ choice: target.choice, original: target.original, receipt: target.receipt })
  const selected = structuredClone({
    choice: target.choice,
    original: target.original,
    receipt: target.receipt,
  })
  return targetRange(fixedSource(source), selected, rawEnd)
}

/** Pure pre-event proof, also used when recovery accepts an already checkpointed event. The
 * public pre-event surface and sole range producer prove geometry. SQL separately proves the
 * permanent key/owner whitelist, accepted choice/payload and actual source parents/transaction;
 * it neither refolds a raw JSON package nor consumes a caller-supplied surfaceValid flag. */
export function validateApplicationReplacementRange(
  source: CallInputMaterial,
  target: Target,
  event: SessionEvent,
): void {
  canonicalJson(event)
  const actual = adoptSessionEvent(structuredClone(event))
  const replacement = readShutterReplacement(actual)
  if (replacement === undefined)
    throw new Error('Application requires its actual marked Shutter replacement')
  canonicalJson({ choice: target.choice, original: target.original, receipt: target.receipt })
  const selected = structuredClone({
    choice: target.choice,
    original: target.original,
    receipt: target.receipt,
  })
  if (
    replacement.marker.number !== selected.choice.blockNumber ||
    replacement.marker.hash !== selected.choice.hash ||
    replacement.marker.representation !== selected.choice.targetRepresentation
  )
    throw new Error('Actual carrier differs from its fixed application target')
  const range = targetRange(fixedSource(source), selected, rawCut(actual.seq))
  if (
    replacement.startSeq !== range.surfaceSourceSeqs[0] ||
    replacement.endSeq !== range.surfaceSourceSeqs.at(-1) ||
    replacement.sourceEventSeqs.length !== range.surfaceSourceSeqs.length ||
    replacement.sourceEventSeqs.some((seq, index) => seq !== range.surfaceSourceSeqs[index])
  )
    throw new Error('Actual replacement does not cite the exact fixed public target range')
}

function operation<T>(result: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(result, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** Measure only the last physical prefix; its final event has NO SQL raw/activity identity yet.
 * Existing before adoption remains the only control/identity source after partial receipts.
 * Its old raw cut reconstructs logged defaults plus the sole stored delta; the new prefix's
 * later headers are ignored for controls. History is already a real independently prepared
 * source and is never advanced by a replacement copy or a guessed last-event FK.
 *
 * Preparation is synchronous before the single native call. The actual owner must register the
 * returned actual before awaiting the waiter. Queued cancellation proves not-sent; sent cancel,
 * protocol failure and disposal retain the same real native exit responsibility. This reading
 * changes no SQL/Block/owner state and allocates no business fact or completion identity. */
export function measureApplicationAfter(
  input: {
    readonly source: CallInputMaterial
    readonly before: AdoptedBeforeSource
    readonly event: SessionEvent
    readonly history: HistorySource
  },
  meter: Pick<ContextMeter, 'countPrefix'>,
  signal?: AbortSignal,
): MeterOperation<AfterReading> {
  let issued: MeterOperation<number> | undefined
  try {
    signal?.throwIfAborted()
    const source = fixedSource(input.source)
    canonicalJson(input.before)
    canonicalJson(input.event)
    const before = structuredClone(input.before)
    const event = adoptSessionEvent(structuredClone(input.event))
    const history = prepareHistorySource(input.history)
    if ('reading' in history) Object.freeze(history.reading)
    Object.freeze(history)
    const m = before.measurement
    activityId(m.activityId)
    activityId(before.adoptionActivityId)
    activityBasis(m.basisActivityId)
    activityId(m.dependsOnActivityId)
    rawCut(before.rawEnd)
    if (
      m.kind !== 'context' ||
      before.adoptionActivityId <= m.activityId ||
      m.dependsOnActivityId > m.basisActivityId ||
      before.rawEnd === 0 ||
      before.rawEnd > event.seq
    )
      throw new Error('After reading requires its actual earlier adopted ordinary before')
    if (readShutterReplacement(event) === undefined)
      throw new Error('After reading requires the actual last Shutter replacement')
    const end = rawCut(event.seq + 1)
    if (
      source.rawPrefix.length !== end ||
      canonicalJsonHash(source.rawPrefix[event.seq]).hash !== canonicalJsonHash(event).hash
    )
      throw new Error('After reading lost its exact physical final prefix/event')
    const controls = restorePrefixRequestControls(source, before.rawEnd, before.controlOverrides)
    const surface = reconstructPrefixSurface(source, end)
    const after = projectShutterContext(surface, source.capture.firstManagedRawBoundary, (seq) =>
      readShutterProjectionSource(source.rawPrefix[seq]!),
    )
    issued = meter.countPrefix(
      { messages: after.nodes.map((node) => node.message), ...nativeRequestControls(controls) },
      signal,
    )
    const result = issued.then((inputTokens) => {
      signal?.throwIfAborted()
      return Object.freeze({
        beforeMeasurementActivityId: m.activityId,
        rawEnd: end,
        inputTokens,
        history,
      })
    })
    return operation(result, issued.actual)
  } catch (cause) {
    // Pre-IO failure proves non-issuance. If an issued boundary itself fails synchronously,
    // retain that operation rather than letting the wrapper's failure erase its real exit.
    if (issued !== undefined) void issued.then(undefined, () => undefined)
    return operation(
      Promise.reject(cause),
      issued === undefined ? Promise.resolve() : issued.actual,
    )
  }
}
