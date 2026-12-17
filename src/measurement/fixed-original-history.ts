import {
  adoptSessionEvent,
  deriveEventMessage,
  isAppendSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { originalContent } from '../source/block-tag.js'
import { ConversionBoundary } from './conversion-boundary.js'
import type { ContextMeter } from './context-meter.js'
import type { MeterItem, MeterOperation } from './types.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../storage/primitives.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import type { HistoryReading } from '../storage/core/source-types.js'

export interface FixedOriginalHistoryInput {
  readonly capture: Pick<
    ContextCapture,
    'basisActivityId' | 'rawEnd' | 'dependsOnActivityId' | 'historyAnchor' | 'historyWindow'
  >
  /** The one fixed public original read, sliced to the exact historyWindow members. No live
   * Session projection, replacement surface or repeated eventAt/persistence read fills a gap. */
  readonly events: readonly SessionEvent[]
}

/** Transient native responsibility only. Rejected waits never abandon another issued window,
 * and distinct late native failures remain observable after every actual operation exits. */
function readingOperation<T>(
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
        : new AggregateError(errors, 'Original-history native windows failed')
  })
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(result, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** Pure reading validation. The first origin 0 is legal before any stable boundary has been
 * discovered; a later nonzero K1 must be a real converted message, never an empty control event. */
function historyReading(value: HistoryReading): HistoryReading {
  if (
    !Number.isSafeInteger(value.tokens) ||
    value.tokens < 0 ||
    !Number.isSafeInteger(value.anchorOffset)
  )
    throw new TypeError('Invalid complete original-history reading')
  rawSeq(value.anchorStartSeq)
  rawCut(value.conversionBoundarySeq)
  if (value.anchorStartSeq > value.conversionBoundarySeq)
    throw new Error('Original-history anchor exceeds its stable boundary')
  return Object.freeze({
    tokens: value.tokens,
    anchorStartSeq: value.anchorStartSeq,
    conversionBoundarySeq: value.conversionBoundarySeq,
    anchorOffset: value.anchorOffset,
  })
}

/** Pure complete-source verification/detachment, finished before any external attachment resolver
 * can reenter. Original event hashes stay SHA256; they are not the native encoding fingerprint. */
function fixedSource(input: FixedOriginalHistoryInput): {
  readonly events: readonly SessionEvent[]
  readonly previous: HistoryReading | null
  readonly rawEnd: ContextCapture['rawEnd']
  readonly sameSource: boolean
} {
  const source = input.capture
  const capture = JSON.parse(
    canonicalJson({
      basisActivityId: source.basisActivityId,
      rawEnd: source.rawEnd,
      dependsOnActivityId: source.dependsOnActivityId,
      historyAnchor: source.historyAnchor,
      historyWindow: source.historyWindow,
    }),
  ) as FixedOriginalHistoryInput['capture']
  activityBasis(capture.basisActivityId)
  rawCut(capture.rawEnd)
  if (capture.dependsOnActivityId === null)
    throw new Error('Original-history reading requires a real processed raw source')
  activityId(capture.dependsOnActivityId)
  if (capture.dependsOnActivityId > capture.basisActivityId)
    throw new Error('Original-history source exceeds its fixed basis')
  const anchor = capture.historyAnchor
  const previous = anchor === null ? null : historyReading(anchor.reading)
  if (anchor !== null) {
    activityId(anchor.activityId)
    activityId(anchor.dependsOnActivityId)
    rawCut(anchor.sourceRawEnd)
    if (
      anchor.dependsOnActivityId >= anchor.activityId ||
      anchor.activityId > capture.basisActivityId ||
      anchor.sourceRawEnd > capture.rawEnd ||
      anchor.reading.conversionBoundarySeq > anchor.sourceRawEnd
    )
      throw new Error('Original-history anchor has an invalid real source')
  }
  const start = previous?.anchorStartSeq ?? 0
  if (
    !Array.isArray(input.events) ||
    Object.keys(input.events).length !== input.events.length ||
    Object.keys(input.events).some((key, index) => key !== String(index))
  )
    throw new TypeError('Original-history events must be dense')
  if (
    !Array.isArray(capture.historyWindow) ||
    capture.historyWindow.length !== capture.rawEnd - start ||
    input.events.length !== capture.historyWindow.length
  )
    throw new Error('Original-history verification window is incomplete')
  let lastActivity = 0
  const events = capture.historyWindow.map((ref, index) => {
    activityId(ref.activityId)
    rawSeq(ref.seq)
    if (
      ref.seq !== start + index ||
      ref.activityId <= lastActivity ||
      ref.activityId > capture.basisActivityId
    )
      throw new Error('Original-history raw references are reordered or exceed the fixed source')
    lastActivity = ref.activityId
    const content = canonicalJsonHash(input.events[index])
    const event = JSON.parse(content.json) as SessionEvent
    if (event.seq !== ref.seq || event.type !== ref.eventType || content.hash !== ref.eventHash)
      throw new Error('Original-history event differs from its complete accepted raw identity')
    return adoptSessionEvent(event)
  })
  if (
    events.length === 0 ||
    capture.historyWindow.at(-1)!.activityId !== capture.dependsOnActivityId
  )
    throw new Error('Original-history window has no matching final raw source')
  if (anchor !== null) {
    const source = capture.historyWindow[anchor.sourceRawEnd - start - 1]
    if (source?.activityId !== anchor.dependsOnActivityId)
      throw new Error('Original-history anchor does not cite its actual raw window endpoint')
  }
  return {
    events,
    previous,
    rawEnd: capture.rawEnd,
    sameSource: anchor !== null && anchor.sourceRawEnd === capture.rawEnd,
  }
}

/** Pure source classification/conversion, shared by suffix discovery and cached K1 validation.
 * Even a fully hash-matched raw/control event is not evidence of a rendered message start. */
function originalItems(event: SessionEvent, meter: ContextMeter): MeterItem[] {
  if (!isAppendSurfaceEvent(event)) return []
  const message = deriveEventMessage(event)
  if (message === null) return []
  if (message.source.kind === 'shutter-block-representation')
    throw new Error('Replacement carrier cannot be an original append source')
  const original = originalContent(message)
  return original === undefined ? [] : meter.contentInput([original])
}

/** Measure the original uncompressed clock from one already fixed source window. No anchor,
 * Block, SQLite fact or measurement identity is mutated/allocated. The ordered writer installs
 * only a complete returned reading and chooses late readings by raw source, never MAX(tokens).
 * K2 proves later conversion no longer crosses the cut. K1 retains its preceding whole message
 * and any required open call group; offset is unchanged by later safe suffixes. At a proved new
 * boundary the two complete counts yield the same offset as pos(K2)-len([K1,K2)); neither a
 * truncated prefix nor an unproved incremental request template is used as a cache coordinate.
 * Work/memory grow with the retained raw window and at most two full converted suffix encodings.
 * Open tools can keep that window long. Equal fixed source reuses its accepted reading only;
 * equal numeric results never reuse a new business fact's identity. */
export function measureFixedOriginalHistory(
  input: FixedOriginalHistoryInput,
  meter: ContextMeter,
  signal?: AbortSignal,
): MeterOperation<HistoryReading> {
  let previous: HistoryReading | null
  let rawEnd: ContextCapture['rawEnd']
  let items: MeterItem[]
  let nextStart: number
  let nextBoundary: number
  let nextIndex: number
  try {
    signal?.throwIfAborted()
    meter.assertUsable()
    const source = fixedSource(input)
    previous = source.previous
    rawEnd = source.rawEnd
    const start = previous?.anchorStartSeq ?? 0
    if (source.sameSource) {
      // Reuse avoids tokenization, not the source invariant: inspect only the retained K1, never
      // convert/count the whole accepted window. Initial origin 0 needs no invented message.
      if (start !== 0 && originalItems(source.events[0]!, meter).length === 0)
        throw new Error('Original-history K1 is not a real converted message start')
      signal?.throwIfAborted()
      meter.assertUsable()
      return readingOperation(Promise.resolve(previous!), [])
    }
    const tracker = new ConversionBoundary()
    nextStart = start
    nextBoundary = previous?.conversionBoundarySeq ?? 0
    nextIndex = 0
    items = []
    const positions = new Map<number, number>()
    for (const event of source.events) {
      signal?.throwIfAborted()
      const converted = originalItems(event, meter)
      // A schema-only developer change has no converted clock item and cannot replace the last
      // true message cursor. Seed/control/replacement events likewise never reach the tracker.
      if (converted.length === 0) continue
      positions.set(event.seq, items.length)
      tracker.accept(event.seq, converted)
      for (const item of converted) items.push(item)
    }
    if (start !== 0 && !positions.has(start))
      throw new Error('Original-history K1 is not a real converted message start')
    const candidate = tracker.candidate
    if (candidate !== undefined && candidate.k2 > nextBoundary) {
      if (candidate.k1 < start || candidate.k2 >= rawEnd || !positions.has(candidate.k1))
        throw new Error('Original-history conversion did not prove its proposed safe window')
      nextStart = candidate.k1
      nextBoundary = candidate.k2
      nextIndex = positions.get(candidate.k1)!
    }
  } catch (cause) {
    return readingOperation(Promise.reject(cause), [])
  }
  // Both windows are already converted before the first native operation. The second is needed
  // only when K1 advances past actual items; a control-only prefix can share the identical count.
  const current = meter.countConvertedRange(items, signal)
  const rebased =
    nextStart > (previous?.anchorStartSeq ?? 0) && nextIndex !== 0
      ? meter.countConvertedRange(items.slice(nextIndex), signal)
      : current
  const result = Promise.all([current, rebased]).then(([length, nextLength]) => {
    signal?.throwIfAborted()
    const tokens = (previous?.anchorOffset ?? 0) + length
    const offset =
      nextStart > (previous?.anchorStartSeq ?? 0)
        ? tokens - nextLength
        : (previous?.anchorOffset ?? 0)
    return historyReading({
      tokens,
      anchorStartSeq: rawSeq(nextStart),
      conversionBoundarySeq: rawCut(nextBoundary),
      anchorOffset: offset,
    })
  })
  return readingOperation(result, current === rebased ? [current] : [current, rebased])
}
