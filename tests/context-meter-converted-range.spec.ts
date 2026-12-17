import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterItem } from '../src/measurement/types.js'

const options = nativeArtifacts.meter
const message = (text: string): MeterItem => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

/** Real Node pipe fixture. POSIX holds termination; Windows gates real close-proof delivery.
 * Complete input/config/permit traces stay in the suite directory. */
async function controlled(reply?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, 'converted-range-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pid = join(directory, 'pid')
  const terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pid, '0'), writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', reply, log, permit, pid, terminationPermit, terminationObserved }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, allow: (n: number) => writeFile(permit, String(n)), stopping: () => readFile(terminationObserved, 'utf8'),
    exit: () => writeFile(terminationPermit, 'exit'),
    async inputs(): Promise<unknown[]> { const text = (await readFile(log, 'utf8')).trim(); return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as unknown) },
    async dispose() { await writeFile(terminationPermit, 'exit'); await meter.dispose() } }
}

describe('already converted original-content ranges', () => {
  it('resolves attachments once, then measures the fixed conversion despite reentrancy and later mutation', async () => {
    const file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as FileBlock['attachment']['attachmentId'], name: 'fixed.txt', bytes: 12 } }
    const source = { role: 'user' as const, content: [file, { type: 'text' as const, text: 'fixed trailing 世界😀' }] }
    let resolutions = 0
    const meter = new ContextMeter(options, ref => {
      resolutions++
      Object.assign(file.attachment, { name: 'reentered.txt', bytes: 900 })
      Object.assign(source.content[1]!, { text: 'reentered tail' })
      return `file ${ref.name} (${ref.bytes} bytes)`
    }), oracle = new ContextMeter(options)
    try {
      const converted = meter.contentInput([structuredClone(source)]), before = structuredClone(converted)
      const count = meter.countConvertedRange(converted)
      if (converted[0]?.type !== 'message' || converted[0].content[0]?.type !== 'input_text') throw new Error('Fixture conversion changed')
      converted[0].content[0].text = 'mutated after FIFO admission'
      expect(await count).toBe(await oracle.countRange([{ role: 'user', content: [
        { type: 'text', text: 'file fixed.txt (12 bytes)' }, { type: 'text', text: 'fixed trailing 世界😀' },
      ] }]))
      await count.actual
      expect(resolutions).toBe(1)
      expect(file.attachment.name).toBe('reentered.txt')
      expect(await meter.countConvertedRange(before)).toBe(await oracle.countRange([{ role: 'user', content: [
        { type: 'text', text: 'file fixed.txt (12 bytes)' }, { type: 'text', text: 'fixed trailing 世界😀' },
      ] }]))
      expect(resolutions).toBe(1)
    } finally { await meter.dispose(); await oracle.dispose() }
  })

  it('preserves reasoning, partial pairs, reversed outputs and actual visual identities on the same renderer', async () => {
    const a = ToolCallId('converted-a'), b = ToolCallId('converted-b')
    const messages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'before\n\n世界😀' }] },
      createAssistantMessage({ source: { provider: 'fixed', model: 'fixed' }, content: [
        { type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'before calls' },
        { type: 'tool-call', id: b, name: 'read', arguments: '{"n":2}' }, { type: 'tool-call', id: a, name: 'read', arguments: '{"n":1}' },
      ] }), createToolResultMessage({ callId: a, isError: false, content: [{ type: 'image', attachment: {
        attachmentId: `sha256:${'b'.repeat(64)}` as FileBlock['attachment']['attachmentId'], width: 32, height: 64, mediaType: 'image/png', bytes: 100,
      } }] }), createToolResultMessage({ callId: b, isError: false, content: [{ type: 'text', text: 'second result' }] })]
    const meter = new ContextMeter(options)
    try {
      for (const end of [0, 1, 2, 3, 4]) {
        const prefix = messages.slice(0, end), converted = meter.contentInput(prefix)
        expect(await meter.countConvertedRange(converted)).toBe(await meter.countRange(prefix))
      }
    } finally { await meter.dispose() }
  })

  it('preserves opaque tool argument spelling and order when reusing an already converted range', async () => {
    const actor = await controlled(), argumentsText = '{ "zebra": {"last":1,"first":2}, "alpha": "世界😀" }'
    const call: MeterItem = { type: 'function_call', call_id: 'fixed-call', name: 'read', arguments: argumentsText }
    try {
      const operation = actor.meter.countConvertedRange([message('11'), call])
      await expect.poll(actor.inputs).toHaveLength(1)
      expect((await actor.inputs())[0]).toEqual({ input: [message('11'), call], tools: [], scope: 'content' })
      await actor.allow(1)
      expect(await operation).toBe(11)
      await operation.actual
    } finally { await actor.dispose() }
  })

  it('rejects malformed JSON/items before IO and leaves the shared native process usable', async () => {
    const actor = await controlled(), cyclic: unknown[] = []; cyclic.push(cyclic)
    const sparse = new Array<unknown>(1), symbols = Object.assign([message('11')], { [Symbol('extra')]: true })
    let getters = 0
    const accessor = Object.defineProperty({}, 'type', { enumerable: true, get() { getters++; return 'message' } })
    const call = { type: 'function_call', call_id: 'a', name: 'read', arguments: '{}' }
    const output = { type: 'function_call_output', call_id: 'a', output: [] }
    const invalid: unknown[] = [undefined, null, {}, sparse, symbols, cyclic, [accessor], [new Date()], [undefined],
      [{ ...message('11'), extra: true }], [{ type: 'message', role: 'invalid', content: [] }],
      [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '\ud800' }] }],
      [{ type: 'message', role: 'system', content: [{ type: 'input_image', width: 1, height: 1, identity: 'image' }] }],
      [{ type: 'message', role: 'user', content: [{ type: 'input_image', width: 0, height: 1, identity: 'image' }] }],
      [{ type: 'message', role: 'user', content: [{ type: 'input_image', width: 1, height: 1, identity: '' }] }],
      [{ type: 'message', role: 'user', content: [], tools: [] }],
      [{ type: 'reasoning', content: [{ type: 'input_text', text: 'wrong kind' }] }],
      [{ ...call, arguments: [] }], [{ ...call, arguments: '\ud800' }],
      [{ ...call, call_id: '' }], [call, call], [output, call], [output, output],
      [{ ...output, output: [{ type: 'output_text', text: 'wrong kind' }] }], [{ type: 'unexpected' }]]
    try {
      for (const value of invalid) {
        const operation = actor.meter.countConvertedRange(value as readonly MeterItem[])
        await expect(operation).rejects.toBeInstanceOf(Error)
        await operation.actual
      }
      expect(getters).toBe(0)
      expect(await actor.inputs()).toEqual([])
      const valid = actor.meter.countConvertedRange([message('11')])
      await expect.poll(actor.inputs).toHaveLength(1)
      await actor.allow(1)
      expect(await valid).toBe(11)
      await valid.actual
    } finally { await actor.dispose() }
  })

  it('shares the one FIFO, proves queued cancellation unissued and retains a sent cancelled slot', async () => {
    const actor = await controlled(), sentAbort = new AbortController(), queuedAbort = new AbortController()
    try {
      const sent = actor.meter.countConvertedRange([message('11')], sentAbort.signal), cancelled = outcome(sent), actual = pending(sent.actual)
      expect(Object.getOwnPropertyDescriptor(sent, 'actual')).toMatchObject({ writable: false, configurable: false })
      const range = actor.meter.countRange([{ role: 'user', content: [{ type: 'text', text: '22' }] }])
      const queued = actor.meter.countConvertedRange([message('33')], queuedAbort.signal), queuedResult = outcome(queued)
      const hash = actor.meter.hash(['next']), prefix = actor.meter.countPrefix({ messages: [], tools: [] })
      const inspected = actor.meter.inspect({ inputs: [{ id: 'I', context: { messages: [{ role: 'user', content: [{ type: 'text', text: '11' }] }], tools: [] }, blocks: [] }], comparisons: [] })
      await expect.poll(actor.inputs).toHaveLength(1)
      queuedAbort.abort('queued left'); expect(await queuedResult).toBe('queued left'); await queued.actual
      sentAbort.abort('sent left'); expect(await cancelled).toBe('sent left')
      expect(actual.settled).toBe(false)
      expect(await actor.inputs()).toHaveLength(1)
      await actor.allow(1); await sent.actual
      await expect.poll(actor.inputs).toHaveLength(2); await actor.allow(2); expect(await range).toBe(22)
      await expect.poll(actor.inputs).toHaveLength(3); await actor.allow(3); expect(await hash).toMatch(/^[A-Za-z0-9_-]{43}$/)
      await expect.poll(actor.inputs).toHaveLength(4); await actor.allow(4); expect(await prefix).toBe(3)
      await expect.poll(actor.inputs).toHaveLength(5); await actor.allow(5); expect((await inspected).inputs[0]!.inputTokens).toBe(11)
      const lines = await actor.inputs()
      expect(lines[0]).toEqual({ input: [message('11')], tools: [], scope: 'content' })
      expect(lines[1]).toMatchObject({ input: [{ content: [{ text: '22' }] }], scope: 'content' })
      expect(lines.slice(2)).toMatchObject([{ op: 'blake3' }, { op: 'prefix' }, { op: 'inspect' }])
      await Promise.all([range.actual, hash.actual, prefix.actual, inspected.actual])
    } finally { await actor.dispose() }
  })

  it('observes a malformed late reply only after the real native child closes', async () => {
    const actor = await controlled('{"tokens":-1}\n'), abort = new AbortController()
    try {
      const operation = actor.meter.countConvertedRange([message('11')], abort.signal), result = outcome(operation), actual = outcome(operation.actual)
      const exited = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      abort.abort('caller left'); expect(await result).toBe('caller left')
      await actor.allow(1)
      await expect.poll(actor.stopping).toBe('received')
      const future = actor.meter.hash(['unissued']), failure = await outcome(future)
      await future.actual
      expect(failure).toMatchObject({ message: 'invalid context meter reply' })
      expect(exited.settled).toBe(false)
      await actor.exit()
      expect(await actual).toBe(failure)
    } finally { await actor.dispose() }
  })

  it('proves already cancelled and disposed calls own no new native IO', async () => {
    const actor = await controlled(), abort = new AbortController()
    try {
      abort.abort('no issue')
      const cancelled = actor.meter.countConvertedRange([message('11')], abort.signal)
      await expect(cancelled).rejects.toBe('no issue'); await cancelled.actual
      expect(await actor.inputs()).toEqual([])
      await actor.dispose()
      const disposed = actor.meter.countConvertedRange([message('11')])
      await expect(disposed).rejects.toThrow('disposed'); await disposed.actual
      expect(await actor.inputs()).toEqual([])
    } finally { await actor.dispose() }
  })
})
