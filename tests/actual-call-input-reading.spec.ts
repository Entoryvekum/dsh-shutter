import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAssistantMessage, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { measureActualCallInput, sameActualCallReferences } from '../src/measurement/actual-call-input-reading.js'
import type { ActualReferenceOwner } from '../src/measurement/actual-call-input-reading.js'
import type { RebuiltCallInput } from '../src/call/call-input-reconstruction.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterContext, MeterInspectionResult, MeterOperation } from '../src/measurement/types.js'
import type { ForegroundLiveReference } from '../src/source/foreground-source-owner.js'
import { nativeRequestControls } from '../src/call/request-controls.js'
import { activityBasis, activityId, rawCut, rawSeq, routeId } from '../src/storage/primitives.js'
import type { CallInputSource, CallReferenceCapture } from '../src/storage/accounting/call-types.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const value = (...messages: RequestMessage[]): RebuiltCallInput => ({ messages, controls: { tools: [], reasoningEffort: ReasoningEffortId('high') } })
const context = (input: RebuiltCallInput): MeterContext => ({ messages: input.messages, ...nativeRequestControls(input.controls) })
const options = nativeArtifacts.meter
const settlement = { activityId: activityId(201), seq: rawSeq(9), eventType: 'assistant/message', eventHash: 'a'.repeat(64) }
function source(start = 200, purpose: 'foreground' | 'summary' = 'foreground', pull: boolean | null = true): CallInputSource {
  const common = { startActivityId: activityId(start), routeId: routeId(1), originalPriceActivityId: activityId(140),
    basisActivityId: activityBasis(100), rawEnd: rawCut(start === 200 ? 4 : 20), generationOptions: {} }
  return purpose === 'foreground' ? { ...common, purpose, inputOverridePayloadId: null,
    end: pull === null ? null : { activityId: activityId(start + 1), kind: 'committed', pullObserved: pull } }
    : { ...common, purpose, taskStartActivityId: activityId(150), baseCallStartActivityId: null, parts: [],
      end: pull === null ? null : { activityId: activityId(start + 1), kind: 'complete', pullObserved: pull } }
}
function capture(inputs: readonly CallInputSource[] = [], cache?: CallReferenceCapture['cache'], hot?: CallReferenceCapture['hot']): CallReferenceCapture {
  return { basisActivityId: activityBasis(1_000), resetActivityId: activityId(1), routeId: routeId(1),
    adoptedPrice: { activityId: activityId(140), routeId: routeId(1), fixedCost: 0,
      tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 1, outputPrice: 1 }] }, inputs,
    cache: cache ?? { kind: 'none' }, hot: hot ?? { kind: 'no-prior' } }
}
const selected = (call: CallInputSource, observed = true): CallReferenceCapture['cache'] => ({ kind: 'call', callStartActivityId: call.startActivityId, qualification: observed ? 'observed' : 'uncertain' })
const hot = (tokens: number | null = null): CallReferenceCapture['hot'] => ({ kind: 'call', callStartActivityId: activityId(200), settlement, inputTokens: tokens })
function ownerView(call: CallInputSource, input: RebuiltCallInput, tokens: number,
  participation: ForegroundLiveReference['participation'] = 'observed-pull'): ForegroundLiveReference {
  const { purpose: _purpose, ...controls } = input.controls
  return { startActivityId: call.startActivityId, routeId: call.routeId, originalPriceActivityId: call.originalPriceActivityId,
    input: { provider: 'p', model: 'm', messages: [...input.messages], ...controls }, inputTokens: tokens, participation }
}
let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(options) })
afterEach(() => vi.restoreAllMocks())
afterAll(async () => { await meter.dispose() })

describe('actual I/cache-M/normal-A full comparisons', () => {
  it('reuses a pure comparison only when original sources and qualification remain exact at adoption', () => {
    const call = source(),
      references = capture([call], selected(call), hot(7))
    const view = ownerView(call, value(user('fixed actual input')), 7)
    expect(
      sameActualCallReferences(
        references,
        { ...references, basisActivityId: activityBasis(2_000) },
        [view],
        [view],
      ),
    ).toBe(true)
    for (const changed of [
      { ...references, resetActivityId: activityId(2) },
      { ...references, adoptedPrice: { ...references.adoptedPrice!, activityId: activityId(141) } },
      { ...references, cache: selected(call, false) },
      { ...references, hot: hot(null) },
      { ...references, inputs: [{ ...call, rawEnd: rawCut(5) }] },
      { ...references, inputs: [{ ...call, basisActivityId: activityBasis(101) }] },
    ])
      expect(sameActualCallReferences(references, changed, [view], [view])).toBe(false)
    expect(
      sameActualCallReferences(
        references,
        references,
        [view],
        [{ ...view, participation: 'unpulled' }],
      ),
    ).toBe(false)
    expect(sameActualCallReferences(references, references, [view], [])).toBe(false)
    const ordered = {
      ...references,
      inputs: [{ ...call, generationOptions: { tools: { zebra: 1, alpha: 2 } } }],
    }
    const reordered = {
      ...references,
      inputs: [{ ...call, generationOptions: { tools: { alpha: 2, zebra: 1 } } }],
    }
    expect(sameActualCallReferences(ordered, reordered, [], [])).toBe(false)
  })

  it('keeps proved none, unassociated unknown and unknown normal-hot separate without constructing artificial reference inputs', async () => {
    const actual = value(user('real I')), spy = vi.spyOn(meter, 'inspect')
    const none = await measureActualCallInput(actual, capture(), new Map(), [], meter)
    expect(none.cacheInput).toEqual({ referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' })
    expect(none.normalHot).toEqual({ status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null })
    const unknown = await measureActualCallInput(actual, capture([], { kind: 'unassociated', raw: settlement, qualification: 'uncertain' },
      { kind: 'unknown', settlement }), new Map(), [], meter)
    expect(unknown.cacheInput).toEqual({ referenceStatus: 'intent-assumed', referenceInputHash: null, sharedPrefixTokens: null, estimationRule: 'ideal-prefix-v1' })
    expect(unknown.normalHot).toEqual({ status: 'unknown', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null })
    expect(unknown.inputTokens).toBe(none.inputTokens); expect(unknown.inputHash).toBe(none.inputHash)
    expect(spy).toHaveBeenCalledTimes(2)
    for (const [request] of spy.mock.calls) { expect(request.inputs).toHaveLength(1); expect(request.comparisons).toEqual([]) }
  })

  it('uses exact observed-owner proof before end, fixes it synchronously and does not upgrade later evidence', async () => {
    const previous = value(user('previous')), actual = value(...previous.messages, user('current'))
    const call = source(300, 'summary', null), tokens = await meter.countRequest(context(previous)), view = ownerView(call, previous, tokens)
    const owner: ActualReferenceOwner = { readReference() { expect(this).toBe(owner); return view } }
    const references = capture([call], selected(call, false)), rebuilt = new Map([[call.startActivityId, previous]])
    expect((await measureActualCallInput(actual, references, rebuilt, [owner], meter)).cacheInput.referenceStatus).toBe('observed')
    let visible = false
    const later: ActualReferenceOwner = { readReference: () => visible ? view : undefined }
    const fixed = measureActualCallInput(actual, references, rebuilt, [later], meter)
    visible = true
    const result = await fixed
    expect(result.cacheInput.referenceStatus).toBe('intent-assumed')
    expect(result.cacheInput.referenceInputHash).not.toBeNull(); expect(result.cacheInput.sharedPrefixTokens).not.toBeNull()
    const otherStart: ActualReferenceOwner = { readReference: () => ({ ...view, startActivityId: activityId(301) }) }
    expect((await measureActualCallInput(actual, references, rebuilt, [otherStart], meter)).cacheInput.referenceStatus).toBe('intent-assumed')
  })

  it('does not use excluded unpulled owners and rejects a selected known no-pull or mismatched live identity', async () => {
    const actual = value(user('I')), previous = value(user('reference')), call = source(300, 'summary', null)
    const tokens = await meter.countRequest(context(previous)), unpulled = ownerView(call, previous, tokens, 'unpulled')
    const spy = vi.spyOn(meter, 'inspect')
    const none = await measureActualCallInput(actual, capture(), new Map(), [{ readReference: () => unpulled }], meter)
    expect(none.cacheInput.referenceStatus).toBe('none'); expect(spy.mock.calls[0]![0].inputs).toHaveLength(1)
    spy.mockClear()
    const references = capture([call], selected(call, false)), rebuilt = new Map([[call.startActivityId, previous]])
    const invalid = [unpulled, { ...ownerView(call, previous, tokens), routeId: routeId(2) },
      { ...ownerView(call, previous, tokens), originalPriceActivityId: activityId(141) }, ownerView(call, value(user('different actual body')), tokens)]
    for (const view of invalid) {
      const operation = measureActualCallInput(actual, references, rebuilt, [{ readReference: () => view }], meter)
      await expect(operation).rejects.toThrow(); await operation.actual
    }
    const noPull = source(300, 'summary', false)
    await expect(measureActualCallInput(actual, capture([noPull], selected(noPull, false)), rebuilt, [], meter)).rejects.toThrow('no-pull')
    expect(spy).not.toHaveBeenCalled()
  })

  it('compares distinct shorter/longer references in one inspect and derives G only from a true full prefix', async () => {
    const a: RebuiltCallInput = { messages: [user('question')], controls: { reasoningEffort: ReasoningEffortId('high'),
      tools: [{ name: 'read', description: 'tool-enabled history keeps the last reasoning', parameters: { type: 'object' } }] } }
    const response = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'reasoning', text: 'careful reasoning' }, { type: 'text', text: 'answer' }] })
    const actual: RebuiltCallInput = { messages: [...a.messages, response, user('next question')], controls: a.controls }
    const m: RebuiltCallInput = { messages: [...actual.messages, user('longer maintenance instruction')], controls: a.controls }
    const foreground = source(), maintenance = source(300, 'summary')
    const oracle = await meter.inspect({ inputs: [{ id: 'I', context: context(actual), blocks: [] }, { id: 'M', context: context(m), blocks: [] }, { id: 'A', context: context(a), blocks: [] }],
      comparisons: [{ id: 'M', left: 'M', right: 'I' }, { id: 'A', left: 'A', right: 'I' }] })
    expect(oracle.comparisons[1]!.leftIsPrefix).toBe(true)
    const spy = vi.spyOn(meter, 'inspect')
    const result = await measureActualCallInput(actual, capture([foreground, maintenance], selected(maintenance), hot(oracle.inputs[2]!.inputTokens)),
      new Map([[foreground.startActivityId, a], [maintenance.startActivityId, m]]), [], meter)
    expect(spy).toHaveBeenCalledOnce(); expect(spy.mock.calls[0]![0].inputs).toHaveLength(3)
    expect(result.inputTokens).toBe(oracle.inputs[0]!.inputTokens)
    expect(result.cacheInput).toMatchObject({ referenceStatus: 'observed', referenceInputHash: oracle.inputs[1]!.inputHash, sharedPrefixTokens: oracle.comparisons[0]!.sharedPrefixTokens })
    expect(result.normalHot).toEqual({ status: 'known', referenceInputHash: oracle.inputs[2]!.inputHash, referenceInputTokens: oracle.inputs[2]!.inputTokens,
      normalMissTokens: oracle.inputs[0]!.inputTokens - oracle.inputs[2]!.inputTokens })
    expect(result.normalHot.normalMissTokens).toBeGreaterThan(0)
  })

  it('shares one cache/hot input/comparison and preserves unsupported hot-prefix evidence', async () => {
    const previous = value(user('same complete input')), call = source(), length = await meter.countRequest(context(previous))
    const spy = vi.spyOn(meter, 'inspect'), references = capture([call], selected(call), hot(length)), rebuilt = new Map([[call.startActivityId, previous]])
    const same = await measureActualCallInput(previous, references, rebuilt, [], meter)
    expect(spy).toHaveBeenCalledOnce(); expect(spy.mock.calls[0]![0].inputs).toHaveLength(2); expect(spy.mock.calls[0]![0].comparisons).toHaveLength(1)
    expect(same.cacheInput.sharedPrefixTokens).toBe(same.inputTokens)
    expect(same.normalHot).toMatchObject({ status: 'known', normalMissTokens: 0 })
    const changed = await measureActualCallInput(value(user('a different beginning')), references, rebuilt, [], meter)
    expect(changed.normalHot).toEqual({ status: 'unsupported-prefix', referenceInputHash: same.cacheInput.referenceInputHash, referenceInputTokens: length, normalMissTokens: null })
    const response = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'reasoning', text: 'not retained in toolless history' }, { type: 'text', text: 'answer' }] })
    const toolless = await measureActualCallInput(value(...previous.messages, response, user('next request')), references, rebuilt, [], meter)
    expect(toolless.normalHot).toEqual({ status: 'unsupported-prefix', referenceInputHash: same.cacheInput.referenceInputHash, referenceInputTokens: length, normalMissTokens: null })
  })

  it('captures all owner method identities before any callback while retaining each receiver', async () => {
    const trace: string[] = []
    const second: ActualReferenceOwner = {
      get readReference() {
        trace.push('get:second')
        return function (this: ActualReferenceOwner) {
          expect(this).toBe(second)
          trace.push('call:second')
          return undefined
        }
      },
    }
    const first: ActualReferenceOwner = {
      get readReference() {
        trace.push('get:first')
        return function (this: ActualReferenceOwner) {
          expect(this).toBe(first)
          trace.push('call:first')
          Object.defineProperty(second, 'readReference', {
            value: () => { throw new Error('later reassignment must not be borrowed') },
          })
          return undefined
        }
      },
    }
    const inspect = vi.spyOn(meter, 'inspect')
    const operation = measureActualCallInput(value(user('fixed owner method sources')), capture(),
      new Map(), [first, second], meter)
    const result = await operation
    await operation.actual
    expect(trace).toEqual(['get:first', 'get:second', 'call:first', 'call:second'])
    expect(inspect).toHaveBeenCalledOnce()
    expect(result.cacheInput.referenceStatus).toBe('none')
  })

  it.each([-0, NaN])('rejects invalid unselected owner metadata before Native issuance %#', async tokens => {
    const actual = value(user('an invalid owner is still validated'))
    const call = source(300, 'summary', null)
    const view = ownerView(call, actual, tokens)
    const inspect = vi.spyOn(meter, 'inspect')
    const operation = measureActualCallInput(actual, capture(), new Map(),
      [{ readReference: () => view }], meter)
    await expect(operation).rejects.toThrow(new TypeError('Invalid live actual input length'))
    await operation.actual
    expect(inspect).not.toHaveBeenCalled()
  })

  it('rejects missing promised reconstruction and contradictory qualification/original-price sources before native IO', async () => {
    const actual = value(user('I')), call = source(), rebuilt = new Map([[call.startActivityId, actual]]), spy = vi.spyOn(meter, 'inspect')
    const missing = measureActualCallInput(actual, capture([call], selected(call)), new Map(), [], meter)
    await expect(missing).rejects.toThrow('promised selected input'); await missing.actual
    const unknownEnd = source(200, 'foreground', null)
    const qualification = measureActualCallInput(actual, capture([unknownEnd], selected(unknownEnd)), rebuilt, [], meter)
    await expect(qualification).rejects.toThrow('qualification'); await qualification.actual
    const wrongPrice = { ...call, originalPriceActivityId: activityId(141) }
    const priced = measureActualCallInput(actual, capture([wrongPrice], selected(wrongPrice), hot()), rebuilt, [], meter)
    await expect(priced).rejects.toThrow('original price'); await priced.actual
    expect(spy).not.toHaveBeenCalled()
  })

  it('fixes every input/control/source before a reentrant resolver changes later comparison material', async () => {
    const actualControls = { tools: [], system: 'fixed system' }, referenceMessages = [user('fixed reference')]
    const referenceControls = { tools: [] as { name: string; description: string; parameters: Record<string, unknown> }[] }
    const reference: RebuiltCallInput = { messages: referenceMessages, controls: referenceControls }, call = source(300, 'summary')
    const file: FileBlock = { type: 'file', attachment: { attachmentId: 'fixed-file' as FileBlock['attachment']['attachmentId'], name: 'x.txt', bytes: 10 } }
    const actual: RebuiltCallInput = { messages: [{ role: 'user', content: [file] }], controls: actualControls }
    const resolver = new ContextMeter(options, () => {
      actualControls.system = 'later system'; referenceMessages.push(user('later reference'))
      referenceControls.tools.push({ name: 'later', description: 'must not enter fixed reference', parameters: { type: 'object' } })
      return 'fixed file body'
    })
    const oracle = await meter.inspect({ inputs: [{ id: 'I', context: { messages: [user('fixed file body')], tools: [], system: 'fixed system' }, blocks: [] },
      { id: 'M', context: { messages: [referenceMessages[0]!], tools: [] }, blocks: [] }], comparisons: [{ id: 'cache', left: 'M', right: 'I' }] })
    try {
      const result = await measureActualCallInput(actual, capture([call], selected(call)), new Map([[call.startActivityId, reference]]), [], resolver)
      expect(actualControls.system).toBe('later system'); expect(referenceMessages).toHaveLength(2)
      expect(result.inputHash).toBe(oracle.inputs[0]!.inputHash)
      expect(result.cacheInput.referenceInputHash).toBe(oracle.inputs[1]!.inputHash)
      expect(result.cacheInput.sharedPrefixTokens).toBe(oracle.comparisons[0]!.sharedPrefixTokens)
    } finally { await resolver.dispose() }
  })

  it('keeps native actual exit proof when mapping detects a committed-length contradiction, without poisoning the meter', async () => {
    const actual = value(user('actual')), call = source(), length = await meter.countRequest(context(actual)), native: MeterOperation<MeterInspectionResult>[] = []
    const inspect = meter.inspect.bind(meter)
    vi.spyOn(meter, 'inspect').mockImplementation((request, signal) => { const op = inspect(request, signal); native.push(op); return op })
    const operation = measureActualCallInput(actual, capture([call], selected(call), hot(length + 1)), new Map([[call.startActivityId, actual]]), [], meter)
    expect(operation.actual).toBe(native[0]!.actual)
    await expect(operation).rejects.toThrow('Committed normal-hot input length')
    await operation.actual
    expect(() => Object.defineProperty(operation, 'actual', { value: Promise.resolve() })).toThrow()
    const liveCall = source(300, 'summary', null), view = ownerView(liveCall, actual, length + 1)
    const live = measureActualCallInput(actual, capture([liveCall], selected(liveCall, false)), new Map([[liveCall.startActivityId, actual]]),
      [{ readReference: () => view }], meter)
    expect(live.actual).toBe(native[1]!.actual)
    await expect(live).rejects.toThrow('Live original input length'); await live.actual
    expect(await meter.countRequest(context(actual))).toBe(length)
  })
})

const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
/** Real Node IO fixture, not a production executable option. POSIX holds process termination;
 * Windows gates delivery of the real close proof after actual kill. Platform-native encoding
 * is exercised separately above. Permits order IO without elapsed-time assumptions. */
async function controlled(reply?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, 'actual-input-io-')), executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', reply, log, permit, pid: join(directory, 'pid'), terminationPermit, terminationObserved }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, async inputs() { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as unknown) },
    allow: (n: number) => writeFile(permit, String(n)), stopping: () => readFile(terminationObserved, 'utf8'), exit: () => writeFile(terminationPermit, 'exit'),
    async dispose() { await writeFile(terminationPermit, 'exit'); await meter.dispose() } }
}

describe('actual input reading through controlled child ownership', () => {
  it('keeps a sent cancellation actual pending until the real response and lets the shared meter continue', async () => {
    const f = await controlled(), abort = new AbortController(), cause = new Error('caller cancelled actual input wait')
    try {
      const operation = measureActualCallInput(value(user('11')), capture(), new Map(), [], f.meter, abort.signal), result = outcome(operation), actual = pending(operation.actual)
      await expect.poll(f.inputs).toHaveLength(1)
      abort.abort(cause); expect(await result).toBe(cause); expect(actual.settled).toBe(false)
      const another = f.meter.countRequest({ messages: [user('22')], tools: [] })
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1); await operation.actual
      await expect.poll(f.inputs).toHaveLength(2); await f.allow(2)
      expect(await another).toBe(22); await another.actual
    } finally { await f.dispose() }
  })
  it('proves queued cancellation never sent without waiting for the active operation', async () => {
    const f = await controlled(), abort = new AbortController(), cause = new Error('queued comparison cancelled')
    try {
      const active = f.meter.countRequest({ messages: [user('33')], tools: [] })
      await expect.poll(f.inputs).toHaveLength(1)
      const cancelled = measureActualCallInput(value(user('11')), capture(), new Map(), [], f.meter, abort.signal), result = outcome(cancelled)
      abort.abort(cause); expect(await result).toBe(cause); await cancelled.actual
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1); expect(await active).toBe(33); await active.actual
    } finally { await f.dispose() }
  })
  it('preserves a malformed late-response failure until actual process/stdio close after waiter cancellation', async () => {
    const f = await controlled('{"inputs":[],"comparisons":[]}\n'), abort = new AbortController(), cause = new Error('caller cancelled before malformed reply')
    try {
      const operation = measureActualCallInput(value(user('11')), capture(), new Map(), [], f.meter, abort.signal), result = outcome(operation), actual = pending(operation.actual)
      await expect.poll(f.inputs).toHaveLength(1)
      abort.abort(cause); expect(await result).toBe(cause)
      await f.allow(1); await expect.poll(f.stopping).toBe('received')
      expect(actual.settled).toBe(false)
      await f.exit(); const failure = await outcome(operation.actual)
      expect(failure).toBeInstanceOf(Error)
      expect(failure).toMatchObject({ message: 'invalid context meter reply', cause: expect.any(TypeError) })
      expect((failure as Error).cause).toMatchObject({ message: 'inspection result cardinality differs' })
      expect(() => f.meter.assertUsable()).toThrow(failure as Error)
    } finally { await f.dispose() }
  })
})
