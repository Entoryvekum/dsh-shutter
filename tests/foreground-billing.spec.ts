import { testSession } from './test-session.js'
import { describe, expect, it } from 'vitest'
import { AssistantStreamAccumulator, createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { hasForegroundBillingEvidence, readBillingRoute, readForegroundUsage } from '../src/call/foreground-billing.js'

const failure = { code: 'network', message: 'connection lost' }
function settlement(chunks: StreamChunk[], kind: 'assistant/message' | 'assistant/attempt' = 'assistant/attempt') {
  const accumulator = new AssistantStreamAccumulator()
  chunks.forEach((chunk, i) => accumulator.push({ time: 100 + i, chunk }))
  const session = testSession(SessionId('billing'))
  const stream = [...accumulator.snapshot()]
  return kind === 'assistant/attempt' ? session.append(kind, { turn: 1, step: 1, stream })
    : session.append(kind, { turn: 1, step: 1, stream, message: createAssistantMessage({
      source: { provider: 'test', model: 'test' }, content: [],
    }) }, { surfaceOp: 'append' })
}

describe('foreground billing evidence from durable settlements', () => {
  it('keeps provider and model together for messages and attempts', () => {
    const message = settlement([], 'assistant/message')
    expect(readBillingRoute(message, undefined)).toEqual({ provider: 'test', model: 'test' })
    expect(readBillingRoute(settlement([]), { provider: 'fallback', model: 'shared' })).toEqual({ provider: 'fallback', model: 'shared' })
  })
  it.each(['stop', 'tool-calls', 'max-tokens'] as const)('counts a complete %s reply even without output or usage', kind => {
    expect(hasForegroundBillingEvidence(settlement([{ type: 'finish', reason: { kind } }], 'assistant/message'))).toBe(true)
  })
  it.each(['error', 'aborted'] as const)('does not charge an otherwise empty %s finish or empty block-start', kind => {
    const finish: StreamChunk = { type: 'finish', reason: { kind, failure } }
    expect(hasForegroundBillingEvidence(settlement([finish]))).toBe(false)
    expect(hasForegroundBillingEvidence(settlement([{ type: 'block-start', index: 0, blockType: 'text' }, finish]))).toBe(false)
  })
  it.each<StreamChunk>([
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId('call'), name: 'inspect', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId('call'), argumentsDelta: '{' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'delivered' } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 0 } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 200 } },
  ])('counts provider evidence despite subsequent failure: %j', chunk => {
    expect(hasForegroundBillingEvidence(settlement([chunk, { type: 'finish', reason: { kind: 'error', failure } }]))).toBe(true)
  })
  it.each<StreamChunk>([
    { type: 'text-delta', index: 0, text: '' },
    { type: 'reasoning-delta', index: 0, text: '' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId('call'), argumentsDelta: '' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
  ])('empty placeholders alone are not response evidence: %j', chunk => {
    expect(hasForegroundBillingEvidence(settlement([chunk]))).toBe(false)
  })
  it('does not mutate or multiply a compact multi-chunk stream with repeated usage', () => {
    const event = settlement([
      { type: 'text-delta', index: 0, text: 'one' }, { type: 'text-delta', index: 0, text: 'two' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const before = JSON.stringify(event)
    expect(hasForegroundBillingEvidence(event)).toBe(true)
    expect(JSON.stringify(event)).toBe(before)
    expect(hasForegroundBillingEvidence(settlement([]))).toBe(false)
  })
  it('initial zero usage followed by a synthetic error is not billing evidence', () => {
    expect(hasForegroundBillingEvidence(settlement([
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
      { type: 'finish', reason: { kind: 'error', failure } },
    ]))).toBe(false)
  })
  it('refuses non-settlements and corrupted packed streams rather than ignoring them', () => {
    const session = testSession(SessionId('billing'))
    const event = session.append('request/header', { reason: 'initial', header: { config: { provider: 'x', model: 'x' } } })
    expect(() => hasForegroundBillingEvidence(event)).toThrow('settlement')
    const bad = settlement([])
    const corrupted = { ...bad, data: { ...bad.data, stream: [{ type: 'text-chunks', time0: 10, index: 0, dt: [0], texts: [] }] } }
    expect(() => hasForegroundBillingEvidence(corrupted as typeof bad)).toThrow()
  })
})

describe('final usage snapshot for quality pricing', () => {
  it('uses the last cumulative snapshot rather than adding snapshots or inventing missing accounting', () => {
    const event = settlement([
      { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 2 } },
      { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 7, reasoningTokens: 4 } },
    ])
    const before = JSON.stringify(event)
    expect(readForegroundUsage(event)).toEqual({ inputTokens: 100, cacheReadTokens: 50, outputTokens: 7, reasoningTokens: 4 })
    expect(JSON.stringify(event)).toBe(before)
    expect(readForegroundUsage(settlement([]))).toBeUndefined()
  })
  it('prefers the assembled message usage and preserves disjoint cache counts larger than uncached input', () => {
    const event = settlement([{ type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }], 'assistant/message')
    if (event.type !== 'assistant/message') throw new Error('Message fixture required')
    expect(readForegroundUsage({ ...event, data: { ...event.data, usage: { inputTokens: 20, cacheReadTokens: 10, outputTokens: 5 } } }))
      .toEqual({ inputTokens: 20, cacheReadTokens: 10, outputTokens: 5 })
    const usage = { inputTokens: 964, cacheReadTokens: 6784, outputTokens: 31581, totalTokens: 39329 }
    expect(readForegroundUsage(settlement([{ type: 'usage', usage }]))).toEqual(usage)
    expect(() => readForegroundUsage(settlement([{ type: 'usage', usage: { inputTokens: -1, outputTokens: 0 } }]))).toThrow()
  })
})

describe('original settlement model route', () => {
  it('uses the assistant source despite a newer session route and leaves the event immutable', () => {
    const event = settlement([{ type: 'finish', reason: { kind: 'stop' } }], 'assistant/message')
    const before = JSON.stringify(event)
    expect(readBillingRoute(event, { provider: 'new-provider', model: 'other' }).model).toBe('test')
    expect(readBillingRoute(event, undefined).model).toBe('test')
    expect(JSON.stringify(event)).toBe(before)
  })
  it('attempts use the actual request/context route', () => {
    expect(readBillingRoute(settlement([]), { provider: 'actual-provider', model: 'actual' }).model).toBe('actual')
  })
  it.each([undefined, '', 1, null])('refuses an attempt without a valid actual route: %s', model => {
    expect(() => readBillingRoute(settlement([]), model===undefined ? undefined : { provider: 'actual-provider', model: model as string })).toThrow('actual model')
  })
  it('refuses a missing assistant source model rather than substituting the current route', () => {
    const event = settlement([], 'assistant/message')
    if (event.type !== 'assistant/message') throw new Error('Expected a message fixture')
    const corrupted = { ...event, data: { ...event.data, message: { ...event.data.message, source: { provider: 'test' } } } }
    expect(() => readBillingRoute(corrupted as typeof event, { provider: 'other-provider', model: 'other' })).toThrow('actual model')
  })
  it('rejects non-settlement pointers', () => {
    const session = testSession(SessionId('price-route'))
    const event = session.append('request/context', { provider: 'test', model: 'test' })
    expect(() => readBillingRoute(event, { provider: 'test', model: 'test' })).toThrow('settlement')
  })
})
