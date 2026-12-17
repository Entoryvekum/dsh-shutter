import { testSession } from './test-session.js'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { canonicalRawMessage, canonicalBlockHeader, createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'

const hash = Buffer.alloc(32).toString('base64url')

describe('paired tag metadata and chained hash header', () => {
  it('copies the complete start identity into an immutable independent end', () => {
    const start = createBlockStart(12, hash)
    const end = createBlockEnd(readBlockTag(start)!)
    expect(start.content).toEqual([{ type: 'text', text: `<shutter_block_start:12|${hash.slice(0, 8)}|raw>` }])
    expect(end.content).toEqual([{ type: 'text', text: `<shutter_block_end:12|${hash.slice(0, 8)}|raw>` }])
    expect(end.source).toEqual({ kind: 'shutter-block-end', number: 12, hash, representation: 'raw' })
    expect(end.id).not.toBe(start.id)
    expect(Object.isFrozen(end)).toBe(true)
    expect(Object.isFrozen(end.source)).toBe(true)
    expect(() => createBlockEnd(readBlockTag(end)!)).toThrow('requires a start')
  })

  it('encodes the number and full predecessor hash with exact fixed fields', () => {
    expect(canonicalBlockHeader(1, { sessionId: '中文"\\session' })).toBe('{"blockNumber":1,"sessionId":"中文\\"\\\\session"}')
    expect(canonicalBlockHeader(2, { previousHash: hash })).toBe(`{"blockNumber":2,"previousHash":"${hash}"}`)
    expect(canonicalBlockHeader(3, { previousHash: hash })).not.toBe(canonicalBlockHeader(2, { previousHash: hash }))
  })
  it.each([
    [0, { sessionId: 'id' }], [1.5, { sessionId: 'id' }], [Number.MAX_SAFE_INTEGER + 1, { sessionId: 'id' }],
    [1, { previousHash: hash }], [1, { sessionId: '' }], [1, { sessionId: 'id', previousHash: hash }],
    [2, { sessionId: 'id' }], [2, { previousHash: hash.slice(0, 8) }], [2, { previousHash: `${hash}=` }],
  ])('rejects an invalid hash header %#', (number, input) => {
    expect(() => canonicalBlockHeader(number as number, input as { sessionId: string })).toThrow()
  })
  it.each(['start', 'end'] as const)('rejects malformed standalone %s text or hidden content', kind => {
    const start = createBlockStart(1, hash)
    const message = kind === 'start' ? start : createBlockEnd(readBlockTag(start)!)
    for (const content of [[], [{ type: 'text', text: 'wrong marker' }], [...message.content, { type: 'text', text: 'hidden body' }]]) {
      expect(() => readBlockTag({ ...message, content } as Message)).toThrow('invalid Shutter tag content')
    }
    if (kind === 'end') expect(() => readBlockTag({ ...message, source: { ...message.source, inputSource: { kind: 'user' } } } as unknown as Message)).toThrow('standalone')
  })
  it('excludes producer start/end while preserving literal model imitations', () => {
    const session = testSession(SessionId('canonical-pair'))
    const start = createBlockStart(1, hash)
    const end = createBlockEnd(readBlockTag(start)!)
    for (const tag of [start, end]) {
      const event = session.append('user/message', tag, { surfaceOp: 'append' })
      expect(() => canonicalRawMessage(event, tag)).toThrow('cannot be hash input')
    }
    const imitation = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [...start.content, ...end.content] })
    const event = session.append('assistant/message', { turn: 1, step: 1, stream: [], message: imitation }, { surfaceOp: 'append' })
    expect(readBlockTag(imitation)).toBeUndefined()
    expect(canonicalRawMessage(event, imitation)).toContain('shutter_block_start:1')
    expect(canonicalRawMessage(event, imitation)).toContain('shutter_block_end:1')
    expect(readBlockTag(createUserMessage({ source: { kind: 'user' }, content: start.content }))).toBeUndefined()
  })
})
