import { fixtureDirectory } from './fixture-directory.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { fixedContextFixture } from './fixed-context-fixture.js'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createDeveloperMessage, createSystemMessage, fileHandleText, createToolResultMessage, createUserMessage, ToolCallId,ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { controlOverrides } from './storage/control-overrides-fixture.js'
import type { FileBlock, ImageBlock, RequestMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterContext } from '../src/measurement/context-meter.js'
import { inspectFixedContextPlan, measureFixedBlockReadings, measureCapturedModelContext, prepareFixedContextInput } from '../src/measurement/fixed-context-readings.js'
import type { FixedBlockReadingsInput } from '../src/measurement/fixed-context-readings.js'
import { readShutterProjectionSource, projectShutterContext, ShutterProjectionMetadata } from '../src/source/shutter-context-projection.js'

import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { CapturedBlock } from '../src/storage/maintenance/block-types.js'
import type { RawRef } from '../src/storage/core/source-types.js'

const hash = Buffer.alloc(32, 7).toString('base64url')
const route = { provider: 'fixed', model: 'recipe', replayState: {} }
const user = (text: string): UserMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const tool = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const options = nativeArtifacts.meter
let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(options) })
afterAll(async () => { await meter.dispose() })

/** Independently written complete counterfactual content, without the production hypothesis builder. */
function summary(number: number, representation: 'reduced' | 'minimal', text: string): RequestMessage {
  const identity = `${number}|${hash.slice(0, 8)}|${representation}`
  return { role: 'user', content: [{ type: 'text', text: `<shutter_block_start:${identity}>\n${text}\n<shutter_block_end:${identity}>` }] }
}
function publicContext(f: ReturnType<typeof fixedContextFixture>) {
  return new ShutterProjectionMetadata(f.input.rawPrefix).capturePublic(f.session)
}

function full(input: FixedBlockReadingsInput): MeterContext {
  return { ...input.controls, messages: projectShutterContext(input.surface, input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(input.rawPrefix[seq]!)).nodes.map(node => node.message) }
}

/** Dedicated protocol actor for aggregate responsibility; raw configuration/input/permit traces
 * remain available throughout this suite. POSIX holds termination; Windows gates real close-proof delivery. */
async function controlled(reply?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, 'fixed-context-operations-'))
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
const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

describe('hot fixed model context without original-body IO', () => {
  it.each([
    { name: 'active-only default', controls: { tools: [] } },
    { name: 'explicit empty series and system', controls: { tools: [], toolHistory: { tools: [], updates: [] }, system: '', reasoningEffort: 'none' as const } },
    { name: 'tools, effort and one-shot system', controls: { tools: [tool], toolHistory: { tools: [tool], updates: [] }, system: 'one-shot 你好', reasoningEffort: 'high' as const } },
  ])('matches the sole cold I for $name with real gap/start, null and tool/reasoning sources', async ({ controls }) => {
    const callId = ToolCallId('hot-fixed-read')
    const f = fixedContextFixture({ extraMembers: true, leadingHidden: true, controls, body: [
      createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'plain developer injection' }] }),
      createAssistantMessage({ source: route, content: [{ type: 'reasoning', text: 'actual reasoning' }, { type: 'text', text: 'visible' },
        { type: 'tool-call', id: callId, name: 'read', arguments: '{"path":"α"}' }] }),
      createToolResultMessage({ callId, content: [{ type: 'text', text: 'actual result' }], isError: false }),
    ] })
    const overrides = controlOverrides({ purpose: 'compaction' })
    const before = JSON.stringify(f.input)
    const surface = publicContext(f)
    expect(surface.sources.map(source => source.seq)).toEqual(f.input.surface.nodes.map(node => node.seq))
    const operation = measureCapturedModelContext(f.input.capture, surface, f.input.controls, overrides, meter)
    const result = await operation; await operation.actual
    const cold = await measureFixedBlockReadings({ ...f.input, controlOverrides: overrides, targets: [] }, meter)
    expect(result).toEqual(cold.context)
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(Object.isFrozen(result)).toBe(true)
    expect(JSON.stringify(f.input)).toBe(before)
    const again = await measureCapturedModelContext(f.input.capture, publicContext(f), f.input.controls, overrides, meter)
    expect(again).toEqual(result); expect(again).not.toBe(result)
    expect(again).not.toHaveProperty('activityId') // Shared encoding does not allocate/reuse a fact identity.
  })

  it('detaches its live source and all controls before a real file resolver reenters', async () => {
    const file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as FileBlock['attachment']['attachmentId'], name: 'hot.txt', bytes: 12 } }
    const f = fixedContextFixture({ body: [createUserMessage({ source: { kind: 'user' }, content: [file] })] })
    const surface = structuredClone(publicContext(f)), controls = { tools: [structuredClone(tool)], system: 'original system', reasoningEffort: 'high' as const }
    const capture = { ...f.input.capture }, expectedSurface = structuredClone(surface), expectedControls = structuredClone(controls)
    const text = (ref: FileBlock['attachment']) => `${ref.name} (${ref.bytes})`
    let reentered = false
    const actual = new ContextMeter(options, ref => {
      reentered = true
      capture.basisActivityId = activityBasis(900)
      controls.system = 'drifted system '.repeat(90)
      controls.tools[0]!.description = 'drifted tools '.repeat(70)
      for (const message of surface.messages) for (const block of message.content) {
        if (block.type === 'text') block.text = 'drifted text'
        if (block.type === 'file') Object.assign(block.attachment, { name: 'drifted.txt', bytes: 999 })
      }
      return text(ref)
    }), oracle = new ContextMeter(options, text)
    try {
      const reading = await measureCapturedModelContext(capture, surface, controls, null, actual)
      const expected = await measureCapturedModelContext(f.input.capture, expectedSurface, expectedControls, null, oracle)
      expect(reentered).toBe(true); expect(reading).toEqual(expected)
      expect(reading.basisActivityId).toBe(f.input.capture.basisActivityId)
    } finally { await actual.dispose(); await oracle.dispose() }
  })

  it('rejects empty ordinary input or a missing/mismatched source before Native and leaves the meter usable', async () => {
    const f = fixedContextFixture(), count = vi.spyOn(meter, 'countRequest')
    try {
      const missing = measureCapturedModelContext({ ...f.input.capture, dependsOnActivityId: null }, publicContext(f), f.input.controls, null, meter)
      await expect(missing).rejects.toThrow('real processed raw'); await missing.actual
      const empty = measureCapturedModelContext(f.input.capture, { ...publicContext(f), messages: [], sourceSeqs: [], sources: [], boundaries: [] }, f.input.controls, null, meter)
      await expect(empty).rejects.toThrow('nonempty'); await empty.actual
      const mismatched = measureCapturedModelContext({ ...f.input.capture, rawEnd: rawCut(f.input.capture.rawEnd + 1) }, publicContext(f), f.input.controls, null, meter)
      await expect(mismatched).rejects.toThrow('fixed basis'); await mismatched.actual
      expect(count).not.toHaveBeenCalled()
      expect((await measureCapturedModelContext(f.input.capture, publicContext(f), f.input.controls, null, meter)).inputTokens).toBeGreaterThan(0)
    } finally { count.mockRestore() }
  })

  it('cancels an unissued hot reading without releasing another operation’s active Native slot', async () => {
    const f = fixedContextFixture(), actor = await controlled('{"tokens":11}\n'), cancel = new AbortController()
    try {
      const active = actor.meter.countRequest({ messages: [{ role: 'user', content: [{ type: 'text', text: '11' }] }], tools: [] })
      await expect.poll(actor.inputs).toHaveLength(1)
      const queued = measureCapturedModelContext(f.input.capture, publicContext(f), f.input.controls, null, actor.meter, cancel.signal)
      const result = outcome(queued)
      cancel.abort('queued hot waiter left')
      expect(await result).toBe('queued hot waiter left'); await queued.actual
      expect(await actor.inputs()).toHaveLength(1)
      const next = measureCapturedModelContext(f.input.capture, publicContext(f), f.input.controls, null, actor.meter)
      await actor.allow(1); await active; await active.actual
      await expect.poll(actor.inputs).toHaveLength(2)
      await actor.allow(2); expect((await next).inputTokens).toBe(11); await next.actual
    } finally { await actor.dispose() }
  })

  it('preserves a late malformed response until the cancelled hot operation’s actual child exit', async () => {
    const f = fixedContextFixture(), actor = await controlled('{"tokens":-1}\n'), cancel = new AbortController()
    try {
      const operation = measureCapturedModelContext(f.input.capture, publicContext(f), f.input.controls, null, actor.meter, cancel.signal)
      const result = outcome(operation), actual = outcome(operation.actual), exited = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      cancel.abort('sent hot waiter left'); expect(await result).toBe('sent hot waiter left')
      await actor.allow(1); await expect.poll(actor.stopping).toBe('received')
      const future = actor.meter.hash(['not issued']), failure = await outcome(future); await future.actual
      expect(failure).toMatchObject({ message: 'invalid context meter reply' })
      expect(exited.settled).toBe(false)
      await actor.exit(); expect(await actual).toBe(failure)
    } finally { await actor.dispose() }
  })
})

describe('fixed-source whole-context block readings', () => {
  it('prepares the same detached I and target coverage used by the sole whole-plan producer', async () => {
    const f = fixedContextFixture({ prefix: false, extraMembers: true, leadingHidden: true,
      controls: { tools: [tool], reasoningEffort: 'high', system: 'one-shot control prefix' } })
    const original = JSON.stringify(f.input), prepared = prepareFixedContextInput(f.input, [f.captured])
    const plan = await inspectFixedContextPlan({ ...f.input, choices: [{ captured: f.captured, prepared: f.prepared, targetRepresentation: 'hidden' }] }, meter)
    const actual = await meter.inspect({ inputs: [prepared], comparisons: [] })
    expect(prepared.id).toBe('I'); expect(prepared.context?.system).toBe('one-shot control prefix')
    expect(actual.inputs[0]!.inputHash).toBe(plan.inputHash)
    expect(actual.inputs[0]!.inputTokens).toBe(plan.inputTokens)
    expect(actual.inputs[0]!.blocks).toEqual(plan.coverage)
    expect(Object.isFrozen(prepared)).toBe(true); expect(Object.isFrozen(prepared.context?.messages[0]?.content)).toBe(true)
    expect(JSON.stringify(f.input)).toBe(original)
  })

  it('rejects obsolete object or malformed control differences before issuing native work', async () => {
    const inspect = vi.spyOn(meter, 'inspect'), prefix = vi.spyOn(meter, 'countPrefix')
    try {
      for (const controlOverrides of [{ reasoningEffort: 'high' }, undefined, 'not-json', '{"set":{},"omit":[]}']) {
        const f = fixedContextFixture()
        Object.assign(f.input, { controlOverrides }) // Intentionally invalid external current-format input.
        const operation = measureFixedBlockReadings(f.input, meter)
        await expect(operation).rejects.toBeInstanceOf(Error)
        await operation.actual
      }
      expect(inspect).not.toHaveBeenCalled(); expect(prefix).not.toHaveBeenCalled()
    } finally { inspect.mockRestore(); prefix.mockRestore() }
    const valid = fixedContextFixture(), operation = measureFixedBlockReadings(valid.input, meter)
    expect((await operation).context.controlOverrides).toBe(valid.input.controlOverrides)
    await operation.actual
  })

  it('measures four full hypotheses and an independent prefix while keeping signed x and remaining hidden context', async () => {
    const f = fixedContextFixture(), before = structuredClone(f.input.capture)
    const context = full(f.input), result = await measureFixedBlockReadings(f.input, meter)
    const block = result.blocks[0]!, start = 1, end = context.messages.length - 2
    const withMessages = (messages: readonly RequestMessage[]) => ({ ...context, messages })
    expect(result.context).toEqual({ dependsOnActivityId: f.input.capture.dependsOnActivityId, basisActivityId: 1_000,
      controlOverrides: f.input.controlOverrides, inputTokens: await meter.countRequest(context) })
    expect(block.rawContextTokens).toBe(result.context.inputTokens)
    expect(block.reducedContextTokens).toBe(await meter.countRequest(withMessages([
      ...context.messages.slice(0, start), summary(1, 'reduced', f.prepared.reduced), ...context.messages.slice(end),
    ])))
    expect(block.minimalContextTokens).toBe(await meter.countRequest(withMessages([
      ...context.messages.slice(0, start), summary(1, 'minimal', f.prepared.minimal), ...context.messages.slice(end),
    ])))
    expect(block.hiddenContextTokens).toBe(await meter.countRequest(withMessages([...context.messages.slice(0, start), ...context.messages.slice(end)])))
    expect(block.hiddenContextTokens).toBeGreaterThan(0)
    expect(block.rawContextTokens - block.reducedContextTokens!).toBeLessThan(0)
    expect(block.prefixContextTokens).toBe(await meter.countPrefix(withMessages(context.messages.slice(0, start))))
    expect(block.prefixContextTokens).not.toBe(result.coverage[0]!.start)
    expect(f.input.capture).toEqual(before)
    expect(Object.isFrozen(result.blocks[0])).toBe(true)
  })

  it.each(['raw', 'reduced', 'minimal'] as const)('retains nonempty full-token coverage for legal visible %s with filtered developer/gap/null/hidden neighbors', async representation => {
    const developer = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'active-only filters this injection' }] })
    const f = fixedContextFixture({ representation, prefix: false, leadingHidden: true, extraMembers: true, tail: false,
      body: [developer], controls: { tools: [tool], reasoningEffort: 'high', system: 'global system is outside the block' } })
    const context = full(f.input), projection = projectShutterContext(f.input.surface, f.input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.input.rawPrefix[seq]!))
    expect(f.input.surface.nodes.some(node => node.message === null)).toBe(true)
    expect(f.originalNodes[1]!.message).toBeNull()
    if (representation === 'raw') expect(context.messages.some(message => message.role === 'developer')).toBe(true)
    const result = await measureFixedBlockReadings(f.input, meter), coverage = result.coverage[0]!
    expect(coverage.id).toBe(String(f.captured.block.blockNumber))
    expect(projection.blocks.find(block => block.blockNumber === f.captured.block.blockNumber)!.representation).toBe(representation)
    expect(coverage.start).not.toBeNull(); expect(coverage.end).not.toBeNull()
    expect(coverage.ranges.length).toBeGreaterThan(0)
    for (const range of coverage.ranges) {
      expect(range.start).toBeGreaterThanOrEqual(0)
      expect(range.end).toBeGreaterThan(range.start)
      expect(range.end).toBeLessThanOrEqual(result.context.inputTokens)
    }
    expect(coverage.start).toBe(coverage.ranges[0]!.start)
    expect(coverage.end).toBe(coverage.ranges.at(-1)!.end)
    const explicit = await meter.inspect({ inputs: [{ id: 'I', context, blocks: [{ id: coverage.id,
      messageIndices: projection.blocks.find(block => block.blockNumber === f.captured.block.blockNumber)!.messageIndices }] }], comparisons: [] })
    expect(explicit.inputs[0]!.blocks).toEqual([coverage])
  })

  it('keeps generic filtered-only member coverage null without treating a legal visible block as empty', async () => {
    const developer = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'filtered plain developer' }] })
    const context: MeterContext = { messages: [developer, user('actual surviving input')], tools: [] }
    const result = await meter.inspect({ inputs: [{ id: 'I', context, blocks: [
      { id: 'filtered-members', messageIndices: [0] }, { id: 'actual-user', messageIndices: [1] },
    ] }], comparisons: [] })
    expect(result.inputs[0]!.blocks[0]).toEqual({ id: 'filtered-members', ranges: [], start: null, end: null })
    expect(result.inputs[0]!.blocks[1]!.ranges.length).toBeGreaterThan(0)
    expect(result.inputs[0]!.blocks[1]!.start).not.toBeNull()
    expect(result.inputs[0]!.blocks[1]!.end).not.toBeNull()
  })

  it.each(['raw', 'reduced'] as const)('proves tags alone give legal visible %s nonempty coverage without gap/body text', async representation => {
    const developer = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'filtered-only body' }] })
    const f = fixedContextFixture({ representation, prefix: false, leadingHidden: true, extraMembers: false, tail: false,
      body: [developer], reduced: '', controls: { tools: [], system: 'global system is not a target member' } })
    const context = full(f.input), selected = projectShutterContext(f.input.surface, f.input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.input.rawPrefix[seq]!)).blocks[0]!
    expect(f.originalNodes.map(node => node.message?.role)).toEqual(['user', 'developer', 'user'])
    if (representation === 'reduced') {
      expect(f.prepared.reduced).toBe('')
      expect(context.messages).toHaveLength(1)
      expect(context.messages[0]!.content).toEqual([{ type: 'text', text: `<shutter_block_start:2|${hash.slice(0, 8)}|reduced>\n\n<shutter_block_end:2|${hash.slice(0, 8)}|reduced>` }])
    }
    const measured = await meter.inspect({ inputs: [{ id: 'I', context, blocks: [{ id: 'D', messageIndices: selected.messageIndices }] }], comparisons: [] })
    const coverage = measured.inputs[0]!.blocks[0]!
    expect(coverage.ranges.length).toBeGreaterThan(0)
    expect(coverage.start).not.toBeNull(); expect(coverage.end).not.toBeNull()
    for (const range of coverage.ranges) {
      expect(range.start).toBeGreaterThanOrEqual(0)
      expect(range.end).toBeGreaterThan(range.start)
      expect(range.end).toBeLessThanOrEqual(measured.inputs[0]!.inputTokens)
    }
    const producer = await measureFixedBlockReadings(f.input, meter)
    expect(producer.coverage[0]!.ranges).toEqual(coverage.ranges)
  })

  it('reads empty independent prefix and empty hidden remainder through the same full recipe controls', async () => {
    const f = fixedContextFixture({ prefix: false, tail: false }), result = await measureFixedBlockReadings(f.input, meter), block = result.blocks[0]!
    const empty = { ...f.input.controls, messages: [] }
    expect(block.prefixContextTokens).toBe(await meter.countPrefix(empty))
    expect(block.hiddenContextTokens).toBe(await meter.countPrefix(empty))
    expect(block.hiddenContextTokens).toBeGreaterThan(0)
    const plan = await inspectFixedContextPlan({ ...f.input, choices: [{ captured: f.captured, targetRepresentation: 'hidden', prepared: f.prepared }] }, meter)
    expect(plan.planTokens).toBe(block.hiddenContextTokens)
    expect(plan.rewritePosition).toBeGreaterThan(0)
    expect(plan.rewritePosition).not.toBe(block.prefixContextTokens)
    expect(plan.rewritePosition).not.toBe(plan.inputTokens - plan.planTokens)
  })

  it.each(['reduced', 'minimal'] as const)('reconstructs original %s-source raw with a real gap/start and preserves nonmonotone surface seqs', async representation => {
    const f = fixedContextFixture({ representation, extraMembers: true, leadingHidden: true }), context = full(f.input)
    const result = await measureFixedBlockReadings(f.input, meter), block = result.blocks[0]!
    const start = f.originalNodes.find(node => node.message !== null && readBlockTag(node.message)?.kind === 'shutter-block-start')!
    const original = [start.message!, ...f.originalNodes.filter(node => node !== start && node.message !== null).map(node => node.message!)]
    expect(block.sourceRepresentation).toBe(representation)
    expect(block[representation === 'reduced' ? 'reducedContextTokens' : 'minimalContextTokens']).toBe(result.context.inputTokens)
    expect(block.rawContextTokens).toBe(await meter.countRequest({ ...context, messages: [context.messages[0]!, ...original, ...context.messages.slice(-2)] }))
    expect(f.captured.sources.raw[0]!.seq).toBe(f.captured.block.startTagSeq)
    expect(f.input.surface.nodes[1]!.seq).toBeGreaterThan(f.input.surface.nodes.at(-1)!.seq)
  })

  it('leaves unprepared reduced/minimal/rating absent and permits only a genuinely referenced late first hypothesis', async () => {
    const f = fixedContextFixture({ prepared: false }), first = await measureFixedBlockReadings(f.input, meter)
    expect(first.blocks[0]).toMatchObject({ ratingActivityId: null, reducedContextTokens: null, minimalContextTokens: null, sourceRepresentation: 'raw' })
    const prepared = { ...f.prepared, summary: { ...f.prepared.summary, completionActivityId: activityId(1_200) },
      rating: { ...f.prepared.rating, activityId: activityId(1_200) } }
    const later = await measureFixedBlockReadings({ ...f.input, targets: [{ ...f.material, prepared }] }, meter)
    expect(later.context).toEqual(first.context)
    expect(later.blocks[0]!.ratingActivityId).toBe(1_200)
    expect(first.blocks[0]!.reducedContextTokens).toBeNull()
    expect(f.captured.block.summary).toBeNull()
    await expect(measureFixedBlockReadings({ ...f.input, targets: [{ ...f.material, prepared: f.prepared }] }, meter))
      .rejects.toThrow('accepted after its basis')
  })

  it('uses a real hidden/null predecessor for gap ownership and keeps null raw members in their full source range', async () => {
    const f = fixedContextFixture({ leadingHidden: true, extraMembers: true, body: [user('body Z'), createSystemMessage('')] })
    const before = structuredClone(f.captured.sources), result = await measureFixedBlockReadings(f.input, meter)
    const projection = projectShutterContext(f.input.surface, f.input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.input.rawPrefix[seq]!))
    expect(projection.nodes[1]!.seq).toBe(f.captured.block.startTagSeq)
    expect(projection.nodes.slice(2, 4).map(node => node.message.content[0])).toEqual([
      { type: 'text', text: 'body X' }, { type: 'text', text: 'body Y' },
    ])
    expect(f.input.surface.nodes.some(node => node.message === null && node.seq > f.captured.block.endTagSeq!)).toBe(true)
    expect(f.captured.sources.raw.length).toBeGreaterThan(projection.blocks[0]!.messageIndices.length)
    expect(result.blocks[0]!.blockNumber).toBe(2)
    expect(result.context.inputTokens).toBe(await meter.countRequest(full(f.input)))
    expect(f.captured.sources).toEqual(before)
    const nullSeq = f.input.surface.nodes.find(node => node.message === null && f.captured.sources.raw.some(ref => ref.seq === node.seq))!.seq
    Object.assign(f.captured.sources, { raw: f.captured.sources.raw.filter(ref => ref.seq !== nullSeq) })
    await expect(measureFixedBlockReadings(f.input, meter)).rejects.toThrow('unchanged original member')
  })

  it('preserves fixed tools, reasoning and real call/result groups in every complete hypothesis', async () => {
    const callId = ToolCallId('fixed-read-tool'), body = [
      user('question'), createAssistantMessage({ source: route, content: [{ type: 'reasoning', text: 'reasoning kept with tools' },
        { type: 'text', text: 'calling' }, { type: 'tool-call', id: callId, name: 'read', arguments: '{}' }] }),
      createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'actual tool output' }] }),
      createAssistantMessage({ source: route, content: [{ type: 'text', text: 'answer' }] }),
    ]
    const f = fixedContextFixture({ body }), context = full(f.input), result = await measureFixedBlockReadings(f.input, meter)
    expect(result.context.inputTokens).toBe(await meter.countRequest(context))
    expect(result.blocks[0]!.hiddenContextTokens).toBe(await meter.countRequest({ ...context, messages: [context.messages[0]!, ...context.messages.slice(-2)] }))
    expect(result.context.inputTokens).not.toBe(await meter.countRequest({ ...context, tools: [] }))
  })

  it('never enumerates unrequested old samples or changes the first fixed volume identity', async () => {
    const f = fixedContextFixture({ prepared: false })
    const noTargets = await measureFixedBlockReadings({ ...f.input, targets: [] }, meter)
    expect(noTargets.blocks).toEqual([])
    expect(f.captured.block.volumeMeasurementActivityId).toBeNull()
    expect(f.captured.block.sample).toBeNull()
    const sampled = await measureFixedBlockReadings(f.input, meter)
    expect(sampled.blocks).toHaveLength(1)
    expect(sampled.blocks[0]).not.toHaveProperty('activityId')
    expect(sampled.blocks[0]).not.toHaveProperty('volumeMeasurementActivityId')
    expect(f.captured.block.volumeMeasurementActivityId).toBeNull() // Calculation is not the writer's acceptance.
    // A previously accepted first sample may share these numeric readings; its fact identity remains
    // 500 when another legitimate check requests a new hypothetical reading against the same content.
    Object.assign(f.captured.block, { volumeMeasurementActivityId: activityId(500) })
    const old = structuredClone(f.input.capture)
    const next = await measureFixedBlockReadings(f.input, meter)
    expect(next.blocks).toEqual(sampled.blocks)
    expect(f.input.capture).toEqual(old)
    expect(f.captured.block.volumeMeasurementActivityId).toBe(500)
  })

  it('measures only the whole final plan without re-running the original four-tier samples', async () => {
    const f = fixedContextFixture(), before = structuredClone(f.input.capture)
    const inspect = vi.spyOn(meter, 'inspect'), prefix = vi.spyOn(meter, 'countPrefix')
    try {
      const result = await inspectFixedContextPlan({ ...f.input, choices: [{ captured: f.captured, targetRepresentation: 'minimal', prepared: f.prepared }] }, meter)
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(prefix).not.toHaveBeenCalled()
      expect(result.inputTokens).toBeGreaterThan(0)
      expect(result.planTokens).toBeGreaterThan(0)
      expect(f.input.capture).toEqual(before)
    } finally { inspect.mockRestore(); prefix.mockRestore() }
  })

  it('measures one complete multi-target plan in model order while retaining an unselected block and its gap', async () => {
    const f = fixedContextFixture({tail:false}), session = f.session
    const append = (message: UserMessage) => session.append('user/message', message, { surfaceOp: 'append' })
    const middleStart = append(createBlockStart(2, Buffer.alloc(32, 8).toString('base64url')))
    const betweenGap = user('following open-block body');append(betweenGap)
    const middleBody = append(user('unselected middle block 你好😀'))
    const middleEnd = append(createBlockEnd(readBlockTag(deriveEventMessage(middleStart)!)!))
    const thirdHash = Buffer.alloc(32, 9).toString('base64url')
    const thirdStart = append(createBlockStart(3, thirdHash))
    const thirdRaw: SessionEvent[] = [thirdStart,
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' }),
      append(user('third block original after its true start')),
      append(user('selected third body')), append(createBlockEnd(readBlockTag(deriveEventMessage(thirdStart)!)!))]
    const fourthStart = append(createBlockStart(4, Buffer.alloc(32, 10).toString('base64url')))
    const tail = append(user('retained final open block'))
    const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(event.seq * 4 + 10), seq: rawSeq(event.seq),
      eventType: event.type, eventHash: canonicalJsonHash(event).hash })
    const thirdRefs = thirdRaw.map(ref)
    // One accepted summary batch rates both targets at its final target's seal history. Each block
    // still owns its own distinct seal/history; sharing a batch result does not share a seal PK.
    const prepared = { ...f.prepared, rating: { ...f.prepared.rating,
      foregroundHistoryMeasurementActivityId: activityId(219), ratedAtTokens: 200 } }
    Object.assign(f.captured.block, { rating: prepared.rating })
    const third: CapturedBlock = { block: { ...f.captured.block, blockNumber: blockNumber(3), hash: thirdHash,
      startTagSeq: rawSeq(thirdStart.seq), endTagSeq: thirdRefs.at(-1)!.seq,
      sealActivityId: activityId(220), foregroundHistoryMeasurementActivityId: activityId(219) },
    sources: { blockNumber: blockNumber(3), raw: thirdRefs, receipt: null } }
    const input: FixedBlockReadingsInput = { ...f.input, surface: modelSurfaceFixture(session), rawPrefix: session.snapshotEvents(), capture: { ...f.input.capture,
      rawEnd: rawCut(session.seq), dependsOnActivityId: ref(tail).activityId, blocks: [f.captured, third] },
    targets: [{ ...f.material, prepared }, { captured: third, rawModelNodes: null, prepared }] }
    // Already accepted samples come from an earlier fixed basis, not from this plan evaluation.
    const previous = await measureFixedBlockReadings({ ...input, capture: { ...input.capture, basisActivityId: activityBasis(900) } }, meter)
    for (const [index, captured] of input.capture.blocks.entries()) {
      const sample = { ...previous.blocks[index]!, activityId: activityId(950 + index),
        contextMeasurementActivityId: activityId(940), basisActivityId: activityBasis(900) }
      Object.assign(captured.block, { sample: sample, candidateMeasurementActivityId: sample.activityId,
        expiryActivityId: activityId(941 + index) })
    }
    const before = structuredClone(input.capture), context = full(input)
    // Independent complete plan: block 3 becomes hidden, block 1 minimal. Keep block 2's actual
    // start ahead of its old gap, all its body/end, and the final open body. Null adds no message.
    const plan: MeterContext = { ...input.controls, messages: [context.messages[0]!, summary(1, 'minimal', f.prepared.minimal),
      deriveEventMessage(middleStart)!, betweenGap, deriveEventMessage(middleBody)!, deriveEventMessage(middleEnd)!, deriveEventMessage(fourthStart)!, deriveEventMessage(tail)!] }
    const model = projectShutterContext(input.surface, input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(input.rawPrefix[seq]!))
    const oracleBlocks = [f.captured, third].map(captured => {
      const members = new Set<number>(captured.sources.raw.map(source => source.seq))
      return { id: String(captured.block.blockNumber), messageIndices: model.nodes.flatMap((node, index) => members.has(node.seq) ? [index] : []) }
    })
    const expected = await meter.inspect({ inputs: [{ id: 'I', context, blocks: oracleBlocks }, { id: 'plan', context: plan, blocks: [] }],
      comparisons: [{ id: 'rewrite', left: 'I', right: 'plan' }] })
    const inspect = vi.spyOn(meter, 'inspect'), prefix = vi.spyOn(meter, 'countPrefix')
    try {
      const result = await inspectFixedContextPlan({ ...input, choices: [
        { captured: third, targetRepresentation: 'hidden', prepared },
        { captured: f.captured, targetRepresentation: 'minimal', prepared },
      ] }, meter)
      expect(result).toMatchObject({ inputTokens: expected.inputs[0]!.inputTokens, planTokens: expected.inputs[1]!.inputTokens,
        inputHash: expected.inputs[0]!.inputHash, planHash: expected.inputs[1]!.inputHash,
        rewritePosition: expected.comparisons[0]!.firstDifferenceTokens })
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(inspect.mock.calls[0]![0].inputs).toHaveLength(2)
      expect(inspect.mock.calls[0]![0].inputs[0]!.blocks.map(block => block.id)).toEqual(['3', '1'])
      expect(result.coverage.map(block => block.id)).toEqual(['1', '3'])
      expect(result.coverage).toEqual(expected.inputs[0]!.blocks)
      expect(result.coverage.every(block => block.start !== null && block.end !== null && block.start < block.end)).toBe(true)
      expect(inspect.mock.calls[0]![0].comparisons).toEqual([{ id: 'rewrite', left: 'I', right: 'plan' }])
      expect(prefix).not.toHaveBeenCalled()
      expect(input.capture).toEqual(before)
    } finally { inspect.mockRestore(); prefix.mockRestore() }
  })

  it('keeps a captured input independent of future real DSH messages and block starts', async () => {
    const f = fixedContextFixture(), expected = await meter.countRequest(full(f.input)), rawEnd = f.input.capture.rawEnd
    f.session.append('user/message', createBlockStart(2, Buffer.alloc(32, 8).toString('base64url')), { surfaceOp: 'append' })
    f.session.append('user/message', user('future input'), { surfaceOp: 'append' })
    const result = await measureFixedBlockReadings(f.input, meter)
    expect(f.session.seq).toBeGreaterThan(rawEnd)
    expect(result.context.inputTokens).toBe(expected)
    expect(result.blocks[0]!.sourceRepresentation).toBe('raw')
  })

  it.each(['raw', 'reduced'] as const)('fixes all necessary %s-source bodies/controls before a file resolver reenters', async representation => {
    const file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as FileBlock['attachment']['attachmentId'],
      name: 'fixed-notes.txt', bytes: 12 } }
    const f = fixedContextFixture({ representation, body: [createUserMessage({ source: { kind: 'user' }, content: [file] })] })
    const controls: FixedBlockReadingsInput['controls'] = { tools: [structuredClone(tool)],
      toolHistory: { tools: [structuredClone(tool)], updates: [] }, reasoningEffort: 'high' }
    const surface = structuredClone(f.input.surface), rawModelNodes = f.material.rawModelNodes === null ? null : structuredClone(f.material.rawModelNodes)
    const overrides=controlOverrides({reasoningEffort:ReasoningEffortId('high')}),changedOverrides=controlOverrides({reasoningEffort:ReasoningEffortId('low')})
    const input = { ...f.input, surface, controls, controlOverrides: overrides, targets: [{ ...f.material, rawModelNodes }] }
    const expectedInput = { ...input, surface: structuredClone(surface), controls: structuredClone(controls),
      controlOverrides: structuredClone(overrides), targets: [{ ...input.targets[0]!, rawModelNodes: rawModelNodes === null ? null : structuredClone(rawModelNodes) }] }
    const text = (ref: FileBlock['attachment']) => `file ${ref.name} (${ref.bytes} bytes)`
    let reentered = false
    const mutated = new ContextMeter(options, ref => {
      if (!reentered) {
        reentered = true
        Object.assign(controls.tools[0]!, { description: 'drifted tools '.repeat(70) })
        Object.assign(controls.toolHistory!.tools[0]!, { description: 'drifted history '.repeat(60) })
        Object.assign(surface.nodes[0]!.message!.content[0]!, { text: 'drifted prefix '.repeat(80) })
        for (const node of [...surface.nodes, ...(rawModelNodes ?? [])]) if (node.message !== null) {
          for (const block of node.message.content) if (block.type === 'file') Object.assign(block.attachment, { name: 'drifted-file.txt', bytes: 999 })
        }
        input.controlOverrides=changedOverrides
      }
      return text(ref)
    }), oracle = new ContextMeter(options, text)
    try {
      const result = await measureFixedBlockReadings(input, mutated)
      const expected = await measureFixedBlockReadings(expectedInput, oracle)
      expect(reentered).toBe(true)
      expect(result).toEqual(expected)
      expect(result.context.controlOverrides).toBe(overrides)
      expect(Object.isFrozen(result.context)).toBe(true)
      expect(input.controlOverrides).toBe(changedOverrides)
    } finally { await mutated.dispose(); await oracle.dispose() }
  })

  it('fails missing identities, fixed ranges and changed accepted summary sources before issuing IO', async () => {
    const damaged: [string, (f: ReturnType<typeof fixedContextFixture>) => FixedBlockReadingsInput][] = [
      ['real processed raw source', f => ({ ...f.input, capture: { ...f.input.capture, dependsOnActivityId: null } })],
      ['real start identity', f => { Object.assign(f.captured.block, { startTagSeq: null }); return f.input }],
      ['real matching start/end', f => { Object.assign(f.captured.block, { startTagSeq: rawSeq(f.captured.block.startTagSeq! + 1) }); return f.input }],
      ['real start identity', f => { Object.assign(f.captured.block, { sealActivityId: null }); return f.input }],
      ['Hidden blocks', f => { Object.assign(f.captured.block, { representation: 'hidden' }); return f.input }],
      ['distinct block', f => ({ ...f.input, targets: [f.material, f.material] })],
      ['fixed basis', f => ({ ...f.input, surface: { ...f.input.surface, rawEnd: f.input.capture.rawEnd + 1 } })],
      ['Summary or rating changed', f => ({ ...f.input, targets: [{ ...f.material,
        prepared: { ...f.prepared, rating: { ...f.prepared.rating, activityId: activityId(301) } } }] })],
      ['exceeds the fixed context basis', f => { Object.assign(f.captured.block.rating!, { activityId: activityId(1_200) }); return f.input }],
      ['accepted summary', f => ({ ...f.input, targets: [{ ...f.material, prepared: null }] })],
    ]
    const inspect = vi.spyOn(meter, 'inspect'), prefix = vi.spyOn(meter, 'countPrefix')
    try {
      for (const [message, damage] of damaged) {
        const operation = measureFixedBlockReadings(damage(fixedContextFixture()), meter)
        await expect(operation).rejects.toThrow(message)
        await operation.actual
      }
      expect(inspect).not.toHaveBeenCalled()
      expect(prefix).not.toHaveBeenCalled()
    } finally { inspect.mockRestore(); prefix.mockRestore() }
    const f = fixedContextFixture({ representation: 'reduced', extraMembers: true, leadingHidden: true })
    await expect(measureFixedBlockReadings({ ...f.input, targets: [{ ...f.material,
      rawModelNodes: f.originalNodes.filter(node => Number(node.seq) !== f.captured.block.startTagSeq) }] }, meter)).rejects.toThrow('complete original membership')
  })

  it('lets a cancelled aggregate waiter leave while its sent inspection still owns native IO', async () => {
    const f = fixedContextFixture({ prefix: false, tail: false }), actor = await controlled(), abort = new AbortController()
    try {
      const operation = measureFixedBlockReadings(f.input, actor.meter, abort.signal), result = outcome(operation), actual = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      abort.abort('leave aggregate')
      expect(await result).toBe('leave aggregate')
      expect(actual.settled).toBe(false)
      expect(await actor.inputs()).toHaveLength(1)
      await actor.allow(1)
      await operation.actual
      expect(await actor.inputs()).toHaveLength(1) // The queued independent prefix was cancelled, not sent.
    } finally { await actor.dispose() }
  })

  it('keeps a late inspection failure observable through aggregate actual until real child close', async () => {
    const f = fixedContextFixture({ prefix: false, tail: false }), actor = await controlled('{"inputs":[],"comparisons":[]}\n'), abort = new AbortController()
    try {
      const operation = measureFixedBlockReadings(f.input, actor.meter, abort.signal), result = outcome(operation), actual = outcome(operation.actual)
      const exited = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      abort.abort('caller cancelled')
      expect(await result).toBe('caller cancelled')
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
})

/** Full-I four-tier attachment economics use the same current producer as ordinary measurements.
 * Reference metadata is controlled; this does not read attachment bytes or certify SQL acceptance. */
describe('fixed attachment economic readings', () => {
  it('uses the same file handle for full-context savings and the cached suffix sample', async () => {
    const signal = new AbortController().signal
    const file = (): FileBlock => ({ type: 'file', attachment: { attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'], name: '证据.txt', bytes: 123 } })
    const meter = new ContextMeter(options, ref => fileHandleText(ref, `/readonly/${ref.name}`))
    try {
      const body = createUserMessage({ source: { kind: 'user' }, content: [file(), { type: 'text', text: 'raw evidence '.repeat(80) }] })
      const f = fixedContextFixture({ body: [body] })
      const before = JSON.stringify(f.session.snapshotEvents())
      const operation = measureFixedBlockReadings(f.input, meter, signal)
      const samples = await operation; await operation.actual
      const messages = projectShutterContext(f.input.surface, f.input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.input.rawPrefix[seq]!)).nodes.map(node => ({ ...node.message, content: node.message.content.map(part => part.type === 'file'
        ? { type: 'text' as const, text: fileHandleText(part.attachment, `/readonly/${part.attachment.name}`) } : part) }))
      const ids = new Set(f.originalNodes.flatMap(node => node.message === null ? [] : [node.message.id]))
      const retained = messages.filter(message => !('id' in message) || !ids.has(message.id))
      const context = { ...f.input.controls, messages }, sample = samples.blocks[0]!
      expect(sample.rawContextTokens - sample.hiddenContextTokens).toBe(await meter.countRequest(context) - await meter.countRequest({ ...context, messages: retained }))
      const first = messages.findIndex(message => 'id' in message && ids.has(message.id))
      expect(sample.rawContextTokens - sample.prefixContextTokens).toBe(await meter.countRequest(context) - await meter.countPrefix({ ...context, messages: messages.slice(0, first) }))
      expect(JSON.stringify(f.session.snapshotEvents())).toBe(before)
    } finally { await meter.dispose() }
  })
  it('includes visual tokens in both economic savings and the fixed suffix sample', async () => {
    const signal = new AbortController().signal
    const image = (): ImageBlock => ({ type: 'image', attachment: { attachmentId: `sha256:${'cd'.repeat(32)}` as ImageBlock['attachment']['attachmentId'], width: 640, height: 480, mediaType: 'image/png', bytes: 123, name: '证据.png' } })
    const meter = new ContextMeter(options)
    try {
      const f = fixedContextFixture({ body: [createUserMessage({ source: { kind: 'user' }, content: [image(), { type: 'text', text: '原始细节' }] })] })
      const original = projectShutterContext(f.input.surface, f.input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.input.rawPrefix[seq]!)).nodes.map(node => node.message)
      const operation = measureFixedBlockReadings(f.input, meter, signal)
      const samples = await operation; await operation.actual
      const ids = new Set(f.originalNodes.flatMap(node => node.message === null ? [] : [node.message.id]))
      const retained = original.filter(message => !('id' in message) || !ids.has(message.id))
      const context = { ...f.input.controls, messages: original }, sample = samples.blocks[0]!
      expect(sample.rawContextTokens - sample.hiddenContextTokens).toBe(await meter.countRequest(context) - await meter.countRequest({ ...context, messages: retained }))
      expect(sample.rawContextTokens - sample.hiddenContextTokens).toBeGreaterThan(206)
      const first = original.findIndex(message => 'id' in message && ids.has(message.id))
      expect(sample.rawContextTokens - sample.prefixContextTokens).toBe(await meter.countRequest(context) - await meter.countPrefix({ ...context, messages: original.slice(0, first) }))
      expect(sample.rawContextTokens - sample.prefixContextTokens).toBeGreaterThan(206)
    } finally { await meter.dispose() }
  })
})
