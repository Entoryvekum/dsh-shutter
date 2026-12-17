import { testSession } from './test-session.js'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import { originalContent } from '../src/source/block-tag.js'
import type { FixedOriginalHistoryInput } from '../src/measurement/fixed-original-history.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { HistoryAnchorReference, HistoryReading, RawRef } from '../src/storage/core/source-types.js'

let serial = 0

/** Real original Session events plus typed accepted-reading references. These pure calculation
 * tests do not claim SQL acceptance, durability, the producer threshold or a fabricated call end.
 * Mutations only manage this test-local source and its supplied oracle reading, never business facts. */
export function fixedOriginalHistoryFixture() {
  const session = testSession(SessionId(`fixed-history-${++serial}`)), events: SessionEvent[] = []
  let accepted: HistoryAnchorReference | null = null, measurement = 100_000
  const remember = (event: SessionEvent) => { events.push(event); return event }
  const append = (message: Message): SessionEvent => {
    if (message.role === 'user') return remember(session.append('user/message', message, { surfaceOp: 'append' }))
    if (message.role === 'assistant') return remember(session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' }))
    if (message.role === 'tool') return remember(session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' }))
    if (message.role === 'system') return remember(session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: 'append' }))
    if (message.role === 'developer') return remember(session.append('developer/message', { turn: 1, step: 1, message }, { surfaceOp: 'append' }))
    throw new Error('Unsupported fixture role')
  }
  const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(event.seq * 4 + 10), seq: rawSeq(event.seq), eventType: event.type,
    eventHash: canonicalJsonHash(event).hash })
  const capture = (): FixedOriginalHistoryInput => ({ capture: { basisActivityId: activityBasis(500_000), rawEnd: rawCut(session.seq),
    dependsOnActivityId: events.length === 0 ? null : ref(events.at(-1)!).activityId, historyAnchor: accepted,
    historyWindow: events.filter(event => event.seq >= (accepted?.reading.anchorStartSeq ?? 0)).map(ref) },
  events: events.filter(event => event.seq >= (accepted?.reading.anchorStartSeq ?? 0)) })
  const accept = (input: FixedOriginalHistoryInput, reading: HistoryReading) => {
    if (input.capture.dependsOnActivityId === null) throw new Error('Fixture cannot accept a sourceless reading')
    accepted = { activityId: activityId(++measurement), dependsOnActivityId: input.capture.dependsOnActivityId,
      sourceRawEnd: input.capture.rawEnd, reading }
  }
  const originals = (): RequestMessage[] => events.flatMap(event => {
    const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null
    return message === null || originalContent(message) === undefined ? [] : [message]
  })
  return { session, events, append, remember, capture, accept, originals }
}

