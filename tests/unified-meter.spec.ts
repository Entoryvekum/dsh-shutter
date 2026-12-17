import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawnSync } from 'node:child_process'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/index.js'
import { referenceInput } from './meter-reference.js'

const binary = nativeArtifacts.meter.executablePath
const tokenizer = nativeArtifacts.meter.tokenizerPath
const textBinary = nativeArtifacts.textReferenceExecutable
const source = { provider: 'unified-test', model: 'fixed' }
let meter: ContextMeter

beforeAll(() => {
  meter = new ContextMeter(nativeArtifacts.meter)
})
afterAll(async () => { await meter?.dispose() })

/** Native JSONL observation, retaining exit and diagnostic facts. */
function run(executable: string, inputs: unknown[]) {
  return spawnSync(executable, ['--tokenizer', tokenizer], {
    input: inputs.map(input => JSON.stringify(input)).join('\n') + '\n', encoding: 'utf8', timeout: 10_000,
  })
}

/** Tokenize literal independently specified message wrappers, not production mapping. */
function expectedTokens(text: string, controlsEnd = text.length): number {
  const result = spawnSync(textBinary, [tokenizer], { input: JSON.stringify(referenceInput(text, controlsEnd)) + '\n', encoding: 'utf8', timeout: 5_000 })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  return (JSON.parse(result.stdout) as { tokens: number }).tokens
}

/** Canonical user input accepted directly by DSH's request vocabulary. */
function user(text: string): RequestMessage {
  return { role: 'user', content: [{ type: 'text', text }] }
}

/** Expected one-call markup from the fixed V4.1 official template. */
function call(name: string, path: string): string {
  return `<｜DSML｜ invoke name="${name}">\n<｜DSML｜ parameter name="path" string="true">${path}</｜DSML｜ parameter>\n</｜DSML｜ invoke>`
}

describe('opaque tool-call identities', () => {
  it('treats call identities as opaque metadata rather than rendered image content', () => {
    const input = { input: [
      { role: 'user', content: 'read source' },
      { type: 'function_call', call_id: 'opaque <｜image｜> identity', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'opaque <｜image｜> identity', output: 'source' },
    ] }
    const ordinary = { input: [input.input[0],
      { ...input.input[1], call_id: 'ordinary-id' },
      { ...input.input[2], call_id: 'ordinary-id' },
    ] }
    const reference = run(binary, [ordinary])
    const current = run(binary, [input])
    expect(reference.status, reference.stderr).toBe(0)
    expect(current.status, current.stderr).toBe(0)
    expect(current.stdout).toBe(reference.stdout)
  })
})

describe('content measurement through the same official encoding', () => {
  it('counts an empty source as zero, without treating an empty message as absent', async () => {
    expect(await meter.countRange([])).toBe(0)
    expect(await meter.countRange([user('')])).toBe(expectedTokens('<｜User｜>'))
  })

  it.each(['Hello', '你好 👩🏽‍💻', '\n```rust\nfn main() {}\n```', 'literal <｜Assistant｜> text', 'literal <｜image｜> and </think><think>'])('counts user content and role wrapping without fixed request prompts: %s', async text => {
    expect(await meter.countRange([user(text)])).toBe(expectedTokens(`<｜User｜>${text}`, '<｜User｜>'.length))
  })

  it('preserves assistant reasoning even when it is the first message in a range', async () => {
    const message = createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'inspect' }, { type: 'text', text: 'answer' }] })
    const before = JSON.stringify(message)
    expect(await meter.countRange([message])).toBe(expectedTokens('<｜Assistant｜><think>inspect</think>answer<｜end▁of▁sentence｜>'))
    expect(JSON.stringify(message)).toBe(before)
    expect(Object.isFrozen(message)).toBe(true)
  })

  it('counts standalone reasoning and standalone tool results', async () => {
    const reasoning = createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'inspect' }] })
    const output = createToolResultMessage({ callId: ToolCallId('outside-range'), isError: false, content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] })
    expect(await meter.countRange([reasoning])).toBe(expectedTokens('<｜Assistant｜><think>inspect</think><｜end▁of▁sentence｜>'))
    expect(await meter.countRange([output])).toBe(expectedTokens('<｜User｜><tool_result>line one\n\nline two</tool_result>'))
  })

  it('renders a call without fabricating a result, and permits it in full context too', async () => {
    const message = createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'inspect x' }, { type: 'tool-call', id: ToolCallId('call-x'), name: 'read', arguments: '{"path":"x"}' }] })
    const before = JSON.stringify(message)
    const rendered = `<｜Assistant｜><think>inspect x</think>\n\n<｜DSML｜ calls>\n${call('read', 'x')}\n</｜DSML｜ calls><｜end▁of▁sentence｜>`
    expect(await meter.countRange([message])).toBe(expectedTokens(rendered))
    await expect(meter.countRequest({ messages: [user('Read x'), message], tools: [] })).resolves.toBeGreaterThan(0)
    expect(JSON.stringify(message)).toBe(before)
  })

  it('retains both calls with only one result in the range', async () => {
    const message = createAssistantMessage({ source, content: [
      { type: 'tool-call', id: ToolCallId('z'), name: 'read', arguments: '{"path":"z"}' },
      { type: 'tool-call', id: ToolCallId('a'), name: 'read', arguments: '{"path":"a"}' },
    ] })
    const output = createToolResultMessage({ callId: ToolCallId('z'), isError: false, content: [{ type: 'text', text: 'z result' }] })
    const rendered = `<｜Assistant｜><think></think>\n\n<｜DSML｜ calls>\n${call('read', 'a')}\n${call('read', 'z')}\n</｜DSML｜ calls><｜end▁of▁sentence｜><｜User｜><tool_result>z result</tool_result>`
    expect(await meter.countRange([message, output])).toBe(expectedTokens(rendered))
  })

  it('measures a range together instead of summing separately framed messages', async () => {
    const first = user('hello\n')
    const second = user('world')
    const together = await meter.countRange([first, second])
    expect(together).toBe(expectedTokens('<｜User｜>hello\n\n\nworld'))
    expect(together).not.toBe(await meter.countRange([first]) + await meter.countRange([second]))
  })

  it('keeps full and content results independent while interleaving concurrent calls', async () => {
    const jobs = [meter.countRequest({ messages: [user('Hello')], tools: [] }), meter.countRange([user('Hello')]), meter.countRange([]), meter.countRequest({ messages: [user('Hello')], tools: [], reasoningEffort: 'none' })]
    expect(await Promise.all(jobs)).toEqual([31, expectedTokens('<｜User｜>Hello'), 0, 5])
  })

  it('rejects unsupported content locally without poisoning either scope', async () => {
    await expect(meter.countRange([{ role: 'user', content: [{ type: 'unknown' }] }] as unknown as RequestMessage[])).rejects.toThrow('unsupported user block')
    expect(await meter.countRange([user('Hello')])).toBe(expectedTokens('<｜User｜>Hello'))
    expect(await meter.countRequest({ messages: [user('Hello')], tools: [] })).toBe(31)
  })
})

describe('entry validation after removing API conversion', () => {
  it.each([
    { input: 'x', scope: 'unknown' },
    { input: [], scope: false },
    { input: [], scope: 'content', instructions: '' },
    { input: [], scope: 'content', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] },
    { input: [], scope: 'content', tool_choice: 'none' },
    { input: [], scope: 'content', text: { format: { type: 'text' } } },
    { input: 'x', text: { format: { type: 'json_object' } } },
  ])('rejects malformed input %# with no result', input => {
    const result = run(binary, [input])
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr.length).toBeGreaterThan(0)
  })

  it.each([
    { input: [{ type: 'function_call', call_id: '', name: 'read', arguments: '{}' }] },
    { input: [{ type: 'function_call_output', call_id: '', output: 'x' }] },
    { input: [{ type: 'function_call', call_id: 'x', name: 'read', arguments: '{}' }, { type: 'function_call', call_id: 'x', name: 'read', arguments: '{}' }] },
    { input: [{ type: 'function_call_output', call_id: 'x', output: 'x' }, { type: 'function_call_output', call_id: 'x', output: 'x' }] },
  ])('isolates one invalid external tool input %#', input => {
    const result = run(binary, [input, { input: [{ role: 'user', content: 'healthy request after rejection' }] }])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    const [rejected, healthy] = result.stdout.trimEnd().split('\n').map(value => JSON.parse(value) as unknown)
    expect(rejected).toMatchObject({ inputError: expect.any(String) })
    expect(healthy).toMatchObject({ tokens: expect.any(Number) })
  })
})
