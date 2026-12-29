import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage, createDeveloperMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { describe, expect, it, vi } from 'vitest'
import { ContextMeter, toMeterInput } from '../src/index.js'
import type { MeterContext } from '../src/index.js'
import { createStartupTestContext } from './startup-context.js'

const nativeOptions = nativeArtifacts.meter
const source = { provider: 'any-provider', model: 'any-model', replayState: { opaque: 'not content' } }
const tool: ToolSchema = {
  name: 'read', description: 'Read a file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
  },
}

/** A provider-neutral user input, without durable identity or session metadata. */
function user(text: string): MeterContext {
  return { messages: [{ role: 'user', content: [{ type: 'text', text }] }], tools: [] }
}

/** Test executable with externally controlled replies, input log and child pid. */
async function fake(mode = 'controlled', reply?: string, replies?: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-meter-'))
  const executablePath = join(directory, 'meter.mjs')
  const tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl')
  const permit = join(directory, 'permit')
  const pid = join(directory, 'pid')
  await writeMeterScript(executablePath)

  await writeFile(log, '')
  await writeFile(permit, '0')
  await writeFile(pid, '0')
  await writeFile(tokenizerPath, JSON.stringify({ mode, reply, replies, log, permit, pid }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return {
    meter,
    async inputs(): Promise<unknown[]> {
      const text = await readFile(log, 'utf8')
      return text.trim() === '' ? [] : text.trim().split('\n').map(line => JSON.parse(line) as unknown)
    },
    async allow(n: number) { await writeFile(permit, String(n)) },
    async pid() { return Number(await readFile(pid, 'utf8')) },
    async dispose() {
      try { await meter.dispose() } finally { await rm(directory, { recursive: true, force: true }) }
    },
  }
}

/** Observe rejection immediately so concurrent test promises never go unhandled. */
function outcome<T>(promise: Promise<T>): Promise<T | unknown> {
  return promise.then(value => value, error => error)
}

/** Observe actual process lifetime without reading the component's private state. */
function processExists(pid: number): boolean {
  if (pid === 0) return true // Fixture has not published its pid yet.
  try { process.kill(pid, 0); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

describe('DSH content conversion', () => {
  it('projects active-only requests while preserving ordered blocks and independent original content', () => {
    const callId = ToolCallId('call-1')
    const messages = [
      createSystemMessage('Be concise.'),
      createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'Use tools.' }] }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }),
      createAssistantMessage({ source, content: [
        { type: 'reasoning', text: 'inspect' }, { type: 'reasoning', text: 'source' },
        { type: 'text', text: 'reading' }, { type: 'text', text: 'now' },
        { type: 'tool-call', id: callId, name: 'read', arguments: '{ "path": "x" }' },
      ] }),
      createToolResultMessage({ callId, isError: true, content: [{ type: 'text', text: 'error text' }] }),
    ]
    const before = JSON.stringify({ messages, tool })
    const input = toMeterInput({ messages, tools: [tool], reasoningEffort: 'none' })
    expect(input).toEqual({
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Be concise.' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }, { type: 'input_text', text: 'second' }] },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'inspect' }, { type: 'reasoning_text', text: 'source' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reading' }, { type: 'output_text', text: 'now' }] },
        { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{ "path": "x" }' },
        { type: 'function_call_output', call_id: 'call-1', output: [{ type: 'input_text', text: 'error text' }] },
      ],
      tools: [{ type: 'function', ...tool }], reasoning: { effort: 'none' },
    })
    expect(JSON.stringify({ messages, tool })).toBe(before)
    expect(input.tools[0]!.parameters).not.toBe(tool.parameters)
    const content = toMeterInput({ messages, tools: [], system: 'one-shot control' }, 'content')
    expect(content.input).toEqual([
      input.input[0], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Use tools.' }] }, ...input.input.slice(1),
    ])
    expect(Object.hasOwn(content, 'instructions')).toBe(false)
    expect(Object.isFrozen(messages[3])).toBe(true)
  })

  it('does not move alternating reasoning and text across each other or merge separate messages', () => {
    const messages = [createAssistantMessage({ source, content: [
      { type: 'text', text: 'a' }, { type: 'reasoning', text: 'b' }, { type: 'text', text: 'c' },
    ] }), createAssistantMessage({ source, content: [] })]
    expect(toMeterInput({ messages, tools: [] }).input.map(item => item.type)).toEqual(['message', 'reasoning', 'message', 'message'])
  })

  it.each(['tool-addition', 'tool-removal', 'unknown'])('rejects unsupported %s content', type => {
    const context = { messages: [{ role: 'user', content: [{ type }] }], tools: [] } as unknown as MeterContext
    expect(() => toMeterInput(context)).toThrow('unsupported user block')
  })

  it.each(['user', 'tool'])('rejects an incomplete image reference in %s content', role => {
    const context = { messages: [{ role, toolCallId: 'x', content: [{ type: 'image' }] }], tools: [] } as unknown as MeterContext
    expect(() => toMeterInput(context)).toThrow('expected an object')
  })

  it.each(['reasoning', 'tool-call', 'file', 'unknown'])('rejects %s in tool results', type => {
    const context = { messages: [{ role: 'tool', toolCallId: 'x', content: [{ type }] }], tools: [] } as unknown as MeterContext
    expect(() => toMeterInput(context)).toThrow('unsupported tool block')
  })

  it.each(['not json', '[]', 'null', '1', '"text"'])('preserves opaque function arguments %s', argumentsText => {
    const message = createAssistantMessage({ source, content: [{ type: 'tool-call', id: ToolCallId('x'), name: 'read', arguments: argumentsText }] })
    expect(toMeterInput({ messages: [message], tools: [] }).input).toMatchObject([{ arguments: argumentsText }])
  })

  it.each([undefined, NaN, Infinity, 1n, () => {}, new Date()])('rejects non-JSON schema values %#', value => {
    expect(() => toMeterInput({ ...user('x'), tools: [{ ...tool, parameters: { value } }] })).toThrow()
  })

  it('rejects cycles but preserves shared JSON values and schema key order', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(() => toMeterInput({ ...user('x'), tools: [{ ...tool, parameters: cycle }] })).toThrow('acyclic JSON')
    const shared = { type: 'string' }
    const parameters = { z: shared, a: shared }
    const mapped = toMeterInput({ ...user('x'), tools: [{ ...tool, parameters }] })
    expect(JSON.stringify(mapped.tools[0]!.parameters)).toBe('{"z":{"type":"string"},"a":{"type":"string"}}')
  })

  it.each([
    null, {}, { messages: [], tools: [] }, { messages: user('x').messages },
    { messages: [{ role: 'unknown', content: [] }], tools: [] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 1 }] }], tools: [] },
    { ...user('x'), reasoningEffort: 'automatic' },
    { ...user('x'), tools: [{ ...tool, deferLoading: false }] },
    { ...user('x'), tools: [{ ...tool, parameters: [] }] },
  ])('validates malformed external input %#', context => {
    expect(() => toMeterInput(context as MeterContext)).toThrow()
  })
})

describe('native DeepSeek metric through TypeScript', () => {
  it('uses the recipe rendering of opaque arguments across every measurement scope', async () => {
    const meter = new ContextMeter(nativeOptions)
    const name = 'mcp:ledger/记录.lookup'
    const tools = [{ ...tool, name, parameters: { oneOf: [{ type: 'object' }, { anyOf: [{ $ref: '#/$defs/input' }] }], $defs: { input: { type: 'object' } } } }]
    const read = async (args: string) => {
      const messages = [...user('read').messages, createAssistantMessage({ source, content: [
        { type: 'tool-call', id: ToolCallId('x'), name, arguments: args },
      ] })]
      const context = { messages, tools }
      const items = meter.contentInput(messages)
      return Promise.all([
        meter.countRequest(context), meter.countPrefix(context), meter.countRange(messages),
        meter.countConvertedRange(items),
        meter.inspect({ inputs: [{ id: 'one', context, blocks: [] }], comparisons: [] }),
      ])
    }
    try {
      const texts = ['', '{"id":', '[]', '{"overflow":1e999}', '{"text":"\\ud800"}']
      for (const raw of texts) {
        const result = await read(raw)
        expect(result).toEqual(await read(JSON.stringify({ arguments: raw })))
        expect(result[2]).toBe(result[3])
      }
      expect(await read(texts[1]!)).not.toEqual(await read(''))
    } finally { await meter.dispose() }
  })

  it('rejects only the offending request and drains its slot before the next caller', async () => {
    const meter = new ContextMeter(nativeOptions)
    const invalid = { ...user('Hello'), tools: [tool, tool] }
    try {
      const first = meter.countRequest(user('Hello'))
      const rejected = [meter.countRequest(invalid), meter.countPrefix(invalid),
        meter.inspect({ inputs: [{ id: 'one', context: invalid, blocks: [] }], comparisons: [] })]
      const results = Promise.all(rejected.map(job => outcome<unknown>(job)))
      const last = meter.countRequest(user('Hello'))
      expect(await Promise.all([first, last])).toEqual([31, 31])
      for (const error of await results) expect(error).toMatchObject({ message: expect.stringContaining('unique') })
      await Promise.all(rejected.map(job => job.actual))
      meter.assertUsable()
    } finally { await meter.dispose() }
  })

  it('matches the established independent recipe goldens across one shared process', async () => {
    const meter = new ContextMeter(nativeOptions)
    try {
      const injection = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'Use the source.' }] })
      const cases: [MeterContext, number][] = [
        [user('Hello'), 31], [user('你好，世界！👩🏽‍💻\n第二行'), 44],
        [{ ...user('Hello'), reasoningEffort: 'none' }, 5],
        [{ ...user('Think carefully.'), reasoningEffort: 'max' }, 33],
        [{ messages: [createSystemMessage('Keep code intact.'), ...user('```rust\nfn main() { println!("hi"); }\n```').messages], tools: [] }, 47],
        [{ ...user('Read the file.'), tools: [tool] }, 293],
        [{ messages: [
          ...user('Read x').messages,
          createAssistantMessage({ source, content: [{ type: 'reasoning', text: 'I should inspect x.' }, { type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{"path":"x","limit":3}' }] }),
          createToolResultMessage({ callId: ToolCallId('call-1'), isError: false, content: [{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }] }),
        ], tools: [] }, 101],
        [{ messages: [
          createSystemMessage('Be concise.'), ...user('first').messages,
          createAssistantMessage({ source, content: [{ type: 'text', text: 'answer' }] }),
          injection,
          createSystemMessage('Preserve tags.'), ...user('second').messages,
        // This independent recipe golden retains the injected developer text, so its actual
        // request must carry the real series update identity (even with no schema additions).
        ], tools: [], toolHistory: { tools: [], updates: [{ messageId: injection.id, additions: [] }] } }, 50],
      ]
      expect(await Promise.all(cases.map(([context]) => meter.countRequest(context)))).toEqual(cases.map(([, tokens]) => tokens))
      expect(await meter.countRequest(user('Hello'))).toBe(31)
    } finally { await meter.dispose() }
  })

  it('measures real DSH derived/replayed content while leaving the raw log and startup state unchanged', async () => {
    const fixture = await createStartupTestContext(false)
    const meter = new ContextMeter(nativeOptions)
    try {
      const { ctx } = fixture
      const { agent } = await ctx.agents.create({ sessionId: SessionId('meter-live') })
      const session = agent.session
      const callA = ToolCallId('z-call')
      const callB = ToolCallId('a-call')
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Use source.') }, { surfaceOp: 'append' })
      const first = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read two files' }] }), { surfaceOp: 'append' })
      const assistant = session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({ source, content: [
        { type: 'reasoning', text: 'read both' },
        { type: 'tool-call', id: callA, name: 'read', arguments: '{"path":"z"}' },
        { type: 'tool-call', id: callB, name: 'read', arguments: '{"path":"a"}' },
      ] }) }, { surfaceOp: 'append' })
      const resultA = session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: callA, isError: false, content: [{ type: 'text', text: 'z content' }] }) }, { surfaceOp: 'append' })
      const resultB = session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: callB, isError: false, content: [{ type: 'text', text: 'a content' }] }) }, { surfaceOp: 'append' })
      const messages = session.deriveMessages()
      using history = await ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none' })
      const rawBefore = JSON.stringify(history.events)
      const context = { messages, tools: [tool] }
      const direct = spawnSync(nativeOptions.executablePath, ['--tokenizer', nativeOptions.tokenizerPath], {
        input: JSON.stringify(toMeterInput(context)) + '\n', encoding: 'utf8', timeout: 5_000,
      })
      expect(direct.error).toBeUndefined()
      expect(direct.status).toBe(0)
      const expected = (JSON.parse(direct.stdout) as { tokens: number }).tokens
      expect(await meter.countRequest(context)).toBe(expected)
      const restored = await ctx.agents.createFromData(await ctx.sessionData.create(SessionId('meter-replayed'), {}, { seed: history.events }))
      expect(await meter.countRequest({ messages: restored.agent.session.deriveMessages(), tools: [tool] })).toBe(expected)
      session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] }), {
        surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: resultB.seq }, sourceEventSeqs: [first.seq, assistant.seq, resultA.seq, resultB.seq],
      })
      const reduced = await meter.countRequest({ messages: session.deriveMessages(), tools: [tool] })
      expect(reduced).toBeLessThan(expected)
      expect(await meter.countRequest(context)).toBe(expected)
      expect(JSON.stringify(history.events)).toBe(rawBefore)
      expect(Object.isFrozen(messages[2])).toBe(true)
      expect(fixture.adapter.requests).toHaveLength(0)
    } finally {
      await meter.dispose()
      await fixture.dispose()
    }
  })

  it('rejects a bad conversion without poisoning the shared process', async () => {
    const meter = new ContextMeter(nativeOptions)
    try {
      await expect(meter.countRequest({ messages: [], tools: [] })).rejects.toThrow('nonempty')
      const deep = Array.from({ length: 128 }).reduce<object>(child => ({ child }), {})
      for (const parameters of [{ '\ud800': true }, { title: '\ud800' }, { nested: deep }]) {
        await expect(meter.countRequest({ ...user('Hello'), tools: [{ ...tool, parameters }] })).rejects.toBeInstanceOf(TypeError)
      }
      await expect(meter.countRequest(user('Hello'))).resolves.toBe(31)
    } finally { await meter.dispose() }
  })

  it.each(['executable', 'tokenizer'])('fails on missing %s artifact and does not restart', async kind => {
    const path = join(tmpdir(), 'missing-shutter-meter-artifact')
    const meter = new ContextMeter({
      executablePath: kind === 'executable' ? path : nativeOptions.executablePath,
      tokenizerPath: kind === 'tokenizer' ? path : nativeOptions.tokenizerPath,
    })
    try {
      const results = await Promise.all([outcome(meter.countRequest(user('Hello'))), outcome(meter.countRequest(user('other')))])
      expect(results[0]).toBeInstanceOf(Error)
      expect(results[1]).toBe(results[0])
      expect(await outcome(meter.countRequest(user('Hello')))).toBe(results[0])
    } finally { await meter.dispose() }
  })
})

describe('FIFO process lifecycle and cancellation', () => {
  it('drains a rejected input even after its caller cancelled and preserves the next result', async () => {
    const fixture = await fake('controlled', undefined, ['{"inputError":"duplicate call_id"}\n'])
    try {
      const controller = new AbortController()
      const first = fixture.meter.countRequest(user('11'), controller.signal)
      const cancelled = outcome(first)
      const second = fixture.meter.countRequest(user('22'))
      await expect.poll(fixture.inputs).toHaveLength(1)
      controller.abort('left')
      expect(await cancelled).toBe('left')
      expect(await fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      await first.actual
      await expect.poll(fixture.inputs).toHaveLength(2)
      await fixture.allow(2)
      expect(await second).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('drains a cancelled sent hash before releasing the following count', async () => {
    const fixture = await fake()
    try {
      const cancellation = new AbortController()
      const cancelled = outcome(fixture.meter.hash(['abc'], cancellation.signal))
      const next = fixture.meter.countRequest(user('22'))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      expect((await fixture.inputs())[0]).toEqual({ op: 'blake3', parts: ['abc'] })
      cancellation.abort('cancel hash')
      expect(await cancelled).toBe('cancel hash')
      expect(await fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await next).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('freezes queued hash parts and removes a cancelled hash without sending it', async () => {
    const fixture = await fake()
    try {
      const first = fixture.meter.countRange(user('11').messages)
      const cancel = new AbortController()
      const omitted = outcome(fixture.meter.hash(['omit'], cancel.signal))
      const parts = ['a', 'bc']
      const hash = fixture.meter.hash(parts)
      parts[0] = 'changed'; parts.push('extra')
      cancel.abort('cancel queued hash')
      expect(await omitted).toBe('cancel queued hash')
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1); expect(await first).toBe(11)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      expect((await fixture.inputs())[1]).toEqual({ op: 'blake3', parts: ['a', 'bc'] })
      await fixture.allow(2)
      expect(Buffer.from(await hash, 'base64url').toString('hex')).toBe('af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262')
    } finally { await fixture.dispose() }
  })

  it.each([
    '{"tokens":1}\n', '{"hash":"ABC"}\n', '{"hash":null}\n', '{"inputError":"invalid"}\n',
    `{"hash":"${'A'.repeat(64)}"}\n`, `{"hash":"${'a'.repeat(64)}","extra":1}\n`,
  ])('latches malformed or wrong-kind native hash replies %# for both operations', async reply => {
    const fixture = await fake('raw', reply)
    try {
      const hash = outcome(fixture.meter.hash(['abc']))
      const count = outcome(fixture.meter.countRequest(user('22')))
      const failure = await hash
      expect(failure).toBeInstanceOf(Error)
      expect(await count).toBe(failure)
      expect(await outcome(fixture.meter.hash([]))).toBe(failure)
    } finally { await fixture.dispose() }
  })

  it.each([
    {tokens:1}, {units:[]}, {units:[[2,['ab']]]}, {units:[[3,['bad']]]},
    {units:[[3,['a','a']]]}, {units:[[1,['a']],[2,['bc']]]}, {inputError:'unexpected'},
  ])('latches a corrupt literal source window reply %# without shifting the next request',async reply=>{
    const fixture=await fake('raw',JSON.stringify(reply)+'\n')
    try {
      const [failure,queued]=await Promise.all([outcome(fixture.meter.sourceWindows('abc',false)),outcome(fixture.meter.countOutput('next'))])
      expect(failure).toMatchObject({message:'invalid context meter reply'})
      expect(queued).toBe(failure)
      expect(await outcome(fixture.meter.sourceWindows('abc',true))).toBe(failure)
    } finally { await fixture.dispose() }
  })

  it('never sends an already cancelled hash and rejects disposed hash work', async () => {
    const fixture = await fake()
    try {
      const cancel = new AbortController(); cancel.abort('early hash')
      expect(await outcome(fixture.meter.hash(['abc'], cancel.signal))).toBe('early hash')
      expect(await fixture.inputs()).toEqual([])
      const hash = outcome(fixture.meter.hash(['abc']))
      const count = outcome(fixture.meter.countRequest(user('22')))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.meter.dispose()
      const failure = await hash
      expect(failure).toBeInstanceOf(Error)
      expect(await count).toBe(failure)
      expect(await outcome(fixture.meter.hash(['later']))).toBe(failure)
    } finally { await fixture.dispose() }
  })

  it('uses one FIFO for both scopes and drops a cancelled content reply before full context', async () => {
    const fixture = await fake()
    try {
      const cancellation = new AbortController()
      const cancelled = outcome(fixture.meter.countRange(user('11').messages, cancellation.signal))
      const full = fixture.meter.countRequest(user('22'))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      expect((await fixture.inputs())[0]).toMatchObject({ scope: 'content' })
      const cause = new Error('cancel content')
      cancellation.abort(cause)
      expect(await cancelled).toBe(cause)
      expect(await fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await full).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('never sends queued cancelled content and detaches its abort listener', async () => {
    const fixture = await fake()
    try {
      const full = fixture.meter.countRequest(user('11'))
      const cancellation = new AbortController()
      const detach = vi.spyOn(cancellation.signal, 'removeEventListener')
      const cancelled = outcome(fixture.meter.countRange(user('22').messages, cancellation.signal))
      const next = fixture.meter.countRange(user('33').messages)
      cancellation.abort('cancel queued content')
      expect(await cancelled).toBe('cancel queued content')
      expect(detach).toHaveBeenCalledWith('abort', expect.any(Function))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      expect(await full).toBe(11)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await next).toBe(33)
      expect(JSON.stringify(await fixture.inputs())).not.toContain('22')
    } finally { await fixture.dispose() }
  })

  it('serializes concurrent calls and freezes queued payloads at count entry', async () => {
    const fixture = await fake()
    try {
      const first = fixture.meter.countRequest(user('11'))
      const context = user('22')
      const second = fixture.meter.countRequest(context)
      const third = fixture.meter.countRequest(user('33'))
      ;(context.messages[0]!.content[0] as { text: string }).text = '999'
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      expect(await first).toBe(11)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await second).toBe(22)
      await expect.poll(() => fixture.inputs()).toHaveLength(3)
      await fixture.allow(3)
      expect(await third).toBe(33)
    } finally { await fixture.dispose() }
  })

  it('rejects queued cancellation immediately and never writes that input', async () => {
    const fixture = await fake()
    try {
      const first = fixture.meter.countRequest(user('11'))
      const controller = new AbortController()
      const abort = vi.spyOn(controller.signal, 'removeEventListener')
      const cancelled = outcome(fixture.meter.countRequest(user('22'), controller.signal))
      const third = fixture.meter.countRequest(user('33'))
      const cause = new Error('stop queued')
      controller.abort(cause)
      expect(await cancelled).toBe(cause)
      expect(abort).toHaveBeenCalledWith('abort', expect.any(Function))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      expect(await first).toBe(11)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await third).toBe(33)
      const inputs = await fixture.inputs()
      expect(JSON.stringify(inputs)).not.toContain('22')
    } finally { await fixture.dispose() }
  })

  it('responds to sent cancellation immediately, drains the old result and preserves following results', async () => {
    const fixture = await fake()
    try {
      const controller = new AbortController()
      const cancelled = outcome(fixture.meter.countRequest(user('11'), controller.signal))
      const second = fixture.meter.countRequest(user('22'))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      const cause = { kind: 'cancel sent' }
      controller.abort(cause)
      expect(await cancelled).toBe(cause)
      expect(await fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      await expect.poll(() => fixture.inputs()).toHaveLength(2)
      await fixture.allow(2)
      expect(await second).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('does not enqueue already aborted input, and late abort cannot change a completed result', async () => {
    const fixture = await fake()
    try {
      const early = new AbortController()
      early.abort('early')
      expect(await outcome(fixture.meter.countRequest(user('11'), early.signal))).toBe('early')
      const late = new AbortController()
      const detach = vi.spyOn(late.signal, 'removeEventListener')
      const promise = fixture.meter.countRequest(user('22'), late.signal)
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      await fixture.allow(1)
      expect(await promise).toBe(22)
      expect(detach).toHaveBeenCalledWith('abort', expect.any(Function))
      late.abort('late')
      expect(await promise).toBe(22)
    } finally { await fixture.dispose() }
  })

  it('rejects active/queued callers and reaps its process with one idempotent disposal promise', async () => {
    const fixture = await fake()
    try {
      const active = outcome(fixture.meter.countRequest(user('11')))
      const queued = outcome(fixture.meter.countRequest(user('22')))
      await expect.poll(() => fixture.inputs()).toHaveLength(1)
      const pid = await fixture.pid()
      const disposal = fixture.meter.dispose()
      expect(fixture.meter.dispose()).toBe(disposal)
      const error = await active
      expect(error).toBeInstanceOf(Error)
      expect(await queued).toBe(error)
      expect(await outcome(fixture.meter.countRequest(user('33')))).toBe(error)
      await disposal
      expect(() => process.kill(pid, 0)).toThrow()
    } finally { await fixture.dispose() }
  })

  it('accepts a reply split across stdout reads', async () => {
    const fixture = await fake('split')
    try { expect(await fixture.meter.countRequest(user('11'))).toBe(11) } finally { await fixture.dispose() }
  })

  it.each(['garbage\n', '{}\n', '[]\n', '{"tokens":-1}\n', '{"tokens":1.5}\n', '{"tokens":9007199254740992}\n', '{"tokens":"11"}\n', '{"tokens":11,"extra":true}\n', '\n',
    '{"inputError":""}\n', '{"inputError":42}\n', '{"inputError":"bad","tokens":0}\n',
  ])('propagates invalid reply %# to active, queued and future callers', async reply => {
    const fixture = await fake('raw', reply)
    try {
      const [error, queued] = await Promise.all([outcome(fixture.meter.countRequest(user('11'))), outcome(fixture.meter.countRequest(user('22')))])
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('invalid context meter reply')
      expect(queued).toBe(error)
      expect(await outcome(fixture.meter.countRequest(user('33')))).toBe(error)
      expect(await fixture.inputs()).toHaveLength(1)
    } finally { await fixture.dispose() }
  })

  it.each(['{"tokens":11}\n{"tokens":99}\n', '{"tokens":11}\nstray'])('rejects unsolicited output instead of assigning it to a queued caller %#', async reply => {
    const fixture = await fake('raw', reply)
    try {
      const first = fixture.meter.countRequest(user('11'))
      const second = outcome(fixture.meter.countRequest(user('22')))
      expect(await first).toBe(11)
      expect(await second).toBeInstanceOf(Error)
      expect(await fixture.inputs()).toHaveLength(1)
    } finally { await fixture.dispose() }
  })

  it.each(['exit', 'eof', 'partial'])('propagates %s without a complete result', async mode => {
    const fixture = await fake(mode)
    try {
      const results = await Promise.all([outcome(fixture.meter.countRequest(user('11'))), outcome(fixture.meter.countRequest(user('22')))])
      expect(results[0]).toBeInstanceOf(Error)
      expect(results[1]).toBe(results[0])
      if (mode === 'exit') expect((results[0] as Error).message).toContain('intentional native failure')
      if (mode === 'partial') expect((results[0] as Error).message).toContain('unterminated reply')
      expect(await outcome(fixture.meter.countRequest(user('33')))).toBe(results[0])
    } finally { await fixture.dispose() }
  })

  it('retains a completed result but rejects subsequent calls after unexpected process exit', async () => {
    const fixture = await fake('last-result')
    try {
      const first = fixture.meter.countRequest(user('11'))
      expect(await first).toBe(11)
      await expect.poll(async () => processExists(await fixture.pid())).toBe(false)
      expect(await first).toBe(11)
      expect(await outcome(fixture.meter.countRequest(user('22')))).toBeInstanceOf(Error)
    } finally { await fixture.dispose() }
  })

  it('fails when the child emits a reply before any input', async () => {
    const fixture = await fake('unrequested')
    try {
      await expect.poll(async () => processExists(await fixture.pid())).toBe(false)
      await expect(fixture.meter.countRequest(user('11'))).rejects.toThrow('without an outstanding input')
      expect(await fixture.inputs()).toHaveLength(0)
    } finally { await fixture.dispose() }
  })

  it('propagates stdin pipe failure without leaving queued calls or restarting', async () => {
    const fixture = await fake('pipe')
    try {
      await expect.poll(() => fixture.pid()).not.toBe(0)
      // Closing fd 0 is observable in the child before this large write completes.
      const first = outcome(fixture.meter.countRequest(user('1'.repeat(2 ** 20))))
      const second = outcome(fixture.meter.countRequest(user('22')))
      const error = await first
      expect(error).toBeInstanceOf(Error)
      expect((error as NodeJS.ErrnoException).code).toBe('EPIPE')
      expect(await second).toBe(error)
      expect(await outcome(fixture.meter.countRequest(user('33')))).toBe(error)
    } finally { await fixture.dispose() }
  })
})
