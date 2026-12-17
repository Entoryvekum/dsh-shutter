import { deriveEventMessage, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SurfaceFoldResult, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import { canonicalJson } from '../storage/core/canonical-json.js'

/** One synchronous public derivation. These invocation-local arrays have no activity ID,
 * IO ownership, measurement or persistent completion meaning. Original bodies are not cached. */
export interface ModelContextCapture {
  readonly rawEnd: SessionLogOffset
  readonly sourceSeqs: readonly SessionSeq[]
  readonly messages: readonly Message[]
}

/** Nodes exist only when a fixed public source is available. Ordinary nulls retain their
 * real positions; the live SDK is never asked for a deprecated event/snapshot read. */
export interface ModelSurface {
  readonly rawEnd: SessionLogOffset
  readonly nodes: readonly { readonly seq: SessionSeq; readonly message: Message | null }[]
}

/** Synchronous source capture only, before the caller yields. The original public SDK owns
 * derivation, ordering and immutable Message objects; neither message IDs nor nonnull counts
 * are used to guess which source seq produced a message. */
export function captureModelContext(session: Session): ModelContextCapture {
  return Object.freeze({
    rawEnd: session.seq,
    sourceSeqs: Object.freeze([...session.surface.nodes]),
    messages: Object.freeze(session.deriveMessages()),
  })
}

/** Pure replay of an already owned fixed prefix. No Session, IO, snapshot or accepted fact
 * is created; the public fold supplies both actual source positions and their projections. */
export function readModelSurface(
  events: readonly SessionEvent[],
  folded: SurfaceFoldResult,
): ModelSurface {
  return Object.freeze({
    rawEnd: SessionLogOffset(events.length),
    nodes: Object.freeze(
      folded.nodes.map((seq) =>
        Object.freeze({
          seq,
          message: deriveEventMessage(events[seq]!, folded.projectedMessages),
        }),
      ),
    ),
  })
}

/** Pure same-prefix proof after the existing source read. It preserves the actual fixed
 * messages even when duplicate IDs or ordinary nulls make a seq/message zip ambiguous. */
export function assertCapturedModelSurface(
  capture: ModelContextCapture,
  surface: ModelSurface,
): void {
  if (
    surface.rawEnd !== capture.rawEnd ||
    surface.nodes.length !== capture.sourceSeqs.length ||
    surface.nodes.some((node, index) => node.seq !== capture.sourceSeqs[index])
  )
    throw new Error('Fixed source surface membership or order differs from public derivation')
  const messages = surface.nodes.flatMap((node) => (node.message === null ? [] : [node.message]))
  if (canonicalJson(messages) !== canonicalJson(capture.messages))
    throw new Error('Fixed source messages differ from their captured public derivation')
}
