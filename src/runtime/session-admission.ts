import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import { readShutterReplacement } from '../source/replacement-carrier.js'
import { readBlockTag } from '../source/block-tag.js'
import type { BlockTagSource } from '../source/block-tag.js'

export interface SessionTagProbe {
  readonly hasShutterEvidence: boolean
  readonly firstTag?: { readonly seq: number; readonly tag: BlockTagSource }
}

/** Only queued messages can still follow the first tag at DSH pre-step. */
export function isAdmissionInput(
  event: SessionEvent,
): event is SessionEvent<'agent/inbox/spliced'> {
  return event.type === 'agent/inbox/spliced' && event.data.inserted.length !== 0
}

/**
 * Pure eligibility check over a fixed log cut. Setup and system metadata do not
 * start a conversation. Inbox input already present at attachment is ordinary;
 * input observed since attachment is held by the DSH barrier and may be admitted.
 * Accepted conversational messages always prevent retroactive enrollment.
 */
export function canAwaitFirstInput(
  events: readonly SessionEvent[],
  observedAt: number,
  inheritedInboxEnd = 0,
): boolean {
  return !events.some((event) => {
    // An inherited inbox entry never delivers the child's own first task.
    // Still check the whole prefix for real conversational messages.
    if (event.seq >= inheritedInboxEnd && event.seq < observedAt && isAdmissionInput(event))
      return true
    if (
      event.type === 'assistant/message' ||
      event.type === 'assistant/attempt' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    )
      return true
    const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null
    return (
      message !== null &&
      message.role !== 'system' &&
      message.role !== 'developer' &&
      message.content.length !== 0
    )
  })
}

function kindOf(message: Message): string {
  const kind = (message.source as { kind?: unknown }).kind
  if (typeof kind !== 'string') throw new TypeError('Session message source has no kind')
  return kind
}

/** Structured tags prove Shutter ownership; ordinary text, including tag-like text, does not. */
export function probeSessionEventTags(events: readonly SessionEvent[]): SessionTagProbe {
  let firstDirectUserSeq: number | undefined
  let firstTag: SessionTagProbe['firstTag']
  let hasShutterEvidence = false
  for (const event of events) {
    if (readShutterReplacement(event) !== undefined) hasShutterEvidence = true
    if (!isAppendSurfaceEvent(event)) continue
    const message = deriveEventMessage(event)
    if (message === null) continue
    const kind = kindOf(message)
    if (kind.startsWith('shutter-block-')) {
      hasShutterEvidence = true
      if (kind === 'shutter-block-representation') continue
      const tag = readBlockTag(message)
      if (tag === undefined) throw new Error('Shutter source is not a block tag')
      firstTag ??= { seq: Number(event.seq), tag }
    } else if (
      message.role === 'user' &&
      kind === 'user' &&
      message.content.length > 0 &&
      firstDirectUserSeq === undefined
    ) {
      firstDirectUserSeq = Number(event.seq)
    }
  }
  if (firstTag !== undefined) {
    if (firstTag.tag.kind !== 'shutter-block-start' || firstTag.tag.number !== 1) {
      throw new Error('The first Shutter tag is not a standalone start1')
    }
    if (firstDirectUserSeq !== undefined && firstDirectUserSeq < firstTag.seq) {
      throw new Error('The first Shutter tag is after the first direct user input')
    }
  }
  return Object.freeze(
    firstTag === undefined ? { hasShutterEvidence } : { hasShutterEvidence: true, firstTag },
  )
}
