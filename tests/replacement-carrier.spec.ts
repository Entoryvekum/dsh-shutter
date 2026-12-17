import { testSession } from './test-session.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { createMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId, SessionSeq, adoptSessionEvent, deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { buildReplacementCarrier, readShutterCarrier, readShutterReplacement } from '../src/source/replacement-carrier.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { createStartupTestContext } from './startup-context.js'

const hash = Buffer.alloc(32, 9).toString('base64url')
const key = '["original-parent",18]'
const input = (representation: 'reduced' | 'minimal' | 'hidden', text: string | null) => ({ decisionKey: key,
  ownerSessionId: 'actual-current-child', choice: { blockNumber: 2, hash, targetRepresentation: representation }, text })
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
function carrierEvent(message = buildReplacementCarrier(input('minimal', 'exact accepted body'))): SessionEvent {
  const session = testSession(SessionId('carrier-event'))
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('global head') }, { surfaceOp: 'append' })
  const old = session.append('user/message', user('old original body'), { surfaceOp: 'append' })
  const op = { surfaceOp: { op: 'replace' as const, startSeq: old.seq, endSeq: old.seq }, sourceEventSeqs: [old.seq] }
  return message.role === 'user' ? session.append('user/message', message, op)
    : session.append('system/message', { turn: 1, step: 1, message }, op)
}

describe('current durable Shutter replacement carrier codec', () => {
  it.each(['reduced', 'minimal', 'hidden'] as const)('round-trips %s with only the original key, actual owner and immutable block identity', representation => {
    const body = representation === 'hidden' ? null : representation === 'reduced' ? '' : ' \n真正正文😀\n '
    const message = buildReplacementCarrier(input(representation, body)), carrier = readShutterCarrier(message)!
    expect(carrier.marker).toEqual({ kind: 'shutter-block-representation', decisionKey: key,
      ownerSessionId: 'actual-current-child', number: 2, hash, representation })
    expect(carrier.text).toBe(body)
    expect(Object.isFrozen(message)).toBe(true); expect(Object.isFrozen(message.source)).toBe(true)
    expect(Object.isFrozen(carrier)).toBe(true); expect(Object.isFrozen(carrier.marker)).toBe(true)
    expect(JSON.stringify(message)).not.toMatch(/transition|rateAt|lifecycleInput|inputTokens/)
    if (representation === 'hidden') {
      expect(message).toMatchObject({ role: 'system', source: { kind: 'system-prompt', shutter: carrier.marker }, content: [] })
      expect(deriveEventMessage(carrierEvent(message))).toBeNull()
    } else expect(message.content).toEqual([{ type: 'text', text: `<shutter_block_start:2|${hash.slice(0, 8)}|${representation}>\n${body}\n<shutter_block_end:2|${hash.slice(0, 8)}|${representation}>` }])
  })

  it('does not classify ordinary SDK system rewrites or copied manager text by role, text or range', () => {
    const ordinary = carrierEvent(createSystemMessage('new SDK system prompt'))
    expect(readShutterReplacement(ordinary)).toBeUndefined()
    expect(readShutterCarrier(createSystemMessage(''))).toBeUndefined()
    expect(readShutterCarrier(user(`<shutter_block_start:2|${hash.slice(0, 8)}|minimal>\ncopied\n<shutter_block_end:2|${hash.slice(0, 8)}|minimal>`))).toBeUndefined()
  })

  it('preserves actual nonmonotonic surface endpoint/source order through real public Session replacement', () => {
    const session = testSession(SessionId('nonmonotonic-carrier'))
    const first = session.append('user/message', user('first'), { surfaceOp: 'append' })
    const second = session.append('user/message', user('second'), { surfaceOp: 'append' })
    const updated = session.append('user/message', user('updated first'), { surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq] })
    const message = buildReplacementCarrier(input('minimal', 'prepared'))
    if (message.role !== 'user') throw new Error('Expected visible carrier')
    const event = session.append('user/message', message, { surfaceOp: { op: 'replace', startSeq: updated.seq, endSeq: second.seq }, sourceEventSeqs: [updated.seq, second.seq] })
    const parsed = readShutterReplacement(event)!
    expect(parsed.startSeq).toBeGreaterThan(parsed.endSeq)
    expect(parsed.sourceEventSeqs).toEqual([updated.seq, second.seq])
    expect(session.surface.nodes).toEqual([event.seq])
    expect(Object.isFrozen(parsed.sourceEventSeqs)).toBe(true)
  })

  it.each([
    { change: { decisionKey: '' } }, { change: { ownerSessionId: '' } }, { change: { number: 0 } },
    { change: { hash: hash.slice(0, 8) } }, { change: { representation: 'raw' } },
    { change: { transition: {} } }, { change: { extra: true } },
  ])('rejects damaged or old marked source %# without ordinary fallback', ({ change }) => {
    const message = buildReplacementCarrier(input('minimal', 'accepted'))
    expect(() => readShutterCarrier({ ...message, source: { ...message.source, ...change } } as Message)).toThrow(TypeError)
  })

  it('rejects old hidden transition markers and wrong nested roles/metadata or extra body blocks', () => {
    const visible = buildReplacementCarrier(input('reduced', 'body')), hidden = buildReplacementCarrier(input('hidden', null))
    expect(() => readShutterCarrier(createMessage({ role: 'system', source: { kind: 'system-prompt', shutterTransition: {} as never }, content: [] }))).toThrow('Obsolete')
    expect(() => readShutterCarrier({ ...hidden, source: { ...hidden.source, extra: true } } as unknown as Message)).toThrow('fields')
    expect(() => readShutterCarrier({ ...hidden, content: [{ type: 'text', text: 'hidden payload' }] } as Message)).toThrow('empty system')
    expect(() => readShutterCarrier({ ...visible, content: [] } as Message)).toThrow('one user')
    expect(() => readShutterCarrier({ ...visible, content: [{ type: 'text', text: 'body without exact wrappers' }] } as Message)).toThrow('exact block wrapper')
    expect(() => buildReplacementCarrier(input('minimal', ''))).toThrow('nonempty')
    expect(() => buildReplacementCarrier(input('hidden', 'body'))).toThrow('cannot contain')
    expect(() => buildReplacementCarrier(input('reduced', '\ud800'))).toThrow('well-formed')
  })

  it('rejects append markers, duplicate/missing/future members and mismatched endpoints', () => {
    const event = carrierEvent()
    expect(() => readShutterReplacement({ ...event, surfaceOp: 'append' } as SessionEvent)).toThrow(TypeError)
    for (const sourceEventSeqs of [undefined, [], [SessionSeq(0), SessionSeq(0)], [event.seq]]) {
      expect(() => readShutterReplacement({ ...event, sourceEventSeqs } as SessionEvent)).toThrow(TypeError)
    }
    expect(() => readShutterReplacement({ ...event, surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) } } as SessionEvent)).toThrow('endpoints')
  })

  it('supports long legal actual source arrays without function-argument expansion or reordering', () => {
    const event = carrierEvent(), sourceEventSeqs = Array.from({ length: 131_072 }, (_, index) => SessionSeq(index))
    const long = { ...event, seq: SessionSeq(sourceEventSeqs.length), surfaceOp: { op: 'replace' as const,
      startSeq: sourceEventSeqs[0]!, endSeq: sourceEventSeqs.at(-1)! }, sourceEventSeqs } as SessionEvent
    expect(readShutterReplacement(long)!.sourceEventSeqs).toEqual(sourceEventSeqs)
  })

  it('round-trips hidden metadata through actual Session append, public persistence flush/read and adoption', async () => {
    const host = await createStartupTestContext(false)
    const handle = await host.ctx.agents.create({ sessionId: SessionId('hidden-carrier-persist'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
    try {
      const session = handle.agent.session
      session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('unmanaged global head') }, { surfaceOp: 'append' })
      const original = session.append('user/message', user('original body'), { surfaceOp: 'append' })
      const hidden = buildReplacementCarrier(input('hidden', null))
      if (hidden.role !== 'system') throw new Error('Expected hidden system carrier')
      const event = session.append('system/message', { turn: 1, step: 1, message: hidden }, {
        surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
      session.append('step/end', { turn: 1, step: 1 }); session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const cut = session.seq, expected = canonicalJsonHash(event).hash
      expect(await host.ctx.sessions.flush(session)).toBe(true)
      await handle.dispose()
      const reader = await host.ctx.sessionPersistence.open(session.id, 'read')
      try {
        const read = await reader.read(0, cut), cold = adoptSessionEvent(read.events[event.seq]!)
        expect(cold.type).toBe('system/message'); expect(canonicalJsonHash(cold).hash).toBe(expected)
        expect(readShutterReplacement(cold)!.marker.ownerSessionId).toBe('actual-current-child')
        expect(readShutterReplacement(cold)!.marker.decisionKey).toBe(key)
        expect(deriveEventMessage(cold)).toBeNull()
        const changed = JSON.parse(JSON.stringify(cold)) as SessionEvent<'system/message'>
        const marker = { ...hidden.source.shutter!, ownerSessionId: 'other-child' }
        expect(canonicalJsonHash({ ...changed, data: { ...changed.data, message: { ...changed.data.message, source: { kind: 'system-prompt', shutter: marker } } } }).hash).not.toBe(expected)
        expect(host.adapter.requests).toEqual([])
      } finally { await reader.close() }
    } finally { await handle.dispose(); await host.dispose() }
  })

  it('keeps persistent authorization metadata outside actual model body encoding', async () => {
    const meter = new ContextMeter(nativeArtifacts.meter)
    try {
      const message = buildReplacementCarrier(input('minimal', 'body😀'))
      const same = createUserMessage({ source: { kind: 'user' }, content: message.content })
      const op = meter.inspect({ inputs: [{ id: 'carrier', context: { messages: [message], tools: [] }, blocks: [] },
        { id: 'same-body', context: { messages: [same], tools: [] }, blocks: [] }], comparisons: [{ id: 'same', left: 'carrier', right: 'same-body' }] })
      const result = await op; await op.actual
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
    } finally { await meter.dispose() }
  })
})
