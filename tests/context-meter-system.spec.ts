import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDeveloperMessage, createSystemMessage, createUserMessage, projectToolUpdates } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ContextMeter, toMeterInput } from '../src/measurement/context-meter.js'
import type { MeterContext, MeterInspection } from '../src/measurement/context-meter.js'

const options = nativeArtifacts.meter
const tool: ToolSchema = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(options) })
afterAll(async () => { await meter.dispose() })

describe('actual system controls and independent raw content', () => {
  it.each([false, true])('uses the same complete axis for system prefix, empty plan and tools=%s', async withTools => {
    for (const reasoningEffort of ['none', 'high'] as const) {
      const system = 'one-shot 世界😀 system', controls = { tools: withTools ? [tool] : [], reasoningEffort }
      const message = user('real original message'), context = { ...controls, system, messages: [message] }
      const prefix = { ...controls, system, messages: [] }, inlineSystem = createSystemMessage(system)
      const result = await meter.inspect({ inputs: [
        { id: 'I', context, blocks: [{ id: 'body', messageIndices: [0] }] },
        { id: 'plan', prefix, blocks: [] },
        { id: 'oracle-I', context: { ...controls, messages: [inlineSystem, message] }, blocks: [{ id: 'body', messageIndices: [1] }] },
        { id: 'oracle-plan', prefix: { ...controls, messages: [inlineSystem] }, blocks: [] },
      ], comparisons: [{ id: 'p', left: 'I', right: 'plan' }, { id: 'oracle-p', left: 'oracle-I', right: 'oracle-plan' }] })
      const [actual, plan, oracle, oraclePlan] = result.inputs
      expect(actual!.inputHash).toBe(oracle!.inputHash)
      expect(actual!.inputTokens).toBe(oracle!.inputTokens)
      expect(actual!.blocks).toEqual(oracle!.blocks)
      expect(plan!.inputHash).toBe(oraclePlan!.inputHash)
      expect(plan!.inputTokens).toBe(await meter.countPrefix(prefix))
      expect(plan!.inputTokens).toBeGreaterThan(0)
      expect(actual!.inputTokens).toBe(await meter.countRequest(context))
      expect(result.comparisons[0]).toEqual({ ...result.comparisons[1]!, id: 'p' })
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeLessThan(plan!.inputTokens)
      expect(await meter.countRange([])).toBe(0)
      const rejected = meter.countRequest(prefix)
      await expect(rejected).rejects.toThrow('nonempty')
      await rejected.actual
    }
  })

  it('keeps original block indices and leaves the extra system source outside every block', async () => {
    const system = 'extra control prefix', first = createSystemMessage('original system text'), second = user('user body')
    const context: MeterContext = { system, messages: [first, second], tools: [tool] }
    const result = await meter.inspect({ inputs: [
      { id: 'actual', context, blocks: [{ id: 'first', messageIndices: [0] }, { id: 'second', messageIndices: [1] }] },
      { id: 'inline', context: { tools: [tool], messages: [createSystemMessage(system), first, second] }, blocks: [
        { id: 'control-as-message', messageIndices: [0] }, { id: 'first', messageIndices: [1] }, { id: 'second', messageIndices: [2] },
      ] },
      { id: 'changed', context: { ...context, system: 'different prefix' }, blocks: [] },
    ], comparisons: [{ id: 'same', left: 'actual', right: 'inline' }, { id: 'changed', left: 'actual', right: 'changed' }] })
    expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
    expect(result.inputs[0]!.blocks).toEqual(result.inputs[1]!.blocks.slice(1))
    expect(result.inputs[1]!.blocks[0]!.start!).toBeLessThan(result.inputs[0]!.blocks[0]!.start!)
    expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
    expect(result.comparisons[1]!.firstDifferenceTokens).toBeLessThan(result.inputs[0]!.blocks[0]!.start!)
    expect(result.inputs[2]!.inputHash).not.toBe(result.inputs[0]!.inputHash)
    expect(toMeterInput(context).input).toEqual(toMeterInput({ ...context, system: 'different prefix' }).input)
  })

  it('retains explicit empty system presence on wire without inventing a rendered message or permitting empty actual contexts', async () => {
    const prefix: MeterContext = { messages: [], tools: [], system: '' }
    const result = await meter.inspect({ inputs: [
      { id: 'empty-system', prefix, blocks: [] }, { id: 'absent-system', prefix: { messages: [], tools: [] }, blocks: [] },
    ], comparisons: [{ id: 'same', left: 'empty-system', right: 'absent-system' }] })
    expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
    expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
    expect(toMeterInput({ ...prefix, messages: [user('q')] })).toHaveProperty('instructions', '')
    const invalid = meter.inspect({ inputs: [{ id: 'actual', context: prefix, blocks: [] }], comparisons: [] })
    await expect(invalid).rejects.toThrow('nonempty'); await invalid.actual
    const content = toMeterInput({ ...prefix, system: 'one-shot must not age' }, 'content')
    expect(content).toEqual({ input: [], tools: [], scope: 'content' })
  })

  it('projects active-only and series from the same original positions, while raw aging keeps injected text', async () => {
    const added: ToolSchema = { name: 'write', description: 'Write', parameters: { type: 'object' } }
    const plain = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'raw injected text '.repeat(30) }] })
    const schema = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'write' }] })
    const mixed = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [
      { type: 'tool-addition', toolName: 'write' }, { type: 'text', text: 'raw mixed update text' },
    ] })
    const repeated = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'repeated object' }] })
    const messages = [repeated, plain, schema, mixed, repeated], tools = [tool, added]
    const history: ToolHistory = { tools: [tool], updates: [
      { messageId: plain.id, additions: [] }, { messageId: schema.id, additions: [added] }, { messageId: mixed.id, additions: [added] },
    ] }
    const active: MeterContext = { messages, tools, system: 'control' }, series = { ...active, toolHistory: history }
    const selections = messages.map((_, index) => ({ id: String(index), messageIndices: [index] }))
    const projected = projectToolUpdates(messages, tools, 'addition-only', history)
    const result = await meter.inspect({ inputs: [
      { id: 'active', context: active, blocks: selections },
      { id: 'active-prefix', prefix: active, blocks: selections },
      { id: 'active-oracle', context: { ...active, messages: [repeated, repeated] }, blocks: [{ id: '0', messageIndices: [0] }, { id: '4', messageIndices: [1] }] },
      { id: 'series', context: series, blocks: selections },
      { id: 'series-oracle', context: { ...series, messages: projected.messages }, blocks: [] },
      { id: 'series-prefix', prefix: series, blocks: selections },
      { id: 'empty-series', prefix: { ...series, messages: [] }, blocks: [] },
      { id: 'empty-active', prefix: { ...active, messages: [] }, blocks: [] },
    ], comparisons: [{ id: 'active', left: 'active', right: 'active-oracle' }, { id: 'series', left: 'series', right: 'series-oracle' }] })
    const [a, p, oracle, s] = result.inputs
    expect(a!.inputHash).toBe(p!.inputHash)
    expect(a!.inputHash).toBe(oracle!.inputHash)
    expect(a!.blocks.filter(block => block.start !== null)).toEqual(oracle!.blocks)
    expect(a!.blocks.slice(1, 4)).toEqual([1, 2, 3].map(index => ({ id: String(index), ranges: [], start: null, end: null })))
    expect(s!.inputHash).toBe(result.inputs[4]!.inputHash)
    expect(s!.inputHash).toBe(result.inputs[5]!.inputHash)
    expect(s!.blocks).toEqual(result.inputs[5]!.blocks)
    // An empty historical prefix has only baseline declarations. Later-added tools remain
    // outside it, even though the active-only view carries the current complete declarations.
    expect(result.inputs[6]!.inputHash).not.toBe(result.inputs[7]!.inputHash)
    expect(result.inputs[6]!.inputTokens).toBeLessThan(result.inputs[7]!.inputTokens)
    expect(result.inputs[6]!.inputTokens).toBe(await meter.countPrefix({ ...series, messages: [] }))
    expect(s!.inputHash).not.toBe(a!.inputHash)
    expect(s!.blocks[1]!.start).not.toBeNull()
    expect(s!.blocks[2]!.start).not.toBeNull()
    expect(s!.blocks[3]!.start).not.toBeNull()
    for (let index = 0; index < result.comparisons.length; index++) {
      expect(result.comparisons[index]!.firstDifferenceTokens).toBe(result.inputs[index === 0 ? 0 : 3]!.inputTokens)
    }
    const content = toMeterInput(series, 'content'), rawWithoutControl = toMeterInput({ ...series, system: 'different control' }, 'content')
    expect(content).toEqual(rawWithoutControl)
    expect(content.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'repeated object' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'raw injected text '.repeat(30) }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'raw mixed update text' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'repeated object' }] },
    ])
    expect(await meter.countRange(messages)).toBe(await meter.countConvertedRange(content.input))
    expect(await meter.countRange(messages)).toBeGreaterThan(await meter.countRange([repeated, repeated]))
  })

  it('fixes system before a file resolver reenters and rejects malformed controls before issuing IO', async () => {
    const file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as FileBlock['attachment']['attachmentId'], name: 'fixed.txt', bytes: 10 } }
    const context: MeterContext = { messages: [{ role: 'user', content: [file] }], tools: [], system: 'before resolver' }
    const resolving = new ContextMeter(options, () => { context.system = 'after resolver'; return 'fixed file body' })
    try {
      const result = await resolving.inspect({ inputs: [{ id: 'fixed', context, blocks: [{ id: 'body', messageIndices: [0] }] }], comparisons: [] })
      const oracle = await meter.inspect({ inputs: [{ id: 'expected', context: { messages: [user('fixed file body')], tools: [], system: 'before resolver' }, blocks: [{ id: 'body', messageIndices: [0] }] }], comparisons: [] })
      expect(context.system).toBe('after resolver')
      expect(result.inputs[0]!.inputHash).toBe(oracle.inputs[0]!.inputHash)
      expect(result.inputs[0]!.blocks).toEqual(oracle.inputs[0]!.blocks)
      for (const system of [undefined, null, 42, '\ud800']) {
        const invalid = meter.inspect({ inputs: [{ id: 'bad', context: { messages: [user('q')], tools: [], system }, blocks: [] }], comparisons: [] } as unknown as MeterInspection)
        await expect(invalid).rejects.toBeInstanceOf(TypeError); await invalid.actual
      }
      meter.assertUsable()
    } finally { await resolving.dispose() }
  })

  it('rejects an actual context emptied by public projection before IO while its explicit prefix remains valid', async () => {
    const plain = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'original raw injection' }] })
    const schema = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'read' }] })
    for (const system of [undefined, 'one-shot control']) {
      const context: MeterContext = { messages: [plain, schema], tools: [tool], ...(system === undefined ? {} : { system }) }
      const counted = meter.countRequest(context), inspected = meter.inspect({ inputs: [{ id: 'bad', context, blocks: [] }], comparisons: [] })
      await expect(counted).rejects.toThrow('project to an empty context'); await counted.actual
      await expect(inspected).rejects.toThrow('project to an empty context'); await inspected.actual
      const result = await meter.inspect({ inputs: [
        { id: 'filtered-prefix', prefix: context, blocks: [{ id: 'filtered', messageIndices: [0, 1] }] },
        { id: 'empty-prefix', prefix: { ...context, messages: [] }, blocks: [] },
      ], comparisons: [{ id: 'same', left: 'filtered-prefix', right: 'empty-prefix' }] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.inputs[0]!.blocks[0]).toEqual({ id: 'filtered', ranges: [], start: null, end: null })
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
      expect(await meter.countRange([plain, schema])).toBe(await meter.countRange([plain]))
      expect(await meter.countRequest({ ...context, messages: [user('still healthy')] })).toBeGreaterThan(0)
    }
  })
})

/** Real Node pipe fixture. Native encoding is covered separately with the platform binary.
 * Original wire/config/reply-permit evidence remains in the suite directory. */
async function controlled() {
  const directory = await mkdtemp(join(fixtureDirectory, 'system-context-')), executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pid = join(directory, 'pid')
  await writeMeterScript(executablePath)

  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pid, '0')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', log, permit, pid }))
  const actor = new ContextMeter({ executablePath, tokenizerPath })
  return { meter: actor, async inputs(): Promise<unknown[]> {
    const text = (await readFile(log, 'utf8')).trim(); return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as unknown)
  }, allow: (n: number) => writeFile(permit, String(n)) }
}

it('retains the same actual FIFO slot after sent cancellation and never sends a queued system prefix', async () => {
  const f = await controlled(), sentAbort = new AbortController(), queuedAbort = new AbortController()
  const context: MeterContext = { messages: [user('11')], tools: [], system: 'fixed control' }
  try {
    const sent = f.meter.inspect({ inputs: [{ id: 'I', context, blocks: [{ id: 'body', messageIndices: [0] }] }], comparisons: [] }, sentAbort.signal)
    const outcome = sent.then(value => value, cause => cause as unknown), actual = { settled: false }
    void sent.actual.then(() => { actual.settled = true }, () => { actual.settled = true })
    const prefix = f.meter.countPrefix({ messages: [], tools: [], system: 'queued control' }, queuedAbort.signal)
    const rejected = prefix.then(value => value, cause => cause as unknown)
    const hash = f.meter.hash(['next']), content = f.meter.countRange(context.messages)
    await expect.poll(f.inputs).toHaveLength(1)
    context.system = 'later mutation'
    expect((await f.inputs())[0]).toMatchObject({ op: 'inspect', inputs: [{ context: { instructions: 'fixed control' }, messageIndices: [0], messageCount: 1 }] })
    queuedAbort.abort('queued cancelled'); expect(await rejected).toBe('queued cancelled'); await prefix.actual
    sentAbort.abort('sent cancelled'); expect(await outcome).toBe('sent cancelled')
    expect(actual.settled).toBe(false); expect(await f.inputs()).toHaveLength(1)
    await f.allow(1); await sent.actual
    await expect.poll(f.inputs).toHaveLength(2); await f.allow(2); expect(await hash).toMatch(/^[A-Za-z0-9_-]{43}$/)
    await expect.poll(f.inputs).toHaveLength(3)
    expect((await f.inputs())[2]).toEqual({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '11' }] }], tools: [], scope: 'content' })
    await f.allow(3); expect(await content).toBe(11)
    await Promise.all([hash.actual, content.actual])
  } finally { await f.meter.dispose() }
})
