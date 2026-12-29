import { fixtureDirectory } from './fixture-directory.js'
import { execFile } from 'node:child_process'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolCallId, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { measureCallOutput } from '../src/measurement/call-output-readings.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { MaintenanceResponseAssembler, prepareMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'
import type { MaintenanceResponse } from '../src/storage/accounting/call-types.js'

const options = nativeArtifacts.meter
const route = { provider: 'p', model: 'm' }
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
const literals = ['reason 😀 end', 'before lookup{ "z": 1 } after', 'before lookup{ "z": after',
  '{"x":', 'known reason', 'real safe partial', 'real-name{real safe text', '11', '22']
const counts = new Map<string, number>()
beforeAll(async () => {
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(nativeArtifacts.textReferenceExecutable, [options.tokenizerPath],
      { encoding: 'utf8', timeout: 10000 }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin!.end(literals.map(text => JSON.stringify({ text, special_ranges: [] })).join('\n') + '\n')
  })
  const lines = stdout.trim().split('\n')
  expect(lines).toHaveLength(literals.length)
  literals.forEach((text, index) => counts.set(text, JSON.parse(lines[index]!).tokens))
})
function literal(text: string): number {
  const tokens = counts.get(text)
  if (tokens === undefined) throw new Error('Missing independent reference for ' + text)
  return tokens
}
function response(chunks: readonly StreamChunk[], ending: Parameters<MaintenanceResponseAssembler['finish']>[0] = { kind: 'complete' }): MaintenanceResponse {
  const assembler = new MaintenanceResponseAssembler(route)
  for (const [time, chunk] of chunks.entries()) assembler.push({ time, chunk })
  return assembler.finish(ending, chunks.length ? true : null).response
}
const cold = (response: MaintenanceResponse): MaintenanceResponse => prepareMaintenanceResponse(JSON.parse(canonicalJson(response)))
const known = (): MaintenanceResponse => prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'max-tokens' } },
  assembledResponse: [{ type: 'reasoning', text: '11' }, { type: 'text', text: '22' }], retainedToolCalls: [], replayMessage: null })
let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(options) })
afterAll(async () => { await meter.dispose() })
afterEach(() => vi.restoreAllMocks())

describe('local received-output literals from the actual four saved response columns', () => {
  it.each(['normal', 'max', 'error', 'missing-finish', 'late-error'] as const)('counts %s body/name/raw-arguments once in actual order and independently of usage or replay', async kind => {
    const chunks: StreamChunk[] = [{ type: 'text-delta', index: 81, text: 'before ' },
      { type: 'reasoning-delta', index: 12, text: 'reason 😀 ' },
      { type: 'tool-call-delta', index: 5, id: ToolCallId('opaque-id'), name: 'lookup', argumentsDelta: '{ "z":' },
      { type: 'text-delta', index: 19, text: ' after' },
      { type: 'reasoning-delta', index: 12, text: 'end' },
      { type: 'usage', usage: { inputTokens: 9999, outputTokens: 8888, reasoningTokens: 7777 } }]
    if (kind === 'normal') {
      chunks.push({ type: 'tool-call-delta', index: 5, id: ToolCallId('opaque-id'), argumentsDelta: ' 1 }' })
      chunks.push({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { opaque: 'not-tokenized' } } })
    } else if (kind === 'max') chunks.push({ type: 'finish', reason: { kind: 'max-tokens' } })
    else if (kind === 'late-error') chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'failed after finish' } } })
    const saved = response(chunks, kind === 'error' ? { kind: 'error', error: new Error('network failed') } : { kind: 'complete' })
    const actual = measureCallOutput(cold(saved), meter)
    const values = await actual; await actual.actual
    const reasoning = literal('reason 😀 end')
    const visible = literal(`before lookup{ "z":${kind === 'normal' ? ' 1 }' : ''} after`)
    expect(values).toEqual({ reasoningTokens: reasoning, visibleOutputTokens: visible })
    expect(values.reasoningTokens).not.toBe(7777); expect(values.visibleOutputTokens).not.toBe(8888)
    expect(await measureCallOutput(saved, meter)).toEqual(values)
    expect(() => Object.defineProperty(actual, 'actual', { value: Promise.resolve() })).toThrow()
  })

  it('does not count opaque IDs, quote/normalize arguments, add audit keys or parse unfinished parameter JSON', async () => {
    const a = prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'max-tokens' } }, assembledResponse: [],
      retainedToolCalls: [{ blockOrdinal: 0, id: null, name: null, arguments: '{"x":' }], replayMessage: null })
    const b = { ...a, retainedToolCalls: [{ blockOrdinal: 0, id: 'a totally different opaque correlation identity', name: null, arguments: '{"x":' }] }
    const op = measureCallOutput(a, meter), values = await op; await op.actual
    expect(values).toEqual({ reasoningTokens: 0, visibleOutputTokens: literal('{"x":') })
    expect(await measureCallOutput(b, meter)).toEqual(values)
    const replay = await meter.countRange([createAssistantMessage({ source: route, content: [{ type: 'tool-call', id: ToolCallId('c'), name: 'fn', arguments: '{"x":' }] })])
    expect(replay).toBeGreaterThan(values.visibleOutputTokens!)
    expect(await meter.countRequest({ messages: [user('healthy actual request')], tools: [] })).toBeGreaterThan(0)
  })

  it('keeps known-empty, independently unavailable columns and missing responses separate without Native work for zero/unknown', async () => {
    const count = vi.spyOn(meter, 'countOutput')
    const empty = response([{ type: 'finish', reason: { kind: 'stop' } }])
    expect(await measureCallOutput(empty, meter)).toEqual({ reasoningTokens: 0, visibleOutputTokens: 0 })
    expect(await measureCallOutput(null, meter)).toEqual({ reasoningTokens: null, visibleOutputTokens: null })
    const absent = response([], { kind: 'error', error: new Error('no saved response') })
    expect(await measureCallOutput(absent, meter)).toEqual({ reasoningTokens: null, visibleOutputTokens: null })
    expect(count).not.toHaveBeenCalled()
    const partial = prepareMaintenanceResponse({ streamOutcome: {}, assembledResponse: [{ type: 'reasoning', text: 'known reason' }], retainedToolCalls: null, replayMessage: null })
    const op = measureCallOutput(partial, meter)
    expect(await op).toEqual({ reasoningTokens: literal('known reason'), visibleOutputTokens: null }); await op.actual
    expect(count).toHaveBeenCalledTimes(1)
    const independentTools = response([{ type: 'tool-call-delta', index: 2, id: ToolCallId('actual'), name: 'fn', argumentsDelta: '{' },
      { type: 'block-start', index: 1, blockType: 'image' }], { kind: 'error', error: new Error('truncated') })
    expect(independentTools.retainedToolCalls).not.toBeNull(); expect(independentTools.assembledResponse).toBeNull()
    expect(await measureCallOutput(independentTools, meter)).toEqual({ reasoningTokens: null, visibleOutputTokens: null })
    expect(count).toHaveBeenCalledTimes(1)
  })

  it('counts actual available columns independently of provider evidence and preserves genuinely unavailable output', async () => {
    const source = { streamOutcome: { finish: { kind: 'max-tokens' }, usage: { inputTokens: 0, outputTokens: 0 } },
      assembledResponse: [{ type: 'reasoning', text: 'real safe partial' }, { type: 'text', text: 'real safe text' }],
      retainedToolCalls: [{ blockOrdinal: 1, id: 'actual-id', name: 'real-name', arguments: '{' }], replayMessage: null }
    for (const [value, reason, visible] of [
      [source, 'real safe partial', 'real-name{real safe text'],
      [{ ...source, assembledResponse: null }, null, null],
      [{ ...source, retainedToolCalls: null }, 'real safe partial', null],
      [{ ...source, assembledResponse: [], retainedToolCalls: [] }, '', ''],
      [{ ...source, assembledResponse: null, retainedToolCalls: null }, null, null],
    ] as const) {
      const saved = prepareMaintenanceResponse(value), before = canonicalJson(saved), op = measureCallOutput(cold(saved), meter)
      expect(await op).toEqual({
        reasoningTokens: reason === null ? null : reason === '' ? 0 : literal(reason),
        visibleOutputTokens: visible === null ? null : visible === '' ? 0 : literal(visible),
      })
      await op.actual; expect(canonicalJson(saved)).toBe(before)
    }
  })

  it('rejects corrupted unknown evidence before IO and preserves caller cancellation without borrowing other work', async () => {
    const count = vi.spyOn(meter, 'countOutput')
    const unknown = { ...known(), streamOutcome: { responseEvidence: { lineage: 'unknown', providerUsage: null } } }
    for (const damaged of [{ ...unknown, assembledResponse: 'old raw string' },
      { ...unknown, streamOutcome: { responseEvidence: { lineage: 'unknown', providerUsage: { inputTokens: 0, outputTokens: 0, extra: true } } } },
      { ...unknown, retainedToolCalls: [{ blockOrdinal: 4, id: 'id', name: null, arguments: '{' }] }]) {
      const op = Reflect.apply(measureCallOutput, undefined, [damaged, meter])
      await expect(op).rejects.toBeDefined(); await op.actual
    }
    const cancelled = new AbortController(), cause = new Error('Unknown-output caller already left'); cancelled.abort(cause)
    const source = prepareMaintenanceResponse({ streamOutcome: {}, assembledResponse: null, retainedToolCalls: null, replayMessage: null }), op = measureCallOutput(source, meter, cancelled.signal)
    await expect(op).rejects.toBe(cause); await op.actual
    expect(count).not.toHaveBeenCalled()
    expect(await meter.countRequest({ messages: [user('healthy after strict evidence rejection')], tools: [] })).toBeGreaterThan(0)
  })

  it('fixes both components before the first Native method can reenter and mutate caller response', async () => {
    const source = { ...structuredClone(known()) }, original = meter.countOutput.bind(meter)
    let mutated = false
    vi.spyOn(meter, 'countOutput').mockImplementation((items, signal) => {
      if (!mutated) { mutated = true; source.assembledResponse = [{ type: 'text', text: 'later content' }]; source.retainedToolCalls = null }
      return original(items, signal)
    })
    const result = await measureCallOutput(source, meter)
    expect(mutated).toBe(true)
    expect(result).toEqual({ reasoningTokens: literal('11'), visibleOutputTokens: literal('22') })
  })

  it('fails malformed/unmeasurable sources before IO and never fills unknown/zero after tokenizer or invariant failure', async () => {
    const count = vi.spyOn(meter, 'countOutput')
    const damaged = [{ ...known(), assembledResponse: 'old shape' },
      { ...known(), retainedToolCalls: [{ blockOrdinal: 100, id: null, name: null, arguments: '{}' }] },
      { ...known(), retainedToolCalls: [{ blockOrdinal: 0, id: null, name: null, arguments: '\ud800' }] },
      { ...known(), assembledResponse: [{ type: 'file', attachment: { attachmentId: 'f', name: 'file', bytes: 1 } }] },
    ]
    for (const value of damaged) {
      const op = measureCallOutput(value as unknown as MaintenanceResponse, meter)
      await expect(op).rejects.toBeInstanceOf(TypeError); await op.actual
    }
    expect(count).not.toHaveBeenCalled()
    const abort = new AbortController(), cause = new Error('already cancelled'); abort.abort(cause)
    const cancelled = measureCallOutput(known(), meter, abort.signal)
    await expect(cancelled).rejects.toBe(cause); await cancelled.actual
    expect(count).not.toHaveBeenCalled()
    expect(await meter.countRequest({ messages: [user('still healthy')], tools: [] })).toBeGreaterThan(0)
  })
})

const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
/** Real Node pipe fixture. Windows gates real close delivery, POSIX holds termination itself.
 * Functional encoding above continues to use the actual platform-native binary. */
async function controlled(replies?: readonly string[]) {
  const directory = await mkdtemp(join(fixtureDirectory, 'call-output-io-')), executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', replies, log, permit, pid: join(directory, 'pid'), terminationPermit, terminationObserved }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, async inputs() { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as unknown) },
    allow: (n: number) => writeFile(permit, String(n)), stopping: () => readFile(terminationObserved, 'utf8'), exit: () => writeFile(terminationPermit, 'exit'),
    async dispose() { await writeFile(terminationPermit, 'exit'); await meter.dispose() } }
}

describe('local output aggregate through controlled actual Native exits', () => {
  it('proves unknown output never issued Native work while another session owns the active slot', async () => {
    const f = await controlled()
    try {
      const active = f.meter.countRequest({ messages: [user('44')], tools: [] }); await expect.poll(f.inputs).toHaveLength(1)
      const source = prepareMaintenanceResponse({ streamOutcome: {}, assembledResponse: null, retainedToolCalls: null, replayMessage: null })
      const op = measureCallOutput(source, f.meter)
      expect(await op).toEqual({ reasoningTokens: null, visibleOutputTokens: null }); await op.actual
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1); expect(await active).toBe(44); await active.actual
      expect(await f.inputs()).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('keeps sent reasoning responsibility after cancellation while the queued visible operation never sends', async () => {
    const f = await controlled(), cancellation = new AbortController(), cause = new Error('waiter left')
    try {
      const op = measureCallOutput(known(), f.meter, cancellation.signal), result = outcome(op), actual = pending(op.actual)
      await expect.poll(f.inputs).toHaveLength(1)
      cancellation.abort(cause); expect(await result).toBe(cause); expect(actual.settled).toBe(false)
      const other = f.meter.countRequest({ messages: [user('33')], tools: [] })
      await f.allow(1); await op.actual
      await expect.poll(f.inputs).toHaveLength(2)
      await f.allow(2); expect(await other).toBe(33); await other.actual
      expect(JSON.stringify(await f.inputs())).not.toContain('"text":"22"')
    } finally { await f.dispose() }
  })

  it('does not wait on another session active slot when both output operations cancel while queued', async () => {
    const f = await controlled(), cancellation = new AbortController(), cause = new Error('queued waiter left')
    try {
      const active = f.meter.countRequest({ messages: [user('44')], tools: [] }); await expect.poll(f.inputs).toHaveLength(1)
      const op = measureCallOutput(known(), f.meter, cancellation.signal), result = outcome(op)
      cancellation.abort(cause); expect(await result).toBe(cause); await op.actual
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1); expect(await active).toBe(44); await active.actual
    } finally { await f.dispose() }
  })

  it('joins the second issued output exit after the first reply and preserves late malformed-response failure', async () => {
    const f = await controlled(['{"tokens":11}\n', '{"tokens":"bad"}\n']), cancellation = new AbortController(), cause = new Error('left during visible reply')
    try {
      const op = measureCallOutput(known(), f.meter, cancellation.signal), result = outcome(op), actual = pending(op.actual)
      await expect.poll(f.inputs).toHaveLength(1); await f.allow(1)
      await expect.poll(f.inputs).toHaveLength(2)
      expect(actual.settled).toBe(false)
      cancellation.abort(cause); expect(await result).toBe(cause)
      await f.allow(2); await expect.poll(f.stopping).toBe('received')
      expect(actual.settled).toBe(false)
      await f.exit(); const failure = await outcome(op.actual)
      expect(failure).toMatchObject({ message: 'invalid context meter reply', cause: expect.any(TypeError) })
      expect(() => f.meter.assertUsable()).toThrow(failure as Error)
    } finally { await f.dispose() }
  })
})
