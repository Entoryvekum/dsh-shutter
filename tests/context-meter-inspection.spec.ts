import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createDeveloperMessage, createToolResultMessage, createUserMessage, offloadedImageText, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImageBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { ContextMeter, CONTEXT_METER_SIGNATURE } from '../src/measurement/context-meter.js'
import type { MeterContext, MeterInspection } from '../src/measurement/context-meter.js'
import { referenceInput } from './meter-reference.js'

const options = nativeArtifacts.meter
const tool: ToolSchema = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const source = { provider: 'route', model: 'model', replayState: {} }
const user = (text: string): RequestMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const context = (...messages: RequestMessage[]): MeterContext => ({ messages, tools: [] })
const simple = (text = '11'): MeterInspection => ({
  inputs: [{ id: 'I', context: context(user(text)), blocks: [] }], comparisons: [{ id: 'self', left: 'I', right: 'I' }],
})
const image = (id: string): ImageBlock => ({ type: 'image', attachment: {
  attachmentId: `sha256:${id.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
  mediaType: 'image/png', bytes: 123, width: 320, height: 240,
} })

async function controlled(inspectReply?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-inspection-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pid = join(directory, 'pid')
  await writeMeterScript(executablePath)

  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pid, '0')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', log, permit, pid, inspectReply }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return {
    meter,
    async inputs(): Promise<unknown[]> { const text = await readFile(log, 'utf8'); return text.trim() === '' ? [] : text.trim().split('\n').map(line => JSON.parse(line) as unknown) },
    async allow(value: number) { await writeFile(permit, String(value)) },
    async dispose() { try { await meter.dispose() } finally { await rm(directory, { recursive: true, force: true }) } },
  }
}
const outcome = <T>(promise: Promise<T>) => promise.then(value => value, error => error as unknown)

describe('complete native inspection through the real FIFO', () => {
  it('uses the initialization signature in the actual full-recipe fingerprint for context and empty prefix', async () => {
    const meter = new ContextMeter(options)
    try {
      const result = await meter.inspect({ inputs: [
        { id: 'context', context: { messages: [user('hello 你好')], tools: [], reasoningEffort: 'none' }, blocks: [] },
        { id: 'prefix', prefix: { messages: [], tools: [], reasoningEffort: 'none' }, blocks: [] },
      ], comparisons: [] })
      const prompts = ['<｜begin▁of▁sentence｜><｜User｜>hello 你好<｜Assistant｜></think>',
        '<｜begin▁of▁sentence｜><｜Assistant｜></think>']
      for (const [index, text] of prompts.entries()) {
        // Independently specified recipe wrappers and UTF-8 special ranges enter the existing
        // raw BLAKE3 operation. A drift in the exported domain OR native domain changes the
        // result; no new native query/test entry or a second hash implementation is needed.
        const ranges = referenceInput(text).special_ranges.map(range => [range.start, range.end])
        const expected = await meter.hash([JSON.stringify([CONTEXT_METER_SIGNATURE, text, ranges, []])])
        expect(result.inputs[index]!.inputHash).toBe(expected)
        expect(result.inputs[index]!.inputTokens).toBeGreaterThan(0)
      }
    } finally { await meter.dispose() }
  })

  it('shares an encoding across segmentations while retaining each block cover and cross-BPE overlap', async () => {
    const meter = new ContextMeter(options)
    try {
      const a = '你好😀<shutter_block_start:copied>\n', b = 'é'
      const result = await meter.inspect({ inputs: [
        { id: 'split', context: context(user(a), user(b)), blocks: [{ id: 'a', messageIndices: [0] }, { id: 'b', messageIndices: [1] }, { id: 'hidden', messageIndices: [] }] },
        { id: 'whole', context: context(user(`${a}\n\n${b}`)), blocks: [{ id: 'whole', messageIndices: [0] }] },
        { id: 'same-split', context: context(user(a), user(b)), blocks: [{ id: 'all', messageIndices: [0, 1] }] },
      ], comparisons: [{ id: 'same', left: 'split', right: 'whole' }] })
      const [split, whole] = result.inputs
      expect(split!.inputHash).toBe(whole!.inputHash)
      expect(result.inputs[2]!.inputHash).toBe(split!.inputHash)
      expect(result.inputs[2]!.blocks[0]).toEqual({ ...whole!.blocks[0]!, id: 'all' })
      expect(split!.inputHash).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(split!.blocks[0]!.end!).toBeGreaterThan(split!.blocks[1]!.start!)
      expect(whole!.blocks[0]!.start).toBe(split!.blocks[0]!.start)
      expect(whole!.blocks[0]!.end).toBe(split!.blocks[1]!.end)
      expect(split!.blocks[2]).toEqual({ id: 'hidden', ranges: [], start: null, end: null })
      expect(result.comparisons[0]).toMatchObject({ firstDifferenceTokens: split!.inputTokens, sharedPrefixTokens: split!.inputTokens, leftIsPrefix: true, rightIsPrefix: true })
      expect(Object.isFrozen(result.inputs[0]!.blocks[0]!.ranges)).toBe(true)
    } finally { await meter.dispose() }
  })

  it('keeps duplicate object positions and filtered/developer-copy positions without mutating input messages', async () => {
    const meter = new ContextMeter(options)
    try {
      const repeated = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'repeated' }] })
      const removed = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-removal', toolName: 'read' }] })
      const added = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'read' }, { type: 'text', text: 'retained developer' }] })
      const messages = [repeated, removed, repeated, added, repeated]
      const before = JSON.stringify(messages), keys = messages.map(message => Reflect.ownKeys(message))
      const captured: MeterContext = { messages, tools: [tool], toolHistory: { tools: [tool], updates: [
        { messageId: removed.id, additions: [] },
        { messageId: added.id, additions: [tool] },
      ] } }
      const result = await meter.inspect({ inputs: [{ id: 'I', context: captured, blocks: messages.map((_, i) => ({ id: String(i), messageIndices: [i] })) }], comparisons: [] })
      const blocks = result.inputs[0]!.blocks
      expect(blocks[1]).toEqual({ id: '1', ranges: [], start: null, end: null })
      expect(blocks[0]!.start!).toBeLessThan(blocks[2]!.start!)
      expect(blocks[2]!.start!).toBeLessThan(blocks[3]!.start!)
      expect(blocks[3]!.start!).toBeLessThan(blocks[4]!.start!)
      expect(JSON.stringify(messages)).toBe(before)
      expect(messages.map(message => Reflect.ownKeys(message))).toEqual(keys)
    } finally { await meter.dispose() }
  })

  it.each([false, true])('carries image identities through native/recipe sorting, including an interleaved result group (%s)', async interleaved => {
    const meter = new ContextMeter(options)
    try {
      const a = ToolCallId('a'), b = ToolCallId('b')
      const messages = [user('q'), createAssistantMessage({ source, content: [
        { type: 'tool-call', id: b, name: 'read', arguments: '{}' }, { type: 'tool-call', id: a, name: 'read', arguments: '{}' },
      ] }), createToolResultMessage({ callId: b, isError: false, content: [image('b')] }),
      ...(interleaved ? [user('interleaved')] : []), createToolResultMessage({ callId: a, isError: false, content: [image('a')] })]
      const changed = [...messages.slice(0, -1), createToolResultMessage({ callId: a, isError: false, content: [image('c')] })]
      const result = await meter.inspect({ inputs: [
        { id: 'I', context: context(...messages), blocks: [{ id: 'b', messageIndices: [2] }, { id: 'a', messageIndices: [messages.length - 1] }] },
        { id: 'plan', context: context(...changed), blocks: [] },
      ], comparisons: [{ id: 'p', left: 'I', right: 'plan' }] })
      const [actual, plan] = result.inputs
      expect(actual!.blocks[1]!.start!).toBeLessThan(actual!.blocks[0]!.start!)
      expect(actual!.inputTokens).toBe(plan!.inputTokens)
      expect(actual!.inputHash).not.toBe(plan!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeGreaterThan(actual!.blocks[1]!.start!)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeLessThan(actual!.blocks[1]!.end!)
      expect(result.comparisons[0]!.leftIsPrefix).toBe(false)
      expect(await meter.countRequest(context(...messages))).toBe(actual!.inputTokens)
    } finally { await meter.dispose() }
  })

  it('separates filtered reasoning provenance from visible text and actual plan first difference', async () => {
    const meter = new ContextMeter(options)
    try {
      const hiddenReasoning = createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'never rendered reasoning' }] })
      const visible = createAssistantMessage({ source, content: [{ type: 'text', text: 'visible answer' }] })
      const result = await meter.inspect({ inputs: [
        { id: 'I', context: context(user('q'), hiddenReasoning, visible), blocks: [{ id: 'reasoning', messageIndices: [1] }, { id: 'visible', messageIndices: [2] }] },
        { id: 'plan', context: context(user('q'), hiddenReasoning, createAssistantMessage({ source, content: [{ type: 'text', text: 'changed answer' }] })), blocks: [] },
      ], comparisons: [{ id: 'p', left: 'I', right: 'plan' }] })
      const [reasoning, text] = result.inputs[0]!.blocks
      expect(reasoning!.ranges.length).toBe(2) // Real head/tail, no copied hidden reasoning.
      expect(text!.ranges.length).toBe(1)
      expect(reasoning!.ranges[0]!.end).toBeLessThanOrEqual(text!.start!)
      expect(text!.end!).toBeLessThanOrEqual(reasoning!.ranges[1]!.start)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeGreaterThanOrEqual(text!.start!)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeLessThan(text!.end!)
    } finally { await meter.dispose() }
  })

  it('compares one actual B to independent billing M and hot A in the same fixed batch', async () => {
    const meter = new ContextMeter(options)
    try {
      const a: MeterContext = { messages: [user('q')], tools: [tool] }
      const b: MeterContext = { messages: [user('q'), createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'reason' }, { type: 'text', text: 'answer' }] }), user('next')], tools: [tool] }
      const result = await meter.inspect({ inputs: [
        { id: 'M', context: context(user('maintenance')), blocks: [] }, { id: 'A', context: a, blocks: [] }, { id: 'B', context: b, blocks: [] },
      ], comparisons: [{ id: 'billing', left: 'M', right: 'B' }, { id: 'hot', left: 'A', right: 'B' }, { id: 'plan-prefix', left: 'B', right: 'A' }] })
      expect(result.inputs).toHaveLength(3)
      expect(result.comparisons[1]).toMatchObject({ leftIsPrefix: true, sharedPrefixTokens: result.inputs[1]!.inputTokens })
      expect(result.comparisons[0]!.sharedPrefixTokens).toBeLessThan(result.comparisons[1]!.sharedPrefixTokens)
      expect(result.comparisons[2]).toMatchObject({ rightIsPrefix: true, leftIsPrefix: false, firstDifferenceTokens: result.inputs[1]!.inputTokens })
      const saved = JSON.stringify(result)
      await meter.inspect(simple('later unrelated reference'))
      expect(JSON.stringify(result)).toBe(saved) // Old narrow evidence is not rebound.
    } finally { await meter.dispose() }
  })

  it('keeps independent prefix length, block coverage and actual middle-plan p distinct', async () => {
    const meter = new ContextMeter(options)
    try {
      const unchanged = 'unchanged words '.repeat(12)
      const result = await meter.inspect({ inputs: [
        { id: 'I', context: context(user('first'), user(`${unchanged}long middle tail`)), blocks: [{ id: 'second', messageIndices: [1] }] },
        { id: 'plan', context: context(user('first'), user(`${unchanged}short`)), blocks: [] },
        { id: 'independent-prefix', context: context(user('first')), blocks: [] },
      ], comparisons: [{ id: 'p', left: 'I', right: 'plan' }] })
      const start = result.inputs[0]!.blocks[0]!.start!, prefix = result.inputs[2]!.inputTokens
      const p = result.comparisons[0]!.firstDifferenceTokens
      expect(start).not.toBe(prefix)
      expect(p).toBeGreaterThan(prefix)
      expect(p).toBeGreaterThan(start)
      expect(result.inputs[0]!.inputTokens - result.inputs[1]!.inputTokens).toBeGreaterThan(0)
    } finally { await meter.dispose() }
  })

  it('meters an offloaded image as its exact fixed text and never as a visual slot', async () => {
    const access = { readonlyPath: '/immutable/图片.png' }, resolve = vi.fn(() => access)
    const meter = new ContextMeter(options, undefined, resolve)
    try {
      const block = { ...image('a'), offloaded: true as const }
      const text = offloadedImageText(block.attachment, access)
      const result = await meter.inspect({ inputs: [
        { id: 'offloaded', context: context({ role: 'user', content: [block] }), blocks: [] },
        { id: 'text', context: context(user(text)), blocks: [] },
      ], comparisons: [{ id: 'equal', left: 'offloaded', right: 'text' }] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
      expect(resolve).toHaveBeenCalledTimes(1)
    } finally { await meter.dispose() }
  })
})

describe('inspection protocol ownership and errors', () => {
  it('drops queued cancellation and shares count/hash admission without sending the omitted inspection', async () => {
    const fixture = await controlled()
    try {
      const first = fixture.meter.countRequest(context(user('11'))), abort = new AbortController()
      const omitted = outcome(fixture.meter.inspect(simple(), abort.signal)), last = fixture.meter.hash(['hash'])
      abort.abort('omit')
      expect(await omitted).toBe('omit')
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1); expect(await first).toBe(11)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      expect((await fixture.inputs())[1]).toMatchObject({ op: 'blake3' })
      await fixture.allow(2); await last
    } finally { await fixture.dispose() }
  })

  it('freezes queued metadata and keeps a cancelled sent inspection slot until its reply', async () => {
    const fixture = await controlled()
    try {
      const request = structuredClone(simple()), abort = new AbortController()
      const cancelled = outcome(fixture.meter.inspect(request, abort.signal)), next = fixture.meter.countRequest(context(user('22')))
      ;(request.inputs[0]!.context!.messages[0]!.content[0] as { text: string }).text = 'changed after capture'
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      expect((await fixture.inputs())[0]).toMatchObject({ op: 'inspect', inputs: [{ context: { input: [{ content: [{ text: '11' }] }] }, messageIndices: [0], messageCount: 1 }] })
      abort.abort('stop waiting'); expect(await cancelled).toBe('stop waiting')
      expect(await fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2); expect(await next).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('latches a malformed late comparison after sent cancellation and publishes no partial batch', async () => {
    const fixture = await controlled({ inputs: [{ id: 'I', inputHash: '00'.repeat(32), inputTokens: 11, blocks: [] }],
      comparisons: [{ id: 'self', sharedPrefixTokens: 11, firstDifferenceTokens: 12, leftIsPrefix: true, rightIsPrefix: true }] })
    try {
      const abort = new AbortController(), publish = vi.fn()
      const cancelled = outcome(fixture.meter.inspect(simple(), abort.signal).then(value => { publish(value); return value }))
      const count = outcome(fixture.meter.countRequest(context(user('22')))), hash = outcome(fixture.meter.hash(['later']))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      abort.abort('stop'); expect(await cancelled).toBe('stop')
      await fixture.allow(1)
      const error = await count
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('invalid context meter reply')
      expect(await hash).toBe(error)
      expect(await outcome(fixture.meter.inspect(simple()))).toBe(error)
      expect(publish).not.toHaveBeenCalled()
      expect(await fixture.inputs()).toHaveLength(1)
    } finally { await fixture.dispose() }
  })

  it('rejects external selection errors before sending without poisoning a healthy process', async () => {
    const fixture = await controlled()
    try {
      const invalid = simple()
      await expect(fixture.meter.inspect({ ...invalid, inputs: [invalid.inputs[0]!, invalid.inputs[0]!] })).rejects.toThrow('repeated input')
      await expect(fixture.meter.inspect({ ...invalid, inputs: [{ ...invalid.inputs[0]!, blocks: [{ id: 'a', messageIndices: [1] }] }] })).rejects.toThrow('membership')
      expect(await fixture.inputs()).toHaveLength(0)
      const valid = fixture.meter.inspect(simple())
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1); expect((await valid).inputs[0]!.inputTokens).toBe(11)
    } finally { await fixture.dispose() }
  })

  it.each([
    { inputHash: null, ranges: [], start: null, end: null },
    { inputHash: '00'.repeat(32), ranges: [{ start: 5, end: 12 }], start: 5, end: 12 },
    { inputHash: '00'.repeat(32), ranges: [{ start: 5, end: 5 }], start: 5, end: 5 },
  ])('does not publish a good first input when the second batch input is malformed %j', async bad => {
    const fixture = await controlled({ inputs: [
      { id: 'I', inputHash: '00'.repeat(32), inputTokens: 11, blocks: [] },
      { id: 'J', inputHash: bad.inputHash, inputTokens: 11, blocks: [{ id: 'b', ranges: bad.ranges, start: bad.start, end: bad.end }] },
    ], comparisons: [] })
    try {
      const publish = vi.fn()
      const result = outcome(fixture.meter.inspect({ inputs: [simple().inputs[0]!, { id: 'J', context: context(user('second')), blocks: [{ id: 'b', messageIndices: [0] }] }], comparisons: [] }).then(value => { publish(value); return value }))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      expect(await result).toBeInstanceOf(Error)
      expect(publish).not.toHaveBeenCalled()
      expect(await outcome(fixture.meter.hash(['after invalid batch']))).toBe(await result)
    } finally { await fixture.dispose() }
  })
})
