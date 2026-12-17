import { testSession, testReplayData } from './test-session.js'
import { prefixInput } from './prefix-input-fixture.js'
import { fixtureDirectory } from './fixture-directory.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AssistantStreamAccumulator, ReasoningEffortId, createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { reconstructCallInputs } from '../src/call/call-input-reconstruction.js'
import type { CallInputMaterial, RebuiltCallInput } from '../src/call/call-input-reconstruction.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { measureDecisionEconomicEvidence } from '../src/measurement/decision-input-readings.js'
import type { DecisionInputSources, PrecheckInputSources } from '../src/measurement/decision-read-set.js'
import { inspectFixedContextPlan } from '../src/measurement/fixed-context-readings.js'
import type { FixedContextPlanInput, PreparedBlockText } from '../src/measurement/fixed-context-readings.js'
import { createForegroundInputOverride } from '../src/call/request-message-overrides.js'
import { createRequestControlOverrides, nativeRequestControls, partitionRequestControlOverrides } from '../src/call/request-controls.js'
import type { RequestControls } from '../src/call/request-controls.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq, routeId } from '../src/storage/primitives.js'
import type { ActivityId } from '../src/storage/primitives.js'
import type { ActualHotReference, CallInputSource, MaintenanceReplay } from '../src/storage/accounting/call-types.js'
import type { CapturedBlock } from '../src/storage/maintenance/block-types.js'
import type { DecisionCacheAlternativeSource, DecisionLiveReference } from '../src/storage/maintenance/maintenance-types.js'
import type { PayloadValue, RawRef } from '../src/storage/core/source-types.js'
import type { BlockSample } from '../src/storage/accounting/economic-model.js'

const options = nativeArtifacts.meter
const main = { provider: 'p', model: 'm' }, hash = Buffer.alloc(32, 8).toString('base64url')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const context = (input: RebuiltCallInput) => ({ messages: input.messages, ...nativeRequestControls(input.controls) })
function request(controls: RequestControls) {
  const { purpose, ...rest } = controls
  if (purpose !== undefined && purpose !== 'compaction') throw new Error('Fixture requires an actual registered purpose')
  return { ...main, ...rest, ...(purpose === undefined ? {} : { purpose: 'compaction' as const }) }
}
const callKey = (start: number) => ({ kind: 'call' as const, callStartActivityId: activityId(start) })
let meter: ContextMeter, serial = 0
beforeAll(() => { meter = new ContextMeter(options, () => 'actual fixed file text') })
afterAll(async () => { await meter.dispose() })
afterEach(() => vi.restoreAllMocks())

/** Actual public Session and Native I/plan, with a narrow SQL-source DTO counterpart. It
 * certifies neither SQL acceptance nor model/owner execution. Only consumed source fields are
 * supplied; no fake quality/H/price summaries are needed by this pure Native read-set. Every
 * comparison input below is actually rebuilt through the sole explicit-root/base/parts codec. */
async function fixture(options: { system?: string; tools?: boolean; file?: boolean; foreground?: boolean } = {}) {
  const session = testSession(SessionId(`decision-native-${++serial}`))
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
  const tools: ToolSchema[] = options.tools === false ? [] : [{ name: 'read', description: 'historical tool', parameters: { type: 'object' } }]
  const header = { config: { ...main, reasoningEffort: ReasoningEffortId('high') }, ...(tools.length === 0 ? {} : { tools }) }
  session.append('request/header', { reason: 'initial', header })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
  const firstManaged = session.seq, originals: SessionEvent[] = []
  const start = session.append('user/message', createBlockStart(1, hash), { surfaceOp: 'append' }); originals.push(start)
  originals.push(session.append('user/message', user('gap X'), { surfaceOp: 'append' }))
  const body = options.file ? createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment: { attachmentId: 'fixed-file', name: 'f.txt', bytes: 7 } } as FileBlock] })
    : user('actual original target body '.repeat(6))
  originals.push(session.append('user/message', body, { surfaceOp: 'append' }))
  const end = session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' }); originals.push(end)
  // C03 requires the true successor before any later original, including an assistant.
  session.append('user/message', createBlockStart(2, Buffer.alloc(32, 9).toString('base64url')), { surfaceOp: 'append' })
  let foreground: SessionEvent | undefined
  if (options.foreground) {
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'actual prior reasoning' } })
    stream.push({ time: 2, chunk: { type: 'text-delta', index: 1, text: 'actual prior answer' } }); stream.push({ time: 3, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    foreground = session.append('assistant/message', { turn: 1, step: 1, stream: [...stream.snapshot()], message: createAssistantMessage({ source: main,
      content: [{ type: 'reasoning', text: 'actual prior reasoning' }, { type: 'text', text: 'actual prior answer' }] }) }, { surfaceOp: 'append' })
  }
  session.append('user/message', user('unselected following context'), { surfaceOp: 'append' })
  const sourceCut = rawCut(session.seq)
  const material = (): CallInputMaterial => ({ rawPrefix: session.snapshotEvents(), sessionHeader: session.header,
    inheritedEventCount: session.inheritedEventCount, replayData: testReplayData, projectionDefinitions: [], capture: { firstManagedRawBoundary: rawCut(firstManaged) } })
  const original = prefixInput(material(), sourceCut)
  const controls = { ...original.controls, ...(options.system === undefined ? {} : { system: options.system }) }
  const delta = createRequestControlOverrides({ request: request(controls), loggedHeader: header, loggedToolHistory: session.toolHistory() })
  const ref = (event: typeof originals[number]): RawRef => ({ activityId: activityId(foreground !== undefined && event.seq >= foreground.seq ? 110 + (event.seq - foreground.seq) * 2 : 30 + event.seq * 2), seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash })
  const prepared: PreparedBlockText = { summary: { completionActivityId: activityId(150), reducedPayloadId: canonicalJsonHash('brief reduced').hash,
    minimalPayloadId: canonicalJsonHash('brief').hash, auditPayloadId: canonicalJsonHash({ audit: 'accepted counterpart' }).hash },
    rating: { activityId: activityId(150), retentionLevel: 2, foregroundHistoryMeasurementActivityId: activityId(69), ratedAtTokens: 1000 }, reduced: 'brief reduced', minimal: 'brief' }
  const sample: BlockSample = { activityId: activityId(250), blockNumber: blockNumber(1), contextMeasurementActivityId: activityId(240), basisActivityId: activityBasis(230),
    ratingActivityId: activityId(150), sourceRepresentation: 'raw', rawContextTokens: 200, reducedContextTokens: 150, minimalContextTokens: 100, hiddenContextTokens: 50, prefixContextTokens: 10 }
  const captured: CapturedBlock = { block: { blockNumber: blockNumber(1), hash, startTagSeq: rawSeq(start.seq), endTagSeq: rawSeq(end.seq), sealActivityId: activityId(70),
    foregroundHistoryMeasurementActivityId: activityId(69), representation: 'raw', summary: prepared.summary, rating: prepared.rating, expiryActivityId: activityId(220),
    protection: { latestUserInputActivityId: null, openToolCallIds: [] }, candidateMeasurementActivityId: sample.activityId, unpreparedMeasurementActivityId: null, volumeMeasurementActivityId: null, sample: sample },
  sources: { blockNumber: blockNumber(1), raw: originals.map(ref), receipt: null } }
  const input: FixedContextPlanInput = { capture: { basisActivityId: activityBasis(300), dependsOnActivityId: ref(session.snapshotEvents().at(-1)!).activityId,
    rawEnd: sourceCut, firstManagedRawBoundary: rawCut(firstManaged), blocks: [captured] }, surface: modelSurfaceFixture(session), rawPrefix: session.snapshotEvents(), controls: nativeRequestControls(controls),
  controlOverrides: delta, choices: [{ captured, prepared, targetRepresentation: 'hidden' }] }
  const plan = await inspectFixedContextPlan(input, meter)
  const sources: DecisionInputSources = { basisActivityId: activityBasis(1000), task: { taskStartActivityId: activityId(500), callEndActivityId: activityId(600),
    contextMeasurementActivityId: activityId(400), context: { activityId: activityId(400), kind: 'context', basisActivityId: activityBasis(300), dependsOnActivityId: input.capture.dependsOnActivityId!,
      inputTokens: plan.inputTokens, foregroundHistoryMeasurementActivityId: activityId(290), baselineMeasurementActivityId: activityId(240) }, rawEnd: sourceCut, schedulingRouteId: routeId(1),
    targets: [{ choice: { blockNumber: blockNumber(1), hash, targetRepresentation: 'hidden', retentionLevel: null }, interval: { sample, exitActivityId: null } }] },
  tier: { input: { beforeTokens: plan.inputTokens, afterTokens: plan.planTokens }, previewSource: null },
  cache: { routes: [{ routeId: routeId(1), route: main, referenceStatus: 'none', alternatives: [{ qualification: 'none', source: { kind: 'none' } }] },
    { routeId: routeId(2), route: { provider: 'maintenance', model: 'engine' }, referenceStatus: 'observed', alternatives: [{ qualification: 'observed', source: callKey(550) }] }] }, inputs: [] }
  const inputs: CallInputSource[] = [], payloads: PayloadValue[] = [], replays: MaintenanceReplay[] = []
  function payload(value: PayloadValue['value']) { const saved = canonicalJsonHash(value); if (!payloads.some(body => body.payloadId === saved.hash)) payloads.push({ payloadId: saved.hash, value: JSON.parse(saved.json) as PayloadValue['value'] }); return saved.hash }
  function add(start: number, value: RebuiltCallInput, config: { route?: number; purpose?: 'foreground' | 'summary' | 'decision'; basis?: number; task?: number; cut?: number; base?: number; end?: CallInputSource['end'] } = {}) {
    const cut = rawCut(config.cut ?? (start === 100 && foreground !== undefined ? foreground.seq : sourceCut)), historical = prefixInput(material(), cut)
    const full = createRequestControlOverrides({ request: request(value.controls), loggedHeader: header, loggedToolHistory: session.toolHistory() })
    const parts = partitionRequestControlOverrides(full), common = { startActivityId: activityId(start), routeId: routeId(config.route ?? 1), originalPriceActivityId: activityId(config.route === 3 ? 680 : (config.route ?? 1) === 1 ? 80 : 520),
      basisActivityId: activityBasis(config.basis ?? (start === 100 ? 90 : start < 500 ? start - 20 : 300)), rawEnd: cut, end: config.end === undefined ? null : config.end }
    const source: CallInputSource = config.purpose === undefined || config.purpose === 'foreground'
      ? { ...common, purpose: 'foreground', generationOptions: parts.scalarOverrides === null ? {} : { scalarOverrides: parts.scalarOverrides },
        inputOverridePayloadId: (() => { const difference = createForegroundInputOverride(historical.messages, value.messages, full); return difference === null ? null : payload(difference) })() }
      : { ...common, purpose: config.purpose, taskStartActivityId: activityId(config.task ?? 500), generationOptions: { ...(parts.scalarOverrides === null ? {} : { scalarOverrides: parts.scalarOverrides }),
        ...(parts.controlOverrides === null ? {} : { controlOverrides: parts.controlOverrides }) }, baseCallStartActivityId: config.base === undefined ? null : activityId(config.base),
        parts: value.messages.map(message => ({ payloadId: payload(message as unknown as PayloadValue['value']) })) }
    inputs.push(source); return source
  }
  add(550, { messages: [user('actual decision instruction')], controls }, { route: 2, purpose: 'decision', basis: 300, end: { activityId: activityId(600), kind: 'complete', pullObserved: true } })
  function rebuilt() {
    const roots = sources.cache.routes.flatMap(route => route.alternatives.flatMap(alternative => alternative.source.kind === 'call' ? [alternative.source.callStartActivityId] : []))
    if (sources.tier.previewSource?.reference.kind === 'call') roots.push(sources.tier.previewSource.reference.callStartActivityId)
    return reconstructCallInputs({ basisActivityId: sources.basisActivityId, inputs }, roots, material(), payloads, replays)
  }
  function hot(reference: ActualHotReference) {
    Object.assign(sources.tier, { previewSource: { contextMeasurementActivityId: activityId(400), contextBasisActivityId: activityBasis(300), routeId: routeId(1), priceActivityId: activityId(80),
      resetActivityId: activityId(20), inputTokens: plan.inputTokens, priorOrdinal: { routeId: routeId(1), priceActivityId: activityId(80), boundActivityId: activityBasis(1000), inclusive: true, ordinal: 1, settlementActivityId: activityId(110) }, reference } })
  }
  function mainAlternatives(alternatives: readonly DecisionCacheAlternativeSource[]) { Object.assign(sources.cache.routes[0]!, { referenceStatus: alternatives.length === 1 ? alternatives[0]!.qualification : 'uncertain', alternatives }) }
  function settlement(id = 110): RawRef {
    if (id === 110 && foreground !== undefined) return ref(foreground)
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    const event = session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    return { activityId: activityId(id), seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash }
  }
  Object.assign(sources, { inputs })
  return { input, plan, sources, original: { ...original, controls }, controls, captured, session, sourceCut, inputs, payloads, replays, add, payload, rebuilt, hot, mainAlternatives, settlement }
}

describe('final decision Native evidence over the original same I', () => {
  it('measures a real-context precheck read-set without manufacturing a task/end or scheduling route identity', async () => {
    const f = await fixture({ system: 'the unchanged original I', foreground: true })
    const prior = { ...f.original, messages: f.original.messages.slice(0, -2) }
    f.add(100, prior, { end: { activityId: activityId(110), kind: 'committed', pullObserved: true } })
    f.mainAlternatives([{ qualification: 'observed', source: callKey(100) }])
    const precheck: PrecheckInputSources = { basisActivityId: f.sources.basisActivityId, context: f.sources.task.context,
      rawEnd: f.sources.task.rawEnd, schedulingRoute: { ...main, routeId: routeId(1) },
      targets: f.sources.task.targets.map(target => ({ interval: target.interval, targetRepresentation: 'hidden' })),
      inputs: f.sources.inputs, tier: f.sources.tier, cache: f.sources.cache }
    const graph = f.rebuilt(), inspect = vi.spyOn(meter, 'inspect')
    const operation = measureDecisionEconomicEvidence(f.input, f.plan, precheck, [], graph, meter)
    const actual = await operation; await operation.actual
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(actual).toEqual(await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter))
    expect(Object.hasOwn(precheck, 'task')).toBe(false)
    expect(f.sources.task.context.activityId).toBe(400)
    const absent: PrecheckInputSources = { ...precheck, schedulingRoute: { provider: 'not-yet-registered', model: 'new-model', routeId: null } }
    const result = await measureDecisionEconomicEvidence(f.input, f.plan, absent, [], graph, meter)
    expect(result.routes.map(route => route.routeId)).toEqual([routeId(1), routeId(2)])
    expect(result.preview).toBeNull()
    expect(Object.hasOwn(absent, 'task')).toBe(false); expect(absent.schedulingRoute.routeId).toBeNull()
  })

  it('detaches the precheck read-set before Native reentry and rejects mismatched old I/targets before issuing IO', async () => {
    const f = await fixture(), precheck: PrecheckInputSources = { basisActivityId: f.sources.basisActivityId,
      context: f.sources.task.context, rawEnd: f.sources.task.rawEnd, schedulingRoute: { ...main, routeId: routeId(1) },
      targets: f.sources.task.targets.map(target => ({ interval: target.interval, targetRepresentation: 'hidden' })),
      inputs: f.sources.inputs, tier: f.sources.tier, cache: f.sources.cache }
    const graph = f.rebuilt(), old = structuredClone(precheck)
    // This getter is outside the actual Native read-set. Copying the whole SQL DTO would
    // unnecessarily traverse price/quality/waiting bodies and trigger this real reentry.
    Object.defineProperty(precheck, 'quality', { get() { throw new Error('Unread quality was traversed') } })
    const inspect = vi.spyOn(meter, 'inspect'), native = meter.inspect.bind(meter)
    inspect.mockImplementationOnce((request, signal) => {
      Object.assign(precheck.context, { inputTokens: precheck.context.inputTokens + 1 })
      return native(request, signal)
    })
    const issued = measureDecisionEconomicEvidence(f.input, f.plan, precheck, [], graph, meter)
    expect((await issued).basisActivityId).toBe(old.basisActivityId); await issued.actual
    inspect.mockRestore()
    const untouched = vi.spyOn(meter, 'inspect')
    const wrong = measureDecisionEconomicEvidence(f.input, f.plan, precheck, [], graph, meter)
    await expect(wrong).rejects.toThrow('plan lengths'); await wrong.actual
    const missing = measureDecisionEconomicEvidence(f.input, f.plan, { ...old, targets: [] }, [], graph, meter)
    await expect(missing).rejects.toThrow('nonempty downgrade set'); await missing.actual
    const cut = measureDecisionEconomicEvidence(f.input, f.plan, { ...old, rawEnd: rawCut(old.rawEnd - 1) }, [], graph, meter)
    await expect(cut).rejects.toThrow('real context'); await cut.actual
    expect(untouched).not.toHaveBeenCalled()
  })

  it('keeps all routes/Z source keys in exact order, none/opaque evidence and same-hash distinct calls', async () => {
    const f = await fixture({ system: 'original one-shot system', foreground: true }), previous = { ...f.original, messages: [user('same actual reference')] }
    f.add(100, previous, { end: { activityId: activityId(110), kind: 'committed', pullObserved: true } }); f.add(200, previous)
    const opaque = f.settlement(750)
    f.mainAlternatives([{ qualification: 'observed', source: callKey(100) }, { qualification: 'uncertain', source: callKey(200) }, { qualification: 'uncertain', source: { kind: 'unassociated', raw: opaque } }])
    const graph = f.rebuilt(), inspect = vi.spyOn(meter, 'inspect'), op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    const result = await op; await op.actual
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(inspect.mock.calls[0]![0].inputs).toHaveLength(4); expect(inspect.mock.calls[0]![0].comparisons).toHaveLength(3)
    expect(result.routes.map(route => route.routeId)).toEqual([routeId(1), routeId(2)])
    expect(result.routes[0]!.comparisons.map(item => item.source)).toEqual(f.sources.cache.routes[0]!.alternatives.map(item => item.source))
    expect(result.routes[0]!.comparisons[0]!.referenceInputHash).toBe(result.routes[0]!.comparisons[1]!.referenceInputHash)
    expect(result.routes[0]!.comparisons[0]!.referenceInputHash).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(result.routes[0]!.comparisons[2]).toEqual({ source: { kind: 'unassociated', raw: opaque }, referenceInputHash: null, sharedPrefixTokens: null })
    const oracle = await meter.inspect({ inputs: [{ id: 'R', context: context(graph.get(activityId(100))!), blocks: [] },
      { id: 'I', context: { messages: f.input.surface.nodes.flatMap(node => node.message === null ? [] : [node.message]), ...f.input.controls }, blocks: [] }], comparisons: [{ id: 'c', left: 'R', right: 'I' }] })
    expect(result.routes[0]!.comparisons[0]!.referenceInputHash).toBe(oracle.inputs[0]!.inputHash)
    expect(result.routes[0]!.comparisons[0]!.sharedPrefixTokens).toBe(oracle.comparisons[0]!.sharedPrefixTokens)
    expect(result.preview).toBeNull(); expect(result.basisActivityId).toBe(activityBasis(1000))
  })

  it('retains proved none independently of actual maintenance reference, and does not create a start for opaque settlements', async () => {
    const f = await fixture(), graph = f.rebuilt(), inspect = vi.spyOn(meter, 'inspect')
    const result = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    expect(result.routes[0]!.comparisons).toEqual([{ source: { kind: 'none' }, referenceInputHash: null, sharedPrefixTokens: 0 }])
    const opaque = f.settlement(740)
    f.mainAlternatives([{ qualification: 'none', source: { kind: 'none' } }, { qualification: 'uncertain', source: { kind: 'unassociated', raw: opaque } }])
    expect((await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)).routes[0]!.comparisons[1]!.sharedPrefixTokens).toBeNull()
    expect(inspect.mock.calls.every(([request]) => request.inputs.length === 2)).toBe(true)
    expect([...graph.keys()]).toEqual([activityId(550)])
  })

  it.each([true, false])('keeps preview A separate from maintenance M with tools=%s and original b_I controls', async tools => {
    const f = await fixture({ tools, system: 'same original system', foreground: true })
    const previous = { ...f.original, messages: f.original.messages.slice(0, -2) }
    f.add(100, previous, { end: { activityId: activityId(110), kind: 'committed', pullObserved: true } })
    f.mainAlternatives([{ qualification: 'observed', source: callKey(100) }])
    const raw = f.settlement(110)
    const previousTokens = await meter.countRequest(context(previous))
    f.hot({ kind: 'call', callStartActivityId: activityId(100), settlement: raw, inputTokens: previousTokens })
    const result = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], f.rebuilt(), meter)
    const oracle = await meter.inspect({ inputs: [{ id: 'A', context: context(previous), blocks: [] },
      { id: 'I', context: { messages: f.original.messages, ...f.input.controls }, blocks: [] }], comparisons: [{ id: 'hot', left: 'A', right: 'I' }] })
    expect(result.preview).toEqual({ status: oracle.comparisons[0]!.leftIsPrefix ? 'known' : 'unsupported-prefix', referenceInputHash: oracle.inputs[0]!.inputHash,
      referenceInputTokens: oracle.inputs[0]!.inputTokens, normalMissTokens: oracle.comparisons[0]!.leftIsPrefix ? f.plan.inputTokens - previousTokens : null })
    expect(result.routes[1]!.comparisons[0]!.source).toEqual(callKey(550))
    expect(result.preview?.status).toBe(tools ? 'known' : 'unsupported-prefix')
    if (tools) expect(result.preview!.normalMissTokens).toBeGreaterThan(0)
  })

  it('distinguishes preview no-prior/unknown and rejects a future-b_I hot settlement', async () => {
    const f = await fixture({ foreground: true }), graph = f.rebuilt()
    f.hot({ kind: 'no-prior' })
    expect((await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)).preview?.status).toBe('no-prior')
    const actual = f.settlement(110); f.hot({ kind: 'unknown', settlement: actual })
    f.mainAlternatives([{ qualification: 'none', source: { kind: 'none' } }, { qualification: 'uncertain', source: { kind: 'unassociated', raw: actual } }])
    expect((await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)).preview).toEqual({ status: 'unknown', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null })
    f.hot({ kind: 'unknown', settlement: { ...actual, activityId: activityId(700) } })
    const inspect = vi.spyOn(meter, 'inspect'), op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    await expect(op).rejects.toThrow('settlement source'); await op.actual; expect(inspect).not.toHaveBeenCalled()
  })

  it('keeps the original I when a later reference has a larger raw cut and a future real start', async () => {
    const f = await fixture({ system: 'original system' }), before = JSON.stringify(f.input)
    f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(2, Buffer.alloc(32, 9).toString('base64url')))!), { surfaceOp: 'append' })
    const start = f.session.append('user/message', createBlockStart(3, Buffer.alloc(32, 10).toString('base64url')), { surfaceOp: 'append' })
    f.session.append('user/message', user('future reference-only body'), { surfaceOp: 'append' })
    f.session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' })
    const laterCut = rawCut(f.session.seq)
    const later = { ...f.original, messages: [...f.original.messages, user('future reference-only body')] }
    f.add(750, later, { route: 3, purpose: 'summary', task: 740, basis: 730, cut: laterCut })
    Object.assign(f.sources.cache, { routes: [...f.sources.cache.routes, { routeId: routeId(3), route: { provider: 'other', model: 'later' }, referenceStatus: 'uncertain',
      alternatives: [{ qualification: 'none', source: { kind: 'none' } }, { qualification: 'uncertain', source: callKey(750) }] }] })
    const graph = f.rebuilt(), result = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    expect(laterCut).toBeGreaterThan(f.input.capture.rawEnd)
    expect(result.routes.map(route => route.routeId)).toEqual([routeId(1), routeId(2), routeId(3)])
    const oracle = await meter.inspect({ inputs: [{ id: 'ref', context: context(graph.get(activityId(750))!), blocks: [] },
      { id: 'I', context: context(f.original), blocks: [] }], comparisons: [{ id: 'c', left: 'ref', right: 'I' }] })
    expect(result.routes[2]!.comparisons[1]!.sharedPrefixTokens).toBe(oracle.comparisons[0]!.sharedPrefixTokens)
    expect(JSON.stringify(f.input)).toBe(before)
  })

  it('permits no-pull maintenance bases while comparing only the real retry root and resolving response-only material', async () => {
    const f = await fixture()
    f.add(650, { messages: [user('no-pull base feedback')], controls: f.controls }, { route: 2, purpose: 'decision', basis: 300, base: 550,
      end: { activityId: activityId(651), kind: 'cancelled', pullObserved: false } })
    const root = f.add(700, { messages: [], controls: f.controls }, { route: 2, purpose: 'decision', basis: 300, base: 650,
      end: { activityId: activityId(701), kind: 'complete', pullObserved: true } })
    const replay = createAssistantMessage({ source: { provider: 'maintenance', model: 'engine' }, content: [{ type: 'text', text: 'earlier real response-only content' }] })
    f.replays.push({ endActivityId: activityId(560), replayMessage: replay as unknown as PayloadValue['value'] })
    Object.assign(root, { parts: [{ replayEndActivityId: activityId(560) }] })
    Object.assign(f.sources.cache.routes[1]!, { alternatives: [{ qualification: 'observed', source: callKey(700) }] })
    const graph = f.rebuilt(), inspect = vi.spyOn(meter, 'inspect')
    expect([...graph.keys()]).toEqual([activityId(550), activityId(650), activityId(700)])
    expect(graph.has(activityId(559))).toBe(false)
    const result = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [{ startActivityId: activityId(650), participation: 'unpulled' }], graph, meter)
    expect(result.routes[1]!.comparisons[0]!.source).toEqual(callKey(700))
    expect(inspect.mock.calls[0]![0].inputs.map(item => item.id)).toEqual(['I', 'reference:700'])
  })

  it('fixes exact capture live proof and never upgrades from later owner state', async () => {
    const f = await fixture()
    f.add(700, { messages: [user('active summary input')], controls: f.controls }, { purpose: 'summary', task: 650, basis: 640 })
    f.mainAlternatives([{ qualification: 'observed', source: callKey(700) }])
    const live: DecisionLiveReference[] = [{ startActivityId: activityId(700), participation: 'pulled' }], graph = f.rebuilt()
    const op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, live, graph, meter)
    Object.assign(live[0]!, { participation: 'unpulled' })
    const result = await op; await op.actual
    expect(result.liveReferences).toEqual([{ startActivityId: activityId(700), participation: 'pulled' }])
    expect(Object.isFrozen(result.liveReferences[0])).toBe(true)
    f.mainAlternatives([{ qualification: 'uncertain', source: callKey(700) }])
    const unproved = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    expect(unproved.liveReferences).toEqual([])
    expect(unproved.routes[0]!.comparisons[0]!.referenceInputHash).toBe(result.routes[0]!.comparisons[0]!.referenceInputHash)
    expect(f.sources.cache.routes[0]!.alternatives[0]!.qualification).toBe('uncertain')
    const inspect = vi.spyOn(meter, 'inspect')
    const laterProof = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [{ startActivityId: activityId(700), participation: 'pulled' }], graph, meter)
    await expect(laterProof).rejects.toThrow('fixed original proof'); await laterProof.actual
    expect(inspect).not.toHaveBeenCalled()
  })

  it('detaches I, all references, proofs and source vectors before a file resolver can reenter', async () => {
    const f = await fixture({ file: true, system: 'fixed file system' }), graph = new Map(f.rebuilt()), originalReference = context(graph.get(activityId(550))!)
    const plan = { ...f.plan, coverage: structuredClone(f.plan.coverage) }
    let changed = false
    const reentrant = new ContextMeter(options, () => {
      if (!changed) {
        changed = true
        Object.assign(f.input, { controls: { tools: [], system: 'later system' } })
        Object.assign(f.sources.task.context, { inputTokens: 99999 })
        Object.assign(f.sources.cache.routes[0]!, { alternatives: [] })
        plan.inputHash = 'B'.repeat(43); plan.planTokens += 1000
        graph.set(activityId(550), { messages: [user('later changed reference')], controls: {} })
      }
      return 'actual fixed file text'
    })
    try {
      const result = await measureDecisionEconomicEvidence(f.input, plan, f.sources, [], graph, reentrant)
      expect(changed).toBe(true)
      expect(result.routes[0]!.comparisons).toEqual([{ source: { kind: 'none' }, referenceInputHash: null, sharedPrefixTokens: 0 }])
      const oracle = await meter.inspect({ inputs: [{ id: 'R', context: originalReference, blocks: [] }], comparisons: [] })
      expect(result.routes[1]!.comparisons[0]!.referenceInputHash).toBe(oracle.inputs[0]!.inputHash)
    } finally { await reentrant.dispose() }
  })

  it('rejects structural source/choice/graph/plan failures before Native rather than guessing an empty/unknown reference', async () => {
    const f = await fixture(), graph = f.rebuilt(), inspect = vi.spyOn(meter, 'inspect')
    const damaged: DecisionInputSources[] = []
    const add = (change: (source: DecisionInputSources) => void) => { const source = structuredClone(f.sources); change(source); damaged.push(source) }
    add(source => Object.assign(source.task, { rawEnd: rawCut(source.task.rawEnd + 1) }))
    add(source => Object.assign(source.task.targets[0]!.choice, { hash: Buffer.alloc(32, 5).toString('base64url') }))
    add(source => Object.assign(source.cache, { routes: [...source.cache.routes, source.cache.routes[0]!] }))
    add(source => Object.assign(source.cache.routes[1]!, { alternatives: [source.cache.routes[1]!.alternatives[0]!, source.cache.routes[1]!.alternatives[0]!] }))
    add(source => Object.assign(source.inputs[0]!, { end: { activityId: activityId(600), kind: 'cancelled', pullObserved: false } }))
    add(source => Object.assign(source.inputs[0]!, { routeId: routeId(1) }))
    add(source => Object.assign(source, { inputs: [...source.inputs, source.inputs[0]!] }))
    for (const source of damaged) {
      const op = measureDecisionEconomicEvidence(f.input, f.plan, source, [], graph, meter)
      await expect(op).rejects.toBeInstanceOf(Error); await op.actual
    }
    for (const plan of [{ ...f.plan, inputHash: 'short' }, { ...f.plan, coverage: [] }, { ...f.plan, rewritePosition: -1 }]) {
      const op = measureDecisionEconomicEvidence(f.input, plan, f.sources, [], graph, meter)
      await expect(op).rejects.toBeInstanceOf(Error); await op.actual
    }
    for (const inputs of [new Map<ActivityId, RebuiltCallInput>(), new Map([...graph, [activityId(999), f.original] as const])]) {
      const op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], inputs, meter)
      await expect(op).rejects.toThrow('exact selected source graph'); await op.actual
    }
    const duplicate = [{ startActivityId: activityId(550), participation: 'pulled' as const }, { startActivityId: activityId(550), participation: 'pulled' as const }]
    const repeated = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, duplicate, graph, meter)
    await expect(repeated).rejects.toThrow('live proof'); await repeated.actual
    expect(inspect).not.toHaveBeenCalled()
  })

  it('keeps the exact successful native actual when same-I hash or original hot length validation fails', async () => {
    const f = await fixture({ foreground: true }), previous = { ...f.original, messages: f.original.messages.slice(0, -2) }
    f.add(100, previous, { end: { activityId: activityId(110), kind: 'committed', pullObserved: true } })
    f.mainAlternatives([{ qualification: 'observed', source: callKey(100) }])
    f.hot({ kind: 'call', callStartActivityId: activityId(100), settlement: f.settlement(110), inputTokens: (await meter.countRequest(context(previous))) + 1 })
    const native: MeterOperation<unknown>[] = [], inspect = meter.inspect.bind(meter)
    vi.spyOn(meter, 'inspect').mockImplementation((request, signal) => { const op = inspect(request, signal); native.push(op); return op })
    const graph = f.rebuilt(), wrong = measureDecisionEconomicEvidence(f.input, { ...f.plan, inputHash: 'A'.repeat(43) }, f.sources, [], graph, meter)
    expect(wrong.actual).toBe(native[0]!.actual); await expect(wrong).rejects.toThrow('real fixed plan hash'); await wrong.actual
    const hot = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], graph, meter)
    expect(hot.actual).toBe(native[1]!.actual); await expect(hot).rejects.toThrow('original input length'); await hot.actual
    expect(() => Object.defineProperty(hot, 'actual', { value: Promise.resolve() })).toThrow()
    expect(() => meter.assertUsable()).not.toThrow()
  })

  it('does not inspect unconsumed H/quality/price bodies when passed the full structural source', async () => {
    const f = await fixture()
    for (const name of ['waiting', 'quality']) Object.defineProperty(f.sources, name, { get() { throw new Error('unread amount body accessed') } })
    for (const route of f.sources.cache.routes) Object.defineProperty(route, 'price', { get() { throw new Error('unread price accessed') } })
    const result = await measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], f.rebuilt(), meter)
    expect(result.routes).toHaveLength(2)
  })

  it('matches reversed choices by source identity while the sole plan returns actual encoded coverage order', async () => {
    const f = await fixture(), gap = f.session.snapshotEvents().at(-1)!, secondHash = Buffer.alloc(32, 9).toString('base64url')
    const start = f.session.snapshotEvents().find(event => event.type === 'user/message' && readBlockTag(event.data)?.number === 2)!
    if (start.type !== 'user/message') throw new Error('Fixture lost its real second start')
    const body = f.session.append('user/message', user('second selected body'), { surfaceOp: 'append' })
    const end = f.session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' })
    f.session.append('user/message', createBlockStart(3, Buffer.alloc(32, 10).toString('base64url')), { surfaceOp: 'append' })
    const tail = f.session.append('user/message', user('new unselected open-block tail'), { surfaceOp: 'append' })
    const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(event.seq < body.seq ? 30 + event.seq * 2 : 100 + (event.seq - body.seq) * 2),
      seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash })
    const firstPrepared = { ...f.input.choices[0]!.prepared!, rating: { ...f.input.choices[0]!.prepared!.rating, foregroundHistoryMeasurementActivityId: activityId(119) } }
    const first: CapturedBlock = { ...f.captured, block: { ...f.captured.block, rating: firstPrepared.rating } }
    const sample = { ...f.captured.block.sample!, activityId: activityId(251), blockNumber: blockNumber(2) }
    const second: CapturedBlock = { block: { ...first.block, blockNumber: blockNumber(2), hash: secondHash, startTagSeq: rawSeq(start.seq), endTagSeq: rawSeq(end.seq),
      sealActivityId: activityId(120), foregroundHistoryMeasurementActivityId: activityId(119), candidateMeasurementActivityId: sample.activityId, sample: sample },
    sources: { blockNumber: blockNumber(2), raw: [start, gap, body, end].map(ref), receipt: null } }
    const input: FixedContextPlanInput = { ...f.input, capture: { ...f.input.capture, rawEnd: rawCut(f.session.seq), dependsOnActivityId: ref(tail).activityId, blocks: [first, second] },
      surface: modelSurfaceFixture(f.session), rawPrefix: f.session.snapshotEvents(), choices: [{ captured: second, prepared: firstPrepared, targetRepresentation: 'hidden' },
        { captured: first, prepared: firstPrepared, targetRepresentation: 'minimal' }] }
    const plan = await inspectFixedContextPlan(input, meter)
    Object.assign(f.sources.task, { rawEnd: input.capture.rawEnd, targets: [
      { ...f.sources.task.targets[0]!, choice: { blockNumber: blockNumber(1), hash, targetRepresentation: 'minimal', retentionLevel: 2 } },
      { choice: { blockNumber: blockNumber(2), hash: secondHash, targetRepresentation: 'hidden', retentionLevel: null }, interval: { sample, exitActivityId: null } },
    ] })
    Object.assign(f.sources.task.context, { inputTokens: plan.inputTokens, dependsOnActivityId: input.capture.dependsOnActivityId })
    Object.assign(f.sources.tier.input, { beforeTokens: plan.inputTokens, afterTokens: plan.planTokens })
    Object.assign(f.sources.inputs[0]!, { rawEnd: input.capture.rawEnd })
    const inspect = vi.spyOn(meter, 'inspect'), result = await measureDecisionEconomicEvidence(input, plan, f.sources, [], f.rebuilt(), meter)
    expect(plan.coverage.map(block => block.id)).toEqual(['1', '2'])
    expect(plan.coverage[0]!.start).toBeLessThanOrEqual(plan.coverage[1]!.start!)
    expect(inspect.mock.calls[0]![0].inputs[0]!.blocks.map(block => block.id)).toEqual(['2', '1'])
    expect(result.routes[0]!.comparisons[0]!.source).toEqual({ kind: 'none' })
  })
})

const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
/** Real Node IO; Windows gates delivery of actual close, POSIX holds termination itself. */
async function controlled(reply?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, 'decision-input-io-')), executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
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

describe('decision multiple-comparison actual Native ownership', () => {
  it('retains sent comparison ownership after waiter cancellation and shares the one FIFO with other jobs', async () => {
    const f = await fixture(), actor = await controlled(), cancel = new AbortController(), reason = new Error('decision waiter cancelled')
    try {
      const op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], f.rebuilt(), actor.meter, cancel.signal), result = outcome(op), actual = pending(op.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      cancel.abort(reason); expect(await result).toBe(reason); expect(actual.settled).toBe(false)
      const other = actor.meter.countRequest({ messages: [user('33')], tools: [] })
      await actor.allow(1); await op.actual; await expect.poll(actor.inputs).toHaveLength(2)
      await actor.allow(2); expect(await other).toBe(33); await other.actual
    } finally { await actor.dispose() }
  })
  it('proves queued comparisons unissued without joining another session active slot', async () => {
    const f = await fixture(), actor = await controlled(), cancel = new AbortController(), reason = new Error('queued cancelled')
    try {
      const active = actor.meter.countRequest({ messages: [user('11')], tools: [] }); await expect.poll(actor.inputs).toHaveLength(1)
      const op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], f.rebuilt(), actor.meter, cancel.signal), result = outcome(op)
      cancel.abort(reason); expect(await result).toBe(reason); await op.actual
      expect(await actor.inputs()).toHaveLength(1); await actor.allow(1); expect(await active).toBe(11); await active.actual
    } finally { await actor.dispose() }
  })
  it('preserves malformed multi-comparison failure until real process/stdio close after cancellation', async () => {
    const f = await fixture(), actor = await controlled('{"inputs":[],"comparisons":[]}\n'), cancel = new AbortController(), reason = new Error('left before bad reply')
    try {
      const op = measureDecisionEconomicEvidence(f.input, f.plan, f.sources, [], f.rebuilt(), actor.meter, cancel.signal), result = outcome(op), actual = pending(op.actual)
      await expect.poll(actor.inputs).toHaveLength(1); cancel.abort(reason); expect(await result).toBe(reason)
      await actor.allow(1); await expect.poll(actor.stopping).toBe('received'); expect(actual.settled).toBe(false)
      await actor.exit(); expect(await outcome(op.actual)).toMatchObject({ message: 'invalid context meter reply', cause: expect.any(TypeError) })
    } finally { await actor.dispose() }
  })
})
