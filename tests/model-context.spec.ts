import { testSession } from './test-session.js'
import { createSystemMessage, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  assertCapturedModelSurface,
  captureModelContext,
  readModelSurface,
} from '../src/source/model-context.js'

function replayModelSurface(
  events: readonly SessionEvent[],
  definitions: readonly SessionMessageProjection[] = [],
) {
  return readModelSurface(events, foldSurface(events, definitions))
}

function fixture(definitions: readonly SessionMessageProjection[] = []) {
  const session = testSession(
    SessionId('public-model-capture'),
    undefined,
    undefined,
    undefined,
    definitions,
  )
  const events: SessionEvent[] = []
  const append = (text: string) => {
    const event = session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }),
      { surfaceOp: 'append' },
    )
    events.push(event)
    return event
  }
  return { session, events, append }
}

describe('original public model derivation and fixed-source replay', () => {
  it('fixes source/message arrays without re-enumerating shared frozen message bodies',()=>{
    const f=fixture()
    const message=createUserMessage({source:{kind:'user'},content:Array.from({length:512},(_,index)=>({type:'text',text:`part ${index}`}))})
    f.session.append('user/message',message,{surfaceOp:'append'})
    const shared=f.session.deriveMessages()[0]!,bodies=new Set<object>([shared,shared.content,...shared.content,shared.source!])
    const enumerate=vi.spyOn(Object,'keys')
    try {
      const first=captureModelContext(f.session),second=captureModelContext(f.session)
      expect(first.sourceSeqs).not.toBe(second.sourceSeqs)
      expect(first.messages).not.toBe(second.messages)
      expect(first.messages[0]).toBe(shared);expect(second.messages[0]).toBe(shared)
      expect(enumerate.mock.calls.filter(([value])=>bodies.has(value))).toEqual([])
      expect(Object.isFrozen(shared.content[511])).toBe(true)
    } finally {enumerate.mockRestore()}
  })

  it('preserves duplicate message identities and ordinary null positions without guessing an association', () => {
    const f = fixture()
    const first = f.append('same durable ID, first occurrence')
    const empty = f.session.append(
      'system/message',
      { turn: 1, step: 1, message: createSystemMessage('') },
      { surfaceOp: 'append' },
    )
    f.events.push(empty)
    if (first.type !== 'user/message') throw new Error('Fixture lost its actual user event')
    const duplicate = f.session.append('user/message', first.data, { surfaceOp: 'append' })
    f.events.push(duplicate)
    const capture = captureModelContext(f.session)
    const surface = replayModelSurface(f.events)
    expect(capture.sourceSeqs).toEqual([first.seq, empty.seq, duplicate.seq])
    expect(capture.messages.map((message) => message.id)).toEqual([first.data.id, first.data.id])
    expect(surface.nodes.map((node) => node.message === null)).toEqual([false, true, false])
    expect(() => assertCapturedModelSurface(capture, surface)).not.toThrow()
    expect(Object.isFrozen(capture)).toBe(true)
    expect(Object.isFrozen(capture.messages)).toBe(true)
    expect(Object.isFrozen(capture.sourceSeqs)).toBe(true)
  })

  it('fixes all public arrays before later source growth and rejects a different cut', () => {
    const f = fixture()
    f.append('fixed input')
    const capture = captureModelContext(f.session)
    const prefix = [...f.events]
    f.append('later input is outside this capture')
    expect(capture.rawEnd).toBe(prefix.length)
    expect(capture.messages).toHaveLength(1)
    expect(() => assertCapturedModelSurface(capture, replayModelSurface(prefix))).not.toThrow()
    expect(() => assertCapturedModelSurface(capture, replayModelSurface(f.events))).toThrow(
      'membership or order',
    )
  })

  it('uses the same actual public projection, including a formerly null source becoming visible', () => {
    const projection: SessionMessageProjection = {
      type: 'request/header',
      project(_event, context) {
        const event = context.events.find((value) => value.type === 'system/message')
        if (event?.type !== 'system/message')
          throw new Error('Projection lost its real system source')
        return new Map([
          [
            event.seq,
            freezeMessage({
              ...event.data.message,
              content: [{ type: 'text', text: 'projected real system input' }],
            }),
          ],
        ])
      },
    }
    const f = fixture([projection])
    const empty = f.session.append(
      'system/message',
      { turn: 1, step: 1, message: createSystemMessage('') },
      { surfaceOp: 'append' },
    )
    f.events.push(empty)
    f.append('ordinary user input')
    f.events.push(
      f.session.append('request/header', {
        reason: 'initial',
        header: {
          config: { provider: 'controlled', model: 'fixed' },
        },
      }),
    )
    const capture = captureModelContext(f.session)
    expect(capture.messages).toHaveLength(2)
    expect(() =>
      assertCapturedModelSurface(capture, replayModelSurface(f.events, [projection])),
    ).not.toThrow()
    expect(() => assertCapturedModelSurface(capture, replayModelSurface(f.events))).toThrow()
  })

  it('rejects reordered seqs, changed messages and equal-count source substitutions', () => {
    const f = fixture()
    f.append('first')
    f.append('second')
    const capture = captureModelContext(f.session),
      surface = replayModelSurface(f.events)
    expect(() =>
      assertCapturedModelSurface(capture, { ...surface, nodes: [...surface.nodes].reverse() }),
    ).toThrow('membership or order')
    expect(() =>
      assertCapturedModelSurface(
        { ...capture, messages: [...capture.messages].reverse() },
        surface,
      ),
    ).toThrow('messages differ')
    expect(() =>
      assertCapturedModelSurface(capture, {
        ...surface,
        rawEnd: SessionLogOffset(surface.rawEnd + 1),
      }),
    ).toThrow('membership or order')
    expect(() =>
      assertCapturedModelSurface(
        { ...capture, sourceSeqs: [capture.sourceSeqs[0]!, capture.sourceSeqs[0]!] },
        surface,
      ),
    ).toThrow('membership or order')
  })
})
