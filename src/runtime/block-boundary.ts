import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import {
  canonicalBlockHeader,
  canonicalRawMessage,
  createBlockEnd,
  createBlockStart,
  readBlockTag,
} from '../source/block-tag.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../measurement/fixed-original-history.js'
import { exceedsSealThreshold, canSealMessages } from '../source/seal-boundary.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { blockNumber, rawCut, rawSeq } from '../storage/primitives.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import { nativeResult } from './native-result.js'
import type { RuntimeSourceWindow } from './source-window.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'

interface SealWork {
  readonly number: number
  readonly hash: string
  readonly checkpoint: PromiseWithResolvers<void>
  event?: SessionEvent
  accepted?: Promise<SuccessorStart>
}
interface SuccessorStart {
  readonly message: ReturnType<typeof createBlockStart>
  readonly endSeq: number
}

/** End/checkpoint/seal/successor is one actual boundary operation. No task/end is invented
 * here, and an end event never substitutes for its durable seal transaction. */
export class RuntimeBlockBoundary {
  private sealing: SealWork | undefined

  constructor(
    private readonly agent: Agent,
    private readonly binding: Binding<SessionStore>,
    private readonly meter: ContextMeter,
    private readonly source: RuntimeSourceWindow,
    private readonly intake: SessionSourceIntake,
  ) {}

  /** SSI reserves raw first. Register this boundary's actual before append returns, then
   * capture SQL after the real checkpoint. Native work never occupies an Ordered position. */
  observe(event: SessionEvent): void {
    const work = this.sealing
    if (work === undefined || !isAppendSurfaceEvent(event)) return
    const message = deriveEventMessage(event)
    const tag = message === null ? undefined : readBlockTag(message)
    if (tag?.kind !== 'shutter-block-end' || tag.number !== work.number || tag.hash !== work.hash) {
      return
    }
    if (work.event !== undefined) throw new Error('One real seal received more than one end')
    work.event = event
    const received = this.intake.receivedRaw
    work.accepted = this.binding.run(async () => {
      await work.checkpoint.promise
      await received
      const capture = await this.binding.ordered.captureCurrent(() =>
        this.binding.store.captureContext({ rawEnd: rawCut(event.seq + 1), blockNumbers: [] }),
      )
      const closed = capture.openBlock
      if (closed === null || closed.block.blockNumber !== work.number)
        throw new Error('Real seal lost its exact ended block')
      await this.sealAcceptedEnd(capture, closed)
      const successor = await this.successor(closed)
      this.source.acceptEnd(event.seq)
      return successor
    })
    void work.accepted.then(undefined, () => undefined)
  }

  /** Recovery only completes an actual accepted end/seal, never a new threshold decision. */
  async recover(signal: AbortSignal): Promise<void> {
    const { binding, agent } = this
    const cut = rawCut(agent.session.seq)
    await this.intake.receivedRaw
    const predecessor = await binding.ordered.reserve(
      () => cut,
      async (rawEnd) => {
        const source = await binding.store.captureContext({ rawEnd, blockNumbers: [] })
        const open = source.openBlock
        if (open !== null)
          return open.block.endTagSeq === null ? undefined : { source, closed: open }
        const number = source.statistics.sealedBlocks
        if (number === 0) return undefined
        const selected = await binding.store.captureContext({
          rawEnd,
          blockNumbers: [blockNumber(number)],
        })
        const previous = selected.blocks[0]
        if (previous === undefined || previous.block.sealActivityId === null)
          throw new Error('Missing start has no genuine complete predecessor seal')
        return { source: selected, closed: previous }
      },
    )
    let successor: SuccessorStart | undefined
    if (predecessor !== undefined) {
      await this.sealAcceptedEnd(predecessor.source, predecessor.closed)
      successor = await this.successor(predecessor.closed)
    }
    if (successor !== undefined) {
      signal.throwIfAborted()
      this.appendSuccessor(successor)
      if (!(await agent.ctx.sessions.flush(agent.session))) {
        throw new Error('Recovered successor has no real durability checkpoint')
      }
    }
    const acceptedCut = rawCut(agent.session.seq)
    const accepted = await this.intake.captureContext(acceptedCut, [])
    if (accepted.historyAnchor !== null) {
      this.source.trimOriginals(accepted, accepted.historyAnchor.reading)
    }
  }

  /** The caller already joined its Driver before this cut. Threshold IO belongs to that
   * caller's Binding actual; a cancelled waiter cannot abandon it or append a new end. */
  async prepare(
    requestSignal: AbortSignal,
    signal: AbortSignal,
    correction?: number,
  ): Promise<void> {
    const { binding, agent, meter } = this
    const end = rawCut(agent.session.seq)
    const source = await this.intake.captureContext(end, [])
    const open = source.openBlock
    if (open === null || open.block.endTagSeq !== null) return
    const events = open.sources.raw.map((ref) => this.source.original(ref))
    const closure = new Map(events.map((event) => [event.seq, event]))
    const earlier = this.source.earlierCalls(events)
    if (earlier.length !== 0) await this.loadEarlierCalls(earlier, closure)
    const messages = this.sealableMessages(events, closure)
    if (messages === undefined || messages.length === 0) return
    const tokens = await nativeResult(meter.countRange(messages, signal))
    if (!exceedsSealThreshold(tokens, correction)) return
    signal.throwIfAborted()
    if (requestSignal.aborted) return // Counting succeeded; no end has been issued.
    const start = this.source.at(open.block.startTagSeq)
    const message = start === undefined ? null : deriveEventMessage(start)
    const tag = message === null ? undefined : readBlockTag(message)
    if (tag?.kind !== 'shutter-block-start' || tag.hash !== open.block.hash) {
      throw new Error('Open seal lost its real full start')
    }
    await this.appendEnd(tag, open.block.blockNumber, signal)
  }

  /** Addressed SQL verifies only actual earlier calls needed by this seal's tool results. */
  private async loadEarlierCalls(
    earlier: readonly SessionEvent[],
    closure: Map<number, SessionEvent>,
  ): Promise<void> {
    const refs = await this.binding.store.readRawRefsBySeqs({
      seqs: earlier.map((event) => rawSeq(event.seq)),
    })
    for (const [index, ref] of refs.entries()) {
      if (
        canonicalJsonHash(earlier[index]).hash !== ref.eventHash ||
        earlier[index]!.type !== ref.eventType
      ) {
        throw new Error('Cross-block seal tool source differs from its actual raw fact')
      }
      closure.set(earlier[index]!.seq, earlier[index]!)
    }
  }

  /** Pure membership/closure check. Earlier tool loans never enlarge the original body. */
  private sealableMessages(
    events: readonly SessionEvent[],
    closure: ReadonlyMap<number, SessionEvent>,
  ) {
    const messages = [...closure.values()]
      .sort((left, right) => left.seq - right.seq)
      .flatMap((event) => {
        const message = deriveEventMessage(event)
        return message === null ? [] : [message]
      })
    if (!canSealMessages(messages)) return undefined
    return events.flatMap((event) => {
      const message = deriveEventMessage(event)
      return message === null || readBlockTag(message) !== undefined ? [] : [message]
    })
  }

  /** This exact event/checkpoint joins its synchronous seal ticket before successor append.
   * Rejections preserve the original checkpoint A and independent ticket B. */
  private async appendEnd(
    tag: NonNullable<ReturnType<typeof readBlockTag>>,
    number: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { agent, binding } = this
    const checkpoint = Promise.withResolvers<void>()
    void checkpoint.promise.then(undefined, () => undefined)
    const work: SealWork = { number, hash: tag.hash, checkpoint }
    this.sealing = work // Only this invocation's synchronous end can reserve this seal.
    try {
      agent.session.append('user/message', createBlockEnd(tag), { surfaceOp: 'append' })
      if (work.event === undefined || work.accepted === undefined) {
        throw new Error('Real end did not reach its sole seal owner')
      }
      if (!(await agent.ctx.sessions.flush(agent.session))) {
        throw new Error('Block end has no real durability checkpoint')
      }
      checkpoint.resolve()
      const successor = await work.accepted
      signal.throwIfAborted()
      this.appendSuccessor(successor)
      if (!(await agent.ctx.sessions.flush(agent.session))) {
        throw new Error('Successor start has no real durability checkpoint')
      }
      const acceptedCut = rawCut(agent.session.seq)
      await this.intake.captureContext(acceptedCut, [])
    } catch (cause: unknown) {
      checkpoint.reject(cause)
      const receipt = work.accepted === undefined ? [] : await Promise.allSettled([work.accepted])
      const other = receipt.flatMap((value) =>
        value.status === 'rejected' && value.reason !== cause ? [value.reason as unknown] : [],
      )
      if (other.length !== 0) {
        throw new AggregateError([cause, ...other], 'Block checkpoint and seal failed')
      }
      throw cause
    } finally {
      this.sealing = undefined
    }
  }

  /** Synchronous original-tail admission immediately before the actual append. SQL may
   * still be accepting a later notification; its eventual rejection cannot repair an already
   * issued tag. Only the real start event proves this operation's durable completion. */
  private appendSuccessor(successor: SuccessorStart): void {
    for (let seq = successor.endSeq + 1; seq < this.agent.session.seq; seq++) {
      const event = this.source.at(seq)
      if (event === undefined) throw new Error('Successor lost its actual original tail')
      if (isAppendSurfaceEvent(event))
        throw new Error('Managed original message follows an end before its successor start')
    }
    this.agent.session.append('user/message', successor.message, { surfaceOp: 'append' })
  }

  /** A proposal only. Accepting the real start event remains the sole numbering fact. */
  firstBlockStart() {
    this.binding.assertCurrent()
    const { binding, agent, meter } = this
    const end = rawCut(agent.session.seq)
    return binding.run(async () => {
      const source = await this.intake.captureContext(end, [])
      if (source.statistics.sealedBlocks !== 0 || source.openBlock !== null) return undefined
      const hash = await nativeResult(
        meter.hash([canonicalBlockHeader(1, { sessionId: agent.id })], binding.signal),
      )
      return createBlockStart(1, hash)
    })
  }

  /** An existing seal proves completion. Otherwise measure only its actual end cut and then
   * atomically accept that exact seal; later calibration cannot be borrowed backward. */
  private async sealAcceptedEnd(source: ContextCapture, closed: CapturedBlock): Promise<void> {
    const { binding, meter } = this
    const endSeq = closed.block.endTagSeq
    if (closed.block.sealActivityId !== null) return
    const ref = closed.sources.raw.find((value) => value.seq === endSeq)
    if (endSeq === null || ref === undefined) {
      throw new Error('Ended block lost its actual accepted end source')
    }
    const event = this.source.original(ref)
    const message = deriveEventMessage(event)
    const tag = message === null ? undefined : readBlockTag(message)
    if (
      tag?.kind !== 'shutter-block-end' ||
      tag.hash !== closed.block.hash ||
      tag.number !== closed.block.blockNumber
    ) {
      throw new Error('Recovered seal end is not its real full tag')
    }
    const end = rawCut(endSeq + 1)
    const anchor =
      source.historyAnchor !== null && source.historyAnchor.sourceRawEnd <= end
        ? source.historyAnchor
        : null
    const refs =
      anchor === null && source.historyAnchor !== null
        ? await binding.ordered.captureCurrent(() =>
            binding.store.readRawRefs({ fromSeq: rawSeq(0), toSeq: end }),
          )
        : source.historyWindow.filter((value) => value.seq < end)
    const history = await nativeResult(
      measureFixedOriginalHistory(
        {
          capture: {
            basisActivityId: source.basisActivityId,
            rawEnd: end,
            dependsOnActivityId: ref.activityId,
            historyAnchor: anchor,
            historyWindow: refs,
          },
          events: refs.map((value) => this.source.original(value)),
        },
        meter,
        binding.signal,
      ),
    )
    await binding.ordered.captureCurrent(() =>
      binding.store.sealBlock({
        blockNumber: closed.block.blockNumber,
        endEvent: event,
        history,
      }),
    )
  }

  /** Pure successor identity from the predecessor's accepted full chain/source membership. */
  private async successor(closed: CapturedBlock) {
    const hash = closed.block.hash
    if (closed.block.endTagSeq === null) {
      throw new Error('Successor requires its actual full predecessor identity/end')
    }
    const parts = [canonicalBlockHeader(closed.block.blockNumber + 1, { previousHash: hash })]
    for (const ref of closed.sources.raw) {
      const original = this.source.original(ref)
      const message = deriveEventMessage(original)
      if (message !== null && readBlockTag(message) === undefined) {
        parts.push(canonicalRawMessage(original, message))
      }
    }
    const next = closed.block.blockNumber + 1
    const nextHash = await nativeResult(this.meter.hash(parts, this.binding.signal))
    return { message: createBlockStart(next, nextHash), endSeq: closed.block.endTagSeq }
  }
}
