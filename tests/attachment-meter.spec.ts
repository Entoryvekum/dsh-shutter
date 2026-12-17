import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createAssistantMessage, createToolResultMessage, createUserMessage, fileHandleText, offloadedImageText, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ImageBlock, Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { ContextMeter, toMeterInput } from '../src/measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { fixedOriginalHistoryFixture } from './fixed-original-history-fixture.js'
import { referenceInput } from './meter-reference.js'

const artifacts = nativeArtifacts.meter
const signal = new AbortController().signal
const source = { provider: 'attachment-test', model: 'fixed' }

/** Immutable reference fixture only; no attachment bytes or production storage writes. */
const file = (name = '证据.txt'): FileBlock => ({ type: 'file', attachment: {
  attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'], name, bytes: 123,
} })

/** Geometry-only reference fixture. No pixels, decoding, network or durable writes. */
const image = (width = 640, height = 480): ImageBlock => ({ type: 'image', attachment: {
  attachmentId: `sha256:${createHash('sha256').update(`${width}x${height}`).digest('hex')}` as ImageBlock['attachment']['attachmentId'],
  width, height, mediaType: 'image/png', bytes: 123, name: '证据.png',
} })

/** Independent tokenizer of a literal expected wrapper, without the production converter. */
function rawCount(text: string): number {
  const counted = spawnSync(nativeArtifacts.textReferenceExecutable, [artifacts.tokenizerPath], {
    input: JSON.stringify(referenceInput(text)) + '\n', encoding: 'utf8', timeout: 5000,
  })
  expect(counted.error).toBeUndefined(); expect(counted.status, counted.stderr).toBe(0)
  return JSON.parse(counted.stdout).tokens
}

describe('DSH file content metering', () => {
  it.each([undefined, '/readonly/证据.txt'])('counts the exact DSH handle in order with ordinary text (path %s)', async path => {
    const resolve = vi.fn((ref: FileBlock['attachment']) => fileHandleText(ref, path))
    const meter = new ContextMeter(artifacts, resolve)
    try {
      const first = file(), second = file('other.pdf')
      const messages: RequestMessage[] = [{ role: 'user', content: [
        { type: 'text', text: 'before' }, first, { type: 'text', text: 'between' }, second, { type: 'text', text: 'after' },
      ] }]
      const before = JSON.stringify(messages)
      const expected: RequestMessage[] = [{ role: 'user', content: [
        { type: 'text', text: 'before' }, { type: 'text', text: fileHandleText(first.attachment, path) },
        { type: 'text', text: 'between' }, { type: 'text', text: fileHandleText(second.attachment, path) },
        { type: 'text', text: 'after' },
      ] }]
      expect(await meter.countRange(messages)).toBe(await meter.countRange(expected))
      const tools = [{ name: 'read', description: 'read the saved path', parameters: { type: 'object' } }]
      expect(await meter.countRequest({ messages, tools })).toBe(await meter.countRequest({ messages: expected, tools }))
      expect(resolve.mock.calls.map(([ref]) => ref.name)).toEqual(['证据.txt', 'other.pdf', '证据.txt', 'other.pdf'])
      expect(JSON.stringify(messages)).toBe(before)
    } finally { await meter.dispose() }
  })

  it('fails a missing resolver or its error without poisoning the shared process', async () => {
    const messages: RequestMessage[] = [{ role: 'user', content: [file()] }]
    expect(() => toMeterInput({ messages, tools: [] })).toThrow('fileRequestText')
    const cause = new Error('attachment reference cannot be resolved')
    const meter = new ContextMeter(artifacts, () => { throw cause })
    try {
      await expect(meter.countRange(messages)).rejects.toBe(cause)
      expect(await meter.countRange([{ role: 'user', content: [{ type: 'text', text: 'still works' }] }])).toBeGreaterThan(0)
    } finally { await meter.dispose() }
  })

  it('keeps incremental and replayed file histories equal to the full-history oracle', async () => {
    const meter = new ContextMeter(artifacts, ref => fileHandleText(ref, `/readonly/${ref.name}`))
    try {
      const historySource = fixedOriginalHistoryFixture()
      const history: Message[] = []
      for (let i = 0; i < 15; i++) {
        const user = createUserMessage({ source: { kind: 'user' }, content: [file(`document-${i}.txt`), { type: 'text', text: `input ${i}` }] })
        historySource.append(user); history.push(user)
        const assistant = createAssistantMessage({ source, content: [{ type: 'text', text: `answer ${i}` }] })
        historySource.append(assistant); history.push(assistant)
        const input = historySource.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
        const reading = await operation; await operation.actual
        expect(reading.tokens).toBe(await meter.countRange(history))
        historySource.accept(input, reading)
      }
      // Reconstruct a new fixed source at each original cut after all later messages exist.
      // This protects the renderer/replay oracle; JSONL/SQL reopening has separate public tests.
      const replay = fixedOriginalHistoryFixture()
      for (const [index, message] of history.entries()) {
        replay.append(message)
        const input = replay.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
        const reading = await operation; await operation.actual
        expect(reading.tokens).toBe(await meter.countRange(history.slice(0, index + 1)))
        replay.accept(input, reading)
      }
    } finally { await meter.dispose() }
  })

})

describe('fixed DeepSeek image metering', () => {

  // Formal fixtures derived from the five successful prefill comparisons on
  // test/deepseek-meter. Low-detail cases use their 512-long-edge input sizes;
  // the production metric consumes normalized dimensions, not a detail option.
  it.each([
    [100, 100, 192], [640, 480, 214], [1920, 1080, 976], [512, 384, 202], [512, 288, 200],
  ])('preserves the recorded API-aligned input count for %ix%i: %i', async (width, height, expected) => {
    const meter = new ContextMeter(artifacts)
    try {
      expect(await meter.countRequest({ tools: [], reasoningEffort: 'none', messages: [{ role: 'user', content: [
        { type: 'text', text: 'Describe this image.' }, image(width, height),
      ] }] })).toBe(expected)
    } finally { await meter.dispose() }
  })

  it.each([
    [1, 1, 184], [40, 50, 197], [50, 40, 194], [2, 165, 356], [165, 2, 240],
    [158, 10000, 762], [10000, 158, 962], [8192, 8192, 994], [3024, 4032, 1010],
  ])('uses the official fixed geometry fixture for %ix%i: %i visual tokens', async (width, height, expected) => {
    const meter = new ContextMeter(artifacts)
    try {
      expect(await meter.countRange([{ role: 'user', content: [image(width, height)] }])).toBe(1 + expected)
    } finally { await meter.dispose() }
  })

  it('retains mixed text/image order and subtracts each placeholder exactly once', async () => {
    const meter = new ContextMeter(artifacts)
    try {
      const messages: RequestMessage[] = [{ role: 'user', content: [
        { type: 'text', text: 'before' }, image(), { type: 'text', text: '中间' }, image(100, 100), { type: 'text', text: 'after' }, image(),
      ] }]
      const before = JSON.stringify(messages)
      const literal = '<｜User｜>before\n\n<｜image｜>\n\n中间\n\n<｜image｜>\n\nafter\n\n<｜image｜>'
      expect(await meter.countRange(messages)).toBe(rawCount(literal) + 206 - 1 + 184 - 1 + 206 - 1)
      expect(JSON.stringify(messages)).toBe(before)
    } finally { await meter.dispose() }
  })

  it('counts images in standalone, partial and reversed tool results with the same call ordering', async () => {
    const meter = new ContextMeter(artifacts)
    try {
      const a = createToolResultMessage({ callId: ToolCallId('a'), isError: false, content: [image()] })
      const b = createToolResultMessage({ callId: ToolCallId('b'), isError: false, content: [image(100, 100)] })
      expect(await meter.countRange([a])).toBe(rawCount('<｜User｜><tool_result><｜image｜></tool_result>') + 206 - 1)
      const calls = createAssistantMessage({ source, content: ['b', 'a'].map(id => ({ type: 'tool-call', id: ToolCallId(id), name: 'inspect', arguments: '{}' })) })
      expect(await meter.countRange([calls, b, a])).toBe(await meter.countRange([calls, a, b]))
      expect(await meter.countRange([calls, a])).toBeGreaterThan(await meter.countRange([calls]))
    } finally { await meter.dispose() }
  })

  it('keeps rolling image-result counts exact while a call group crosses a later user boundary', async () => {
    const meter = new ContextMeter(artifacts)
    try {
      const historySource = fixedOriginalHistoryFixture()
      const history: Message[] = []
      const calls = createAssistantMessage({ source, content: ['b', 'a'].map(id => ({ type: 'tool-call', id: ToolCallId(id), name: 'inspect', arguments: '{}' })) })
      const messages = [createUserMessage({ source: { kind: 'user' }, content: [image()] }), calls,
        createToolResultMessage({ callId: ToolCallId('b'), isError: false, content: [image(100, 100)] }),
        createUserMessage({ source: { kind: 'user' }, content: [image(1920, 1080)] }),
        createToolResultMessage({ callId: ToolCallId('a'), isError: false, content: [image()] }),
        createAssistantMessage({ source, content: [{ type: 'text', text: 'both results received' }] }),
        createUserMessage({ source: { kind: 'user' }, content: [image(100, 100)] }),
      ]
      for (const message of messages) {
        historySource.append(message); history.push(message)
        const input = historySource.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
        const reading = await operation; await operation.actual
        expect(reading.tokens).toBe(await meter.countRange(history))
        historySource.accept(input, reading)
      }
    } finally { await meter.dispose() }
  })

  it.each([undefined, { readonlyPath: '/readonly/证据.png' }])('counts an offloaded image as the DSH placeholder only (access %j)', async access => {
    const meter = new ContextMeter(artifacts, undefined, () => access)
    try {
      const ref = image(), block: ImageBlock = { ...ref, offloaded: true }
      const actual = await meter.countRange([{ role: 'user', content: [block] }])
      expect(actual).toBe(await meter.countRange([{ role: 'user', content: [{ type: 'text', text: offloadedImageText(ref.attachment, access) }] }]))
      expect(actual).toBeLessThan(await meter.countRange([{ role: 'user', content: [ref] }]))
    } finally { await meter.dispose() }
  })

  it.each([0, -1, 1.5, NaN, Infinity, 0x100000000])('rejects invalid dimensions %s at both boundaries', async width => {
    const meter = new ContextMeter(artifacts)
    try {
      await expect(meter.countRange([{ role: 'user', content: [image(width, 480)] }])).rejects.toThrow('positive u32')
      expect(await meter.countRange([{ role: 'user', content: [image()] }])).toBe(207)
    } finally { await meter.dispose() }
    const native = spawnSync(artifacts.executablePath, ['--tokenizer', artifacts.tokenizerPath], {
      input: JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_image', width, height: 480, identity: 'invalid-dimensions-probe' }] }] }) + '\n',
      encoding: 'utf8', timeout: 5000,
    })
    expect(native.status).toBe(2); expect(native.stdout).toBe(''); expect(native.stderr).toContain('positive u32')
  })

  it.each([1, 3, 100])('preserves exact K1/K2 increments across mixed attachment histories, measuring every %i messages', async every => {
    const meter = new ContextMeter(artifacts, ref => fileHandleText(ref, undefined))
    try {
      const historySource = fixedOriginalHistoryFixture()
      const history: Message[] = []
      for (let i = 0; i < 24; i++) {
        const picture = image(i % 2 ? 100 : 1920, i % 2 ? 100 : 1080)
        const user = createUserMessage({ source: { kind: 'user' }, content: i % 3 === 0 ? [picture]
          : [{ ...picture, ...(i % 5 === 0 ? { offloaded: true as const } : {}) }, file(), { type: 'text', text: `消息 ${i}` }] })
        historySource.append(user); history.push(user)
        if (i % every === 0) {
          const input = historySource.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
          const reading = await operation; await operation.actual
          expect(reading.tokens).toBe(await meter.countRange(history))
          historySource.accept(input, reading)
        }
        const assistant = createAssistantMessage({ source, content: [{ type: 'text', text: `answer ${i}` }] })
        historySource.append(assistant); history.push(assistant)
        if (i % every === 0) {
          const input = historySource.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
          const reading = await operation; await operation.actual
          expect(reading.tokens).toBe(await meter.countRange(history))
          historySource.accept(input, reading)
        }
      }
      const operation = measureFixedOriginalHistory(historySource.capture(), meter, signal)
      expect((await operation).tokens).toBe(await meter.countRange(history)); await operation.actual
    } finally { await meter.dispose() }
  })
})
