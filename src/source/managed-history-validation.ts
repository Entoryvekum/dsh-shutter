import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { ContextMeter } from '../measurement/context-meter.js'
import { readBlockTag } from './block-tag.js'
import { exceedsSealThreshold, canSealMessages } from './seal-boundary.js'
import { nextOriginalBlock } from '../storage/maintenance/original-block-position.js'
import type { OriginalBlockPosition } from '../storage/maintenance/original-block-position.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import type { CurrentBlock } from '../storage/maintenance/block-types.js'

type HistorySource = Pick<
  ContextCapture,
  'basisActivityId' | 'rawEnd' | 'firstManagedRawBoundary' | 'historyAnchor' | 'statistics'
>
type CompletedBlock = Pick<
  CurrentBlock,
  'blockNumber' | 'hash' | 'startTagSeq' | 'endTagSeq' | 'sealActivityId'
>
interface Original {
  readonly event: SessionEvent
  readonly message: Message
}
interface RequestStep {
  readonly turn: number
  readonly step: number
  lower: number
}
interface PrefixCount {
  readonly number: number
  readonly lastSeq: number
  readonly tokens: number
}
interface HistoryWalk {
  position: OriginalBlockPosition | undefined
  originals: Original[]
  readonly calls: Map<string, Original>
  step: RequestStep | undefined
  lastCount: PrefixCount | undefined
}

/** Pure source/seal validation. R itself never proves that a request boundary was checked. */
function historyBoundary(
  events: readonly SessionEvent[],
  source: HistorySource,
  completed: CompletedBlock | null,
) {
  if (source.rawEnd > events.length || source.firstManagedRawBoundary > source.rawEnd) {
    throw new Error('Request history lost its fixed captured prefix')
  }
  if ((completed === null) !== (source.statistics.sealedBlocks === 0)) {
    throw new Error('Request history lost its actual last complete seal')
  }
  let position: OriginalBlockPosition | undefined
  let from: number = source.firstManagedRawBoundary
  if (completed !== null) {
    const { blockNumber, hash, startTagSeq, endTagSeq, sealActivityId } = completed
    if (
      blockNumber !== source.statistics.sealedBlocks ||
      hash === null ||
      startTagSeq === null ||
      endTagSeq === null ||
      sealActivityId === null ||
      sealActivityId > source.basisActivityId ||
      endTagSeq >= source.rawEnd
    ) {
      throw new Error('Request history has an invalid promised seal source')
    }
    const event = events[endTagSeq]
    const message = event === undefined ? null : deriveEventMessage(event)
    const tag = message === null ? undefined : readBlockTag(message)
    if (tag?.kind !== 'shutter-block-end' || tag.number !== blockNumber || tag.hash !== hash) {
      throw new Error('Request history seal differs from its original end')
    }
    position = { number: blockNumber, hash, startTagSeq, endTagSeq }
    from = endTagSeq + 1
  }
  // Only normal already adopted history sources may bound this check. This operation
  // runs before accepting a tail or adopting another history.
  const provedEnd = source.historyAnchor?.sourceRawEnd ?? source.firstManagedRawBoundary
  if (provedEnd > source.rawEnd)
    throw new Error('Request history anchor exceeds its actual capture')
  return { position, from, provedEnd }
}

/** Earlier calls provide only sealability geometry; their bodies are not counted again. */
function sealablePrefix(
  selected: readonly Original[],
  calls: ReadonlyMap<string, Original>,
): boolean {
  const closure = new Map(selected.map((item) => [item.event.seq, item]))
  for (const item of selected) {
    if (item.message.role !== 'tool') continue
    const call = calls.get(item.message.toolCallId)
    if (call === undefined || call.event.seq >= item.event.seq) {
      throw new Error('Request history result has no earlier original call')
    }
    if (!closure.has(call.event.seq)) closure.set(call.event.seq, call)
  }
  return canSealMessages(
    [...closure.values()].sort((a, b) => a.event.seq - b.event.seq).map((item) => item.message),
  )
}

/** Reads Native only, with both result and actual joined before changing the local count.
 * The count memo belongs to this one traversal, never a measurement or accepted fact. */
async function proveMissingEnd(
  walk: HistoryWalk,
  provedEnd: number,
  correction: number | undefined,
  meter: ContextMeter,
  signal: AbortSignal,
): Promise<void> {
  const { step, position: open, originals } = walk
  // Exclusive cut equality is already adopted, not a new request proof.
  if (step === undefined || step.lower <= provedEnd) return
  const lower = step.lower
  // End-only tails are completed separately; originals before the successor are invalid.
  if (open === undefined || open.endTagSeq !== null) return
  const firstNew = originals.findIndex((item) => item.event.seq >= lower)
  const firstSize = firstNew < 0 ? originals.length : firstNew
  // Every possible precheck cut is one of these real append prefixes. Late inbox/system
  // input is never silently chosen as the one historical request input; no monotonicity.
  for (let size = firstSize; size <= originals.length; size++) {
    signal.throwIfAborted()
    if (size === 0) return
    const selected = originals.slice(0, size)
    const last = selected.at(-1)!
    if (!sealablePrefix(selected, walk.calls)) return
    let tokens: number
    if (walk.lastCount?.number === open.number && walk.lastCount.lastSeq === last.event.seq) {
      tokens = walk.lastCount.tokens
    } else {
      const operation = meter.countRange(
        selected.map((item) => item.message),
        signal,
      )
      const [result, actual] = await Promise.allSettled([operation, operation.actual])
      if (result.status === 'rejected') {
        if (actual.status === 'rejected' && actual.reason !== result.reason) {
          throw new AggregateError(
            [result.reason, actual.reason],
            'Request history Native result and actual failed',
            { cause: result.reason },
          )
        }
        throw result.reason
      }
      if (actual.status === 'rejected') throw actual.reason
      signal.throwIfAborted()
      tokens = result.value
      walk.lastCount = { number: open.number, lastSeq: last.event.seq, tokens }
    }
    if (!exceedsSealThreshold(tokens, correction)) return
  }
  throw new Error('Managed Session crossed a request without its required block end tag')
}

/** Only the existing metadata cursor changes; it grants no execution or IO ownership. */
function observeRequestStep(walk: HistoryWalk, event: SessionEvent): boolean {
  if (event.type === 'step/start') walk.step = { ...event.data, lower: event.seq + 1 }
  else if (
    (event.type === 'step/end' &&
      walk.step?.turn === event.data.turn &&
      walk.step.step === event.data.step) ||
    (event.type === 'turn/end' && walk.step?.turn === event.data.turn)
  )
    walk.step = undefined
  const settlement = event.type === 'assistant/message' || event.type === 'assistant/attempt'
  return (
    settlement &&
    walk.step !== undefined &&
    walk.step.turn === event.data.turn &&
    walk.step.step === event.data.step
  )
}

/** Pure traversal of original messages. Calls before `from` still supply the tool closure. */
function observeOriginal(walk: HistoryWalk, event: SessionEvent, from: number): void {
  if (!isAppendSurfaceEvent(event)) return
  const message = deriveEventMessage(event)
  if (message?.role === 'assistant') {
    for (const block of message.content) {
      if (block.type === 'tool-call') walk.calls.set(block.id, { event, message })
    }
  }
  if (event.seq < from) return
  const tag = message === null ? undefined : readBlockTag(message)
  const transition = nextOriginalBlock(walk.position, tag, event.seq)
  if (transition !== undefined) {
    if (walk.position?.number !== transition.position.number) walk.originals = []
    walk.position = transition.position
  }
  if (tag === undefined && walk.position !== undefined && message !== null)
    walk.originals.push({ event, message })
}

/** Reject only a missing boundary proved by every possible original prefix at a real SDK
 * request. Inputs are the existing fixed B material/capture, never a later surface. This
 * reads/owns Native operations only: no measurement, validation marker or source fact is written.
 * Caller registers the whole returned actual in its original Binding before entering here. */
export async function assertManagedRequestBoundaries(
  events: readonly SessionEvent[],
  source: HistorySource & Partial<Pick<ContextCapture, 'quality'>>,
  completed: CompletedBlock | null,
  meter: ContextMeter,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const { position, from, provedEnd } = historyBoundary(events, source, completed)
  // These are the original operation-local traversal variables, not a history snapshot.
  const walk: HistoryWalk = {
    position,
    originals: [],
    calls: new Map(),
    step: undefined,
    lastCount: undefined,
  }
  for (const event of events) {
    signal.throwIfAborted()
    const matching = observeRequestStep(walk, event)
    // Both settlements follow live.start/prepareRequest in the installed SDK; buildRequest
    // emits its header afterwards. Step/end alone proves neither.
    if (
      event.seq >= from &&
      ((event.type === 'request/header' && walk.step !== undefined) || matching)
    ) {
      await proveMissingEnd(
        walk,
        provedEnd,
        source.quality?.current?.tokenCorrection,
        meter,
        signal,
      )
    }
    // Header and settlement can name the same request; only settlement advances this bound.
    if (matching) walk.step!.lower = event.seq + 1
    observeOriginal(walk, event, from)
  }
}
