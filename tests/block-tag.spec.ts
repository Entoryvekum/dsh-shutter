import { testSession } from './test-session.js'
import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { canonicalRawMessage, originalContent, createBlockStart, readBlockTag } from '../src/source/block-tag.js'

const hash = Buffer.from('6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85', 'hex').toString('base64url')
function user(text: string) { return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }) }
function event(message: UserMessage) {
  return testSession(SessionId('canonical')).append('user/message', message, { surfaceOp: 'append' })
}

describe('approved canonical fields and tag metadata', () => {
  it('has exact fixed fields and UTF-8 text, excluding message identity and event time', () => {
    const message = user('中文\n"x"')
    const raw = event(message)
    const before = JSON.stringify(raw)
    const bytes = canonicalRawMessage(raw, message)
    expect(bytes).toBe('{"seq":0,"type":"user/message","role":"user","source":{"kind":"user"},"content":[{"text":"中文\\n\\"x\\"","type":"text"}]}')
    expect(canonicalRawMessage({ ...raw, time: raw.time + 1 }, user('中文\n"x"'))).toBe(bytes)
    expect(Buffer.from(bytes, 'utf8').toString('utf8')).toBe(bytes)
    expect(JSON.stringify(raw)).toBe(before)
  })

  it('normalizes nested object keys while preserving content order and argument strings', () => {
    const raw = event(user('fixture'))
    const content = [
      { type: 'reasoning' as const, text: 'think' },
      { type: 'tool-call' as const, id: ToolCallId('c'), name: 'read', arguments: '{ "z": 1, "a": 2 }' },
      { type: 'text' as const, text: 'answer' },
    ]
    const first = createAssistantMessage({ source: { provider: 'p1', model: 'm1', replayState: { hidden: 'one' } }, content })
    const second = createAssistantMessage({ source: { provider: 'p2', model: 'm2', replayState: { hidden: 'two' } }, content: content.map(block => Object.fromEntries(Object.entries(block).reverse())) as typeof content })
    expect(canonicalRawMessage(raw, second)).toBe(canonicalRawMessage(raw, first))
    const decoded = JSON.parse(canonicalRawMessage(raw, first)) as { content: typeof content }
    expect(decoded.content.map(block => block.type)).toEqual(['reasoning', 'tool-call', 'text'])
    expect(decoded.content[1]).toMatchObject({ arguments: '{ "z": 1, "a": 2 }' })
    expect(canonicalRawMessage(raw, { ...first, content: [...content].reverse() })).not.toBe(canonicalRawMessage(raw, first))
    expect(canonicalRawMessage(raw, { ...first, content: content.map(block => block.type === 'tool-call' ? { ...block, arguments: '{"z":1,"a":2}' } : block) })).not.toBe(canonicalRawMessage(raw, first))
  })

  it('includes seq, event type, role, source kind and tool result fields', () => {
    const raw = event(user('x'))
    const bytes = canonicalRawMessage(raw, raw.data)
    expect(canonicalRawMessage({ ...raw, seq: 1 as typeof raw.seq }, raw.data)).not.toBe(bytes)
    const otherType = testSession(SessionId('other-type')).append('assistant/attempt', { turn: 1, step: 1, stream: [] })
    expect(canonicalRawMessage(otherType, raw.data)).not.toBe(bytes)
    const { isError: _unused, ...result } = createToolResultMessage({ callId: ToolCallId('c'), isError: false, content: [{ type: 'text', text: 'x' }] })
    const decoded = JSON.parse(canonicalRawMessage(raw, result)) as Record<string, unknown>
    expect(decoded).toMatchObject({ role: 'tool', source: { kind: 'tool' }, toolCallId: 'c' })
    expect(decoded).not.toHaveProperty('isError')
    expect(canonicalRawMessage(raw, { ...result, isError: false })).not.toBe(canonicalRawMessage(raw, result))
    expect(canonicalRawMessage(raw, { ...result, isError: true })).not.toBe(canonicalRawMessage(raw, { ...result, isError: false }))
  })

  it('builds exact independent user content with full base64url metadata', () => {
    const tag = createBlockStart(12, hash)
    expect(tag.role).toBe('user')
    expect(tag.content).toEqual([{ type: 'text', text: `<shutter_block_start:12|${hash.slice(0, 8)}|raw>` }])
    expect(tag.source).toEqual({ kind: 'shutter-block-start', number: 12, hash, representation: 'raw' })
    expect(readBlockTag(tag)).toBe(tag.source)
    expect(Object.isFrozen(tag)).toBe(true)
    expect(Object.isFrozen(tag.source)).toBe(true)
    expect(() => canonicalRawMessage(event(tag), tag)).toThrow('cannot be hash input')
  })

  it('treats model imitation as ordinary content, regardless of short hash text', () => {
    const model = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: createBlockStart(1, hash).content })
    expect(readBlockTag(model)).toBeUndefined()
    expect(canonicalRawMessage(event(user('fixture')), model)).toContain('shutter_block_start:1')
  })

  it('keeps original input and literal tag quotations separate from manager content', () => {
    const input = user(`<shutter_block_start:1|${hash.slice(0, 8)}|raw>\nuser text`)
    const before = JSON.stringify(input), start = createBlockStart(1, hash)
    expect(start.id).not.toBe(input.id)
    expect(originalContent(start)).toBeUndefined()
    expect(originalContent(input)).toBe(input)
    expect(readBlockTag(input)).toBeUndefined()
    expect(JSON.parse(canonicalRawMessage(event(input), input))).toMatchObject({ source: { kind: 'user' }, content: input.content })
    expect(JSON.stringify(input)).toBe(before)
  })

  it.each([undefined, null, 'user', {}, { kind: 'user' }])('rejects an embedded source field %j', inputSource => {
    const start = createBlockStart(1, hash)
    const damaged = { ...start, source: { ...start.source, inputSource } } as unknown as Message
    expect(() => readBlockTag(damaged)).toThrow('must be standalone')
    expect(() => canonicalRawMessage(event(user('fixture')), damaged)).toThrow('must be standalone')
  })

  it.each([[], [{ type: 'text', text: 'body without prefix' }],
    [{ type: 'text', text: '<shutter_block_start:1|different|raw>' }],
    [...createBlockStart(1, hash).content, { type: 'text', text: 'hidden body' }],
  ].map(content => ({ content })))('rejects altered or additional tag content %#', ({ content }) => {
    expect(() => readBlockTag({ ...createBlockStart(1, hash), content } as Message)).toThrow('invalid Shutter tag content')
  })

  it.each([0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid tag number %s', number => {
    expect(() => createBlockStart(number, hash)).toThrow()
  })
  it.each(['', hash.slice(0, 8), `${hash}=`, 'x'.repeat(43), '+'.repeat(43)])('rejects malformed full hash %#', value => {
    expect(() => createBlockStart(1, value)).toThrow('invalid Shutter tag')
  })
  it.each([undefined, NaN, -0, Infinity, 1n, new Date(), new Array(1)])('rejects content JSON would lose or rewrite %#', value => {
    const raw = event(user('fixture'))
    expect(() => canonicalRawMessage(raw, { ...raw.data, content: [value] } as unknown as Message)).toThrow()
  })
  it('rejects cycles but accepts shared immutable JSON subtrees', () => {
    const raw = event(user('fixture'))
    const shared = { type: 'text', text: 'x' }
    expect(canonicalRawMessage(raw, { ...raw.data, content: [shared, shared] } as Message)).toContain('"text":"x"')
    const cycle: Record<string, unknown> = {}; cycle.self = cycle
    expect(() => canonicalRawMessage(raw, { ...raw.data, content: [cycle] } as unknown as Message)).toThrow('acyclic JSON')
  })
})
