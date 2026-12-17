import { testSession } from './test-session.js'
import {
  createAssistantMessage,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { assertManagedOriginalHistory } from '../src/storage/maintenance/original-block-position.js'
import { DomainCommandRejected } from '../src/storage/core/sql-domain.js'
import { rawCut } from '../src/storage/primitives.js'

const hash = Buffer.alloc(32, 1).toString('base64url')
const successorHash = Buffer.alloc(32, 2).toString('base64url')
const bodies: readonly [string, (session: Session) => SessionEvent][] = [
  [
    'user',
    (session) =>
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'actual input' }],
        }),
        { surfaceOp: 'append' },
      ),
  ],
  [
    'system',
    (session) =>
      session.append(
        'system/message',
        {
          turn: 1,
          step: 1,
          message: createSystemMessage('actual policy'),
        },
        { surfaceOp: 'append' },
      ),
  ],
  [
    'null system',
    (session) =>
      session.append(
        'system/message',
        {
          turn: 1,
          step: 1,
          message: createSystemMessage(''),
        },
        { surfaceOp: 'append' },
      ),
  ],
  [
    'null developer',
    (session) =>
      session.append(
        'developer/message',
        {
          turn: 1,
          step: 1,
          message: createMessage({ role: 'developer', source: { kind: 'user' }, content: [] }),
        },
        { surfaceOp: 'append' },
      ),
  ],
  [
    'assistant',
    (session) =>
      session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'controlled', model: 'fixed' },
            content: [{ type: 'text', text: 'actual output' }],
          }),
        },
        { surfaceOp: 'append' },
      ),
  ],
  [
    'null assistant',
    (session) =>
      session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'controlled', model: 'fixed' },
            content: [],
          }),
        },
        { surfaceOp: 'append' },
      ),
  ],
  [
    'tool error',
    (session) =>
      session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId: ToolCallId('actual-tool'),
            isError: true,
            content: [{ type: 'text', text: 'actual failure' }],
          }),
        },
        { surfaceOp: 'append' },
      ),
  ],
]

/** Only real public Session events feed this pure original-geometry test. SQL sealing,
 * lifecycle cancellation and actual publication have their own integration assertions. */
function endOnlyPrefix() {
  const session = testSession(SessionId('strict-original-boundaries'))
  const preexisting = session.append(
    'system/message',
    {
      turn: 1,
      step: 1,
      message: createSystemMessage('pre-enrollment policy'),
    },
    { surfaceOp: 'append' },
  )
  const start = session.append('user/message', createBlockStart(1, hash), { surfaceOp: 'append' })
  const end = session.append('user/message', createBlockEnd(readBlockTag(start.data)!), {
    surfaceOp: 'append',
  })
  const events: SessionEvent[] = [preexisting, start, end]
  return { session, events, boundary: rawCut(start.seq) }
}

describe('strict original geometry before recovery or fork can repair a boundary', () => {
  it.each(bodies)(
    'rejects %s between end and start, including when a late real start exists',
    (_name, append) => {
      const f = endOnlyPrefix()
      f.events.push(append(f.session))
      expect(() => assertManagedOriginalHistory(f.events, f.boundary)).toThrow(
        DomainCommandRejected,
      )
      f.events.push(
        f.session.append('user/message', createBlockStart(2, successorHash), {
          surfaceOp: 'append',
        }),
      )
      expect(() => assertManagedOriginalHistory(f.events, f.boundary)).toThrow(
        'before its successor start',
      )
      expect(f.events).toHaveLength(5)
    },
  )

  it('allows a real end-only tail, non-message endings and the actual successor before its body', () => {
    const f = endOnlyPrefix()
    f.events.push(f.session.append('step/end', { turn: 1, step: 1 }))
    f.events.push(f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    expect(() => assertManagedOriginalHistory(f.events, f.boundary)).not.toThrow()
    const ended = [...f.events]
    f.events.push(
      f.session.append('user/message', createBlockStart(2, successorHash), { surfaceOp: 'append' }),
    )
    f.events.push(bodies[0]![1](f.session))
    expect(() => assertManagedOriginalHistory(f.events, f.boundary)).not.toThrow()
    expect(f.events.slice(0, ended.length)).toEqual(ended)
  })
})
