import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import { readBlockTag } from '../source/block-tag.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../measurement/fixed-original-history.js'
import { nativeResult } from './native-result.js'
import { ShutterProjectionMetadata } from '../source/shutter-context-projection.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'
import type { ContextCapture } from '../storage/accounting/context-types.js'
import type { HistoryReading, RawRef } from '../storage/core/source-types.js'

/** This Binding's original K1/open-block body window and separate narrow source metadata.
 * No completion state is cached here. Accepted history is the sole body-retirement proof. */
export class RuntimeSourceWindow {
  readonly projectionSources: ShutterProjectionMetadata
  private readonly originals = new Map<number, SessionEvent>()
  // Closed calls retain only their ID. The original event feed rebuilds this index on resume.
  private readonly toolSources = new Map<string, SessionEvent | null>()
  private readonly resultSources = new Map<number, SessionEvent>()

  constructor(
    events: readonly SessionEvent[],
    firstManaged: number,
    private readonly meter: ContextMeter,
  ) {
    this.projectionSources = new ShutterProjectionMetadata(events)
    let openFrom = firstManaged
    for (const event of events) {
      this.originals.set(event.seq, event)
      if (isAppendSurfaceEvent(event)) {
        const message = deriveEventMessage(event)
        const tag = message === null ? undefined : readBlockTag(message)
        if (tag?.kind === 'shutter-block-end') openFrom = event.seq + 1
      }
      this.retainToolSource(event)
    }
    for (const seq of this.resultSources.keys()) if (seq < openFrom) this.resultSources.delete(seq)
  }

  /** Only a synchronous real event is added; SSI retains its original SQL acceptance order. */
  observe(event: SessionEvent): void {
    this.originals.set(event.seq, event)
    this.retainToolSource(event)
  }

  /** Pure addressed lookup, never a historical Session read or current-view replacement. */
  at(seq: number): SessionEvent | undefined {
    return this.originals.get(seq)
  }

  /** Original call bodies still needed to close these actual tool results. */
  earlierCalls(events: readonly SessionEvent[]): readonly SessionEvent[] {
    const owned = new Set(events.map((event) => event.seq))
    return [
      ...new Set(
        events.flatMap((event) => {
          const call = this.resultSources.get(event.seq)
          return call === undefined || owned.has(call.seq) ? [] : [call]
        }),
      ),
    ]
  }

  /** The accepted end makes earlier result-to-call body loans unnecessary. */
  acceptEnd(seq: number): void {
    for (const result of this.resultSources.keys()) {
      if (result <= seq) this.resultSources.delete(result)
    }
  }

  async measureHistory(capture: ContextCapture, signal: AbortSignal): Promise<HistoryReading> {
    const events = capture.historyWindow.map((ref) => {
      const event = this.originals.get(ref.seq)
      if (event === undefined) {
        throw new Error('Runtime original history window lost a real source envelope')
      }
      return event
    })
    return nativeResult(measureFixedOriginalHistory({ capture, events }, this.meter, signal))
  }

  /** Pure complete-source equality; null-derived originals still retain envelope membership. */
  original(ref: RawRef): SessionEvent {
    const event = this.originals.get(ref.seq)
    if (
      event === undefined ||
      event.type !== ref.eventType ||
      canonicalJsonHash(event).hash !== ref.eventHash
    ) {
      throw new Error('Runtime original source differs from its complete accepted raw fact')
    }
    return event
  }

  /** Pure membership in the observed original prefix, including compressed and closed calls. */
  hasToolCall(id: string): boolean {
    return this.toolSources.has(id)
  }

  private retainToolSource(event: SessionEvent): void {
    if (!isAppendSurfaceEvent(event)) return
    const message = deriveEventMessage(event)
    if (message?.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call') this.toolSources.set(block.id, event)
      }
    } else if (message?.role === 'tool') {
      const source = this.toolSources.get(message.toolCallId)
      if (source == null) {
        throw new Error('Original tool result lost its real earlier call body')
      }
      this.resultSources.set(event.seq, source)
      this.toolSources.set(message.toolCallId, null)
    }
  }

  trimOriginals(capture: ContextCapture, history: HistoryReading): void {
    const open = capture.openBlock?.sources.raw[0]?.seq
    const first =
      open === undefined ? history.anchorStartSeq : Math.min(open, history.anchorStartSeq)
    // Accepted history is the real K1 proof; retain the open original range until its hash/seal.
    for (const seq of this.originals.keys()) if (seq < first) this.originals.delete(seq)
  }

  /** Called only after intake and every issued consumer exited; no persistent fact changes. */
  clear(): void {
    this.originals.clear()
    this.toolSources.clear()
    this.resultSources.clear()
    this.projectionSources.clear()
  }
}
