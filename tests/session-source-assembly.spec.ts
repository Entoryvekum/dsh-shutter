import { testSession } from './test-session.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, freezeMessage, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { inspectFixedContextPlan, measureFixedBlockReadings, prepareFixedContextInput } from '../src/measurement/fixed-context-readings.js'
import type { PreparedBlockText } from '../src/measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { captureRequestControls, nativeRequestControls } from '../src/call/request-controls.js'
import { assembleFixedBlockReadingsInput, assembleFixedContextPlanInput, assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import type { SessionSourceAssemblyInput } from '../src/source/session-source-assembly.js'
import { readShutterProjectionSource, projectShutterContext } from '../src/source/shutter-context-projection.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { CapturedBlock } from '../src/storage/maintenance/block-types.js'
import type { RawRef } from '../src/storage/core/source-types.js'

const options = nativeArtifacts.meter
const hash = Buffer.alloc(32, 7).toString('base64url'), route = { provider: 'fixed', model: 'recipe' }
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
let meter: ContextMeter, serial = 0
beforeAll(() => { meter = new ContextMeter(options) })
afterAll(async () => { await meter.dispose() })

/** Real immutable DSH events/surface plus a legal narrow accepted-source read fixture. It does
 * not install SQL facts or fabricate unread statistics/quality/volume. Mixed activity positions
 * keep raw/end/history/seal/summary/receipt in their real causal order, distinct from raw seq. */
async function fixture(settings: { representation?: 'raw' | 'reduced' | 'minimal'; leadingHidden?: boolean; body?: readonly Message[] } = {}) {
  const session = testSession(SessionId(`source-assembly-${++serial}`)), original: SessionEvent[] = []
  const declaration: ToolSchema = { name: 'ordered', description: 'Keep schema order', parameters: { type: 'object', properties: {
    zebra: { type: 'string' }, alpha: { type: 'integer' },
  } } }
  const config = { ...route, reasoningEffort: ReasoningEffortId('high') }
  session.append('request/header', { reason: 'initial', header: { config, tools: [declaration] } })
  const append = (message: Message): SessionEvent => {
    switch (message.role) {
      case 'user': return session.append('user/message', message, { surfaceOp: 'append' })
      case 'system': return session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
      case 'assistant': return session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
      case 'tool': return session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
      default: throw new Error('Fixture uses only explicit source roles')
    }
  }
  const prefixMessage = createSystemMessage('unmanaged original prefix'), prefix = append(prefixMessage), firstManaged = session.seq
  const previous: SessionEvent[] = [], clock: Message[] = [prefixMessage]
  if (settings.leadingHidden) {
    const start = append(createBlockStart(1, Buffer.alloc(32, 9).toString('base64url'))), body = user('hidden prior original')
    previous.push(start, append(body), append(createBlockEnd(readBlockTag(deriveEventMessage(start)!)!)))
    clock.push(body)
  }
  const number = settings.leadingHidden ? 2 : 1
  const start = append(createBlockStart(number, hash)); original.push(start)
  if (settings.leadingHidden) original.push(append(createSystemMessage('')))
  for (const text of settings.leadingHidden ? ['body X', 'body Y'] : []) { const message = user(text); original.push(append(message)); clock.push(message) }
  for (const message of settings.body ?? [user('actual body')]) { original.push(append(message)); clock.push(message) }
  const end = append(createBlockEnd(readBlockTag(deriveEventMessage(start)!)!)); original.push(end)
  const tailStart = append(createBlockStart(number + 1, Buffer.alloc(32, 8).toString('base64url')))
  const tail = user('open following body'), tailEvent = append(tail); clock.push(tail)
  const representation = settings.representation ?? 'raw'
  const reduced = 'accepted longer summary '.repeat(35), minimal = 'brief'
  let receipt: SessionEvent | undefined, hidden: SessionEvent | undefined
  if (representation !== 'raw') {
    const carrier = buildReplacementCarrier({ decisionKey: '["assembly",1]', ownerSessionId: session.id,
      choice: { blockNumber: number, hash, targetRepresentation: representation }, text: representation === 'reduced' ? reduced : minimal })
    if (carrier.role !== 'user') throw new Error('Expected visible carrier')
    receipt = session.append('user/message', carrier, {
      surfaceOp: { op: 'replace', startSeq: original[0]!.seq, endSeq: end.seq }, sourceEventSeqs: original.map(event => event.seq),
    })
  }
  if (settings.leadingHidden) {
    const carrier = buildReplacementCarrier({ decisionKey: '["assembly",0]', ownerSessionId: session.id,
      choice: { blockNumber: 1, hash: Buffer.alloc(32, 9).toString('base64url'), targetRepresentation: 'hidden' }, text: null })
    if (carrier.role !== 'system') throw new Error('Expected hidden carrier')
    hidden = session.append('system/message', { turn: 1, step: 1, message: carrier }, {
    surfaceOp: { op: 'replace', startSeq: previous[0]!.seq, endSeq: previous.at(-1)!.seq }, sourceEventSeqs: previous.map(event => event.seq),
  })
  }
  const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(event.seq === receipt?.seq ? 500 : event.seq === hidden?.seq ? 600 : (event.seq + 1) * 10),
    seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash })
  const rawPrefix = session.snapshotEvents(), raw = original.map(ref)
  const sealHistoryActivityId = activityId((end.seq + 1) * 10 + 1), sealCut = rawCut(end.seq + 1)
  const first = measureFixedOriginalHistory({ capture: { basisActivityId: activityBasis(ref(end).activityId), rawEnd: sealCut,
    dependsOnActivityId: ref(end).activityId, historyAnchor: null, historyWindow: rawPrefix.slice(0, sealCut).map(ref) },
  events: rawPrefix.slice(0, sealCut) }, meter)
  const sealReading = await first; await first.actual
  let historyAnchor = { activityId: sealHistoryActivityId, dependsOnActivityId: ref(end).activityId, sourceRawEnd: sealCut, reading: sealReading }
  if (representation !== 'raw') {
    const decisionCut = rawCut(tailEvent.seq + 1), events = rawPrefix.slice(historyAnchor.reading.anchorStartSeq, decisionCut)
    const second = measureFixedOriginalHistory({ capture: { basisActivityId: activityBasis(250), rawEnd: decisionCut,
      dependsOnActivityId: ref(tailEvent).activityId, historyAnchor, historyWindow: events.map(ref) }, events }, meter)
    const reading = await second; await second.actual
    historyAnchor = { activityId: activityId(250), dependsOnActivityId: ref(tailEvent).activityId, sourceRawEnd: decisionCut, reading }
  }
  const rating = { activityId: activityId(representation === 'raw' ? 300 : 500), retentionLevel: representation === 'raw' ? 0 as const : 2 as const,
    foregroundHistoryMeasurementActivityId: historyAnchor.activityId, ratedAtTokens: historyAnchor.reading.tokens }
  const prepared: PreparedBlockText = { summary: { completionActivityId: activityId(300), reducedPayloadId: canonicalJsonHash(reduced).hash,
    minimalPayloadId: canonicalJsonHash(minimal).hash, auditPayloadId: canonicalJsonHash({ accepted: true }).hash }, rating, reduced, minimal }
  const captured: CapturedBlock = { block: { blockNumber: blockNumber(number), hash, startTagSeq: rawSeq(start.seq), endTagSeq: rawSeq(end.seq),
    sealActivityId: activityId((end.seq + 1) * 10 + 2), foregroundHistoryMeasurementActivityId: sealHistoryActivityId,
    representation, summary: prepared.summary, rating, expiryActivityId: null, protection: { latestUserInputActivityId: null, openToolCallIds: [] },
    candidateMeasurementActivityId: null, unpreparedMeasurementActivityId: null, volumeMeasurementActivityId: null, sample: null },
  sources: { blockNumber: blockNumber(number), raw, receipt: receipt === undefined ? null : ref(receipt) } }
  const source: SessionSourceAssemblyInput = { capture: { basisActivityId: activityBasis(1_000), rawEnd: rawCut(session.seq),
    dependsOnActivityId: ref(rawPrefix.at(-1)!).activityId, firstManagedRawBoundary: rawCut(firstManaged), blocks: [captured], historyAnchor,
    historyWindow: rawPrefix.slice(historyAnchor.reading.anchorStartSeq).map(ref) }, surface: modelSurfaceFixture(session), rawPrefix, projectedMessages: foldSurface(rawPrefix).projectedMessages,
  controls: { request: { ...config, tools: [structuredClone(declaration)], system: 'one-shot system' }, loggedHeader: session.requestHeader(), loggedToolHistory: session.toolHistory() },
  summaries: [{ captured, prepared }] }
  return { source, captured, prepared, session, prefix, tailStart, tail, clock, original }
}

describe('pure assembly of one fixed public source', () => {
  it('preserves all source identities and measures actual four tiers with system and ordered tool schemas', async () => {
    const f = await fixture(), input = assembleFixedBlockReadingsInput(f.source, [f.captured])
    expect(input.capture).toBe(f.source.capture); expect(input.surface).toBe(f.source.surface)
    expect(input.targets[0]!.captured).toBe(f.captured); expect(input.targets[0]!.prepared).toBe(f.prepared)
    expect(input.targets[0]!.rawModelNodes).toBeNull()
    expect(Object.isFrozen(input.controls.tools[0]!.parameters)).toBe(true)
    expect(JSON.stringify(input.controls.tools)).toBe(JSON.stringify(f.source.controls.request.tools))
    const result = await measureFixedBlockReadings(input, meter)
    const messages = projectShutterContext(f.source.surface, f.source.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.source.rawPrefix[seq]!)).nodes.map(node => node.message)
    const expected = await meter.countRequest({ ...nativeRequestControls(captureRequestControls(f.source.controls.request)), messages })
    expect(result.context.inputTokens).toBe(expected)
    expect(result.blocks[0]!.rawContextTokens).toBe(expected)
    expect(result.blocks[0]!.reducedContextTokens!).toBeGreaterThan(result.blocks[0]!.rawContextTokens)
    expect(result.blocks[0]!.hiddenContextTokens).toBeGreaterThan(0)
    expect(result.context.controlOverrides).toBe(input.controlOverrides)
    expect(f.captured.block.sample).toBeNull()
  })

  it('reconstructs compressed originals with gap/null/start and a preceding hidden nonmonotone surface', async () => {
    const f = await fixture({ representation: 'reduced', leadingHidden: true }), input = assembleFixedBlockReadingsInput(f.source, [f.captured])
    const nodes = input.targets[0]!.rawModelNodes!
    expect(nodes.map(node => node.seq)).toEqual(f.captured.sources.raw.map(ref => ref.seq))
    expect(nodes[1]!.message).toBeNull()
    expect(readBlockTag(nodes.find(node => node.seq === f.captured.block.startTagSeq)!.message!)!.number).toBe(2)
    expect(f.source.surface.nodes.some((node, index, all) => index > 0 && node.seq < all[index - 1]!.seq)).toBe(true)
    expect(f.source.capture.blocks.map(item => item.block.blockNumber)).toEqual([2]) // Hidden block 1 is a surface neighbor, never a new sample target.
    const measured = await measureFixedBlockReadings(input, meter)
    expect(measured.blocks[0]!.sourceRepresentation).toBe('reduced')
    expect(measured.context.inputTokens).toBe(measured.blocks[0]!.reducedContextTokens)
    expect(measured.blocks[0]!.rawContextTokens).toBeLessThan(measured.blocks[0]!.reducedContextTokens!)
    expect(f.source.surface.nodes.filter(node => node.message === null).length).toBeGreaterThan(0)
  })

  it('uses the same-prefix public override map and legal fallback for cold originals', async () => {
    const f = await fixture({ representation: 'minimal' }), event = f.original.find(event => deriveEventMessage(event)?.source.kind === 'user')!
    const original = deriveEventMessage(event)!
    if (original.role !== 'user') throw new Error('Fixture projection must preserve its real user identity')
    const projected = freezeMessage({ ...original, content: [{ type: 'text' as const, text: 'fixed public projection' }] })
    const map = new Map(f.source.projectedMessages); map.set(event.seq, projected)
    const input = assembleFixedBlockReadingsInput({ ...f.source, projectedMessages: map }, [f.captured]), nodes = input.targets[0]!.rawModelNodes!
    expect(nodes.find(node => node.seq === event.seq)!.message).toBe(projected)
    const start = f.original.find(event => Number(event.seq) === f.captured.block.startTagSeq)!
    expect(nodes.find(node => node.seq === start.seq)!.message).toBe(deriveEventMessage(start))
  })

  it('keeps original-history content independent of current replacement surface and one-shot controls', async () => {
    const call = ToolCallId('source-call'), body = [user('question'), createAssistantMessage({ source: route, content: [
      { type: 'reasoning', text: 'original reasoning' }, { type: 'tool-call', id: call, name: 'read', arguments: '{"zebra":1,"alpha":2}' },
    ] }), createToolResultMessage({ callId: call, isError: false, content: [{ type: 'text', text: 'original result' }] })]
    const f = await fixture({ representation: 'reduced', body }), input = assembleFixedOriginalHistoryInput(f.source)
    expect(input.capture).toBe(f.source.capture)
    expect(input.events[0]).toBe(f.source.rawPrefix[f.source.capture.historyWindow[0]!.seq])
    const header = f.source.rawPrefix[0]!
    if (header.type !== 'request/header') throw new Error('Fixture lost its real historical header')
    expect(Object.keys(header.data.header.tools![0]!.parameters.properties!)).toEqual(['zebra', 'alpha'])
    const reading = await measureFixedOriginalHistory(input, meter)
    expect(reading.tokens).toBe(await meter.countRange(f.clock))
    const differentControl = { ...f.source, controls: { ...f.source.controls, request: { ...f.source.controls.request, system: 'another one-shot' } } }
    expect((await measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(differentControl), meter)).tokens).toBe(reading.tokens)
  })

  it('assembles only final choices and compares a complete plan with the system/control prefix intact', async () => {
    const f = await fixture({ representation: 'reduced' }), input = assembleFixedContextPlanInput(f.source, [{ captured: f.captured, targetRepresentation: 'hidden' }])
    expect(input.choices[0]!.captured).toBe(f.captured)
    const result = await inspectFixedContextPlan(input, meter), controls = nativeRequestControls(captureRequestControls(f.source.controls.request))
    const current = projectShutterContext(f.source.surface, f.source.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.source.rawPrefix[seq]!)).nodes.map(node => node.message)
    const oracle = await meter.inspect({ inputs: [{ id: 'I', context: { ...controls, messages: current }, blocks: [] },
      { id: 'plan', context: { ...controls, messages: [deriveEventMessage(f.prefix)!, deriveEventMessage(f.tailStart)!, f.tail] }, blocks: [] }], comparisons: [{ id: 'p', left: 'I', right: 'plan' }] })
    expect(result.planTokens).toBe(oracle.inputs[1]!.inputTokens)
    expect(result.planHash).toBe(oracle.inputs[1]!.inputHash)
    expect(result.rewritePosition).toBe(oracle.comparisons[0]!.firstDifferenceTokens)
    expect(f.captured.block.representation).toBe('reduced')
  })

  it('fixes actual control values without modifying input history or borrowing a later live surface', async () => {
    const f = await fixture(), before = JSON.stringify(f.source.rawPrefix), input = assembleFixedBlockReadingsInput(f.source, [f.captured])
    const fixedControls = JSON.stringify(input.controls), fixedOverrides = input.controlOverrides
    Object.assign(f.source.controls.request, { system: 'changed after assembly' })
    f.source.controls.request.tools![0]!.parameters.changed = true
    f.session.append('user/message', user('future message'), { surfaceOp: 'append' })
    expect(JSON.stringify(input.controls)).toBe(fixedControls)
    expect(input.controlOverrides).toBe(fixedOverrides)
    expect(JSON.stringify(f.source.rawPrefix)).toBe(before)
    expect(() => assembleFixedBlockReadingsInput({ ...f.source, surface: modelSurfaceFixture(f.session) }, [f.captured])).toThrow('prefix differs')
    const result = await measureFixedBlockReadings(input, meter)
    const expected = await meter.countRequest({ ...input.controls,
      messages: projectShutterContext(input.surface, input.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(input.rawPrefix[seq]!)).nodes.map(node => node.message) })
    expect(result.context.inputTokens).toBe(expected)
  })

  it('rejects foreign/duplicate block identity, incomplete prefixes, wrong raw hashes and references beyond the cut', async () => {
    const f = await fixture({ representation: 'reduced' })
    expect(() => assembleFixedBlockReadingsInput(f.source, [{ ...f.captured }])).toThrow('exact block')
    expect(() => assembleFixedBlockReadingsInput(f.source, [f.captured, f.captured])).toThrow('exact block')
    expect(() => assembleFixedContextPlanInput(f.source, [{ captured: { ...f.captured }, targetRepresentation: 'hidden' }])).toThrow('exact block')
    expect(() => assembleFixedContextPlanInput(f.source, [])).toThrow('empty downgrade')
    expect(() => assembleFixedOriginalHistoryInput({ ...f.source, rawPrefix: f.source.rawPrefix.slice(0, -1) })).toThrow('complete raw prefix')
    const tampered = (ref: RawRef): SessionSourceAssemblyInput => {
      const captured = { ...f.captured, sources: { ...f.captured.sources, raw: [ref, ...f.captured.sources.raw.slice(1)] } }
      return { ...f.source, capture: { ...f.source.capture, blocks: [captured] }, summaries: [{ captured, prepared: f.prepared }] }
    }
    const wrongHash = tampered({ ...f.captured.sources.raw[0]!, eventHash: 'a'.repeat(64) })
    expect(() => assembleFixedBlockReadingsInput(wrongHash, wrongHash.capture.blocks)).toThrow('complete accepted envelope')
    const outside = tampered({ ...f.captured.sources.raw[0]!, seq: rawSeq(f.source.capture.rawEnd) })
    expect(() => assembleFixedBlockReadingsInput(outside, outside.capture.blocks)).toThrow('exceeds the fixed source')
    expect(() => assembleFixedBlockReadingsInput({ ...f.source, capture: { ...f.source.capture, dependsOnActivityId: null } }, [f.captured])).toThrow('real processed raw')
    const history = { ...f.source, capture: { ...f.source.capture, historyWindow: [{ ...f.source.capture.historyWindow[0]!, eventHash: 'b'.repeat(64) }, ...f.source.capture.historyWindow.slice(1)] } }
    expect(() => assembleFixedOriginalHistoryInput(history)).toThrow('complete accepted envelope')
  })

  it('refuses missing/corrupt/current-vs-late summary material instead of replacing the old capture', async () => {
    const f = await fixture()
    expect(() => assembleFixedBlockReadingsInput({ ...f.source, summaries: [] }, [f.captured])).toThrow('fixed cold text')
    expect(() => assembleFixedBlockReadingsInput({ ...f.source, summaries: [{ captured: { ...f.captured }, prepared: f.prepared }] }, [f.captured])).toThrow('exact captured block')
    expect(() => assembleFixedBlockReadingsInput({ ...f.source, summaries: [{ captured: f.captured, prepared: { ...f.prepared, minimal: 'wrong text' } }] }, [f.captured])).toThrow('content identity')
    const captured = { ...f.captured, block: { ...f.captured.block, summary: null, rating: null } }
    const late = { ...f.prepared, summary: { ...f.prepared.summary, completionActivityId: activityId(1_500) } }
    const oldSource = { ...f.source, capture: { ...f.source.capture, blocks: [captured] }, summaries: [{ captured, prepared: late }] }
    expect(() => assembleFixedBlockReadingsInput(oldSource, [captured])).toThrow('accepted fixed references')
    expect(f.captured.block.summary).toBe(f.prepared.summary)
  })

  it('does not turn a real null-only initial surface and one-shot system into an ordinary context or baseline zero', () => {
    const session = testSession(SessionId(`empty-source-${++serial}`))
    session.append('request/header', { reason: 'initial', header: { config: route } })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
    const rawPrefix = session.snapshotEvents(), historyWindow = rawPrefix.map((event): RawRef => ({ activityId: activityId((event.seq + 1) * 10),
      seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash }))
    const source: SessionSourceAssemblyInput = { capture: { basisActivityId: activityBasis(30), rawEnd: rawCut(session.seq),
      dependsOnActivityId: historyWindow.at(-1)!.activityId, firstManagedRawBoundary: rawCut(1), blocks: [], historyAnchor: null, historyWindow },
    surface: modelSurfaceFixture(session), rawPrefix, projectedMessages: foldSurface(rawPrefix).projectedMessages,
    controls: { request: { ...route, tools: [], system: 'one-shot only' }, loggedHeader: session.requestHeader(), loggedToolHistory: session.toolHistory() }, summaries: [] }
    expect(source.surface.nodes[0]!.message).toBeNull()
    expect(() => assembleFixedBlockReadingsInput(source, [])).toThrow('must not be empty')
  })

  it('adds an explicit accepted late-first hypothesis and plan without revising the original I or its old sample', async () => {
    const f = await fixture(), captured = { ...f.captured, block: { ...f.captured.block, summary: null, rating: null } }
    const source = { ...f.source, capture: { ...f.source.capture, blocks: [captured] }, summaries: [] }
    const prepared = { ...f.prepared, summary: { ...f.prepared.summary, completionActivityId: activityId(1_500) },
      rating: { ...f.prepared.rating, activityId: activityId(1_500) } }
    const beforeSource = JSON.stringify(source), firstInput = assembleFixedBlockReadingsInput(source, [captured])
    const first = measureFixedBlockReadings(firstInput, meter), unknown = await first; await first.actual
    const oldSample = JSON.stringify(unknown)
    expect(unknown.blocks[0]!.reducedContextTokens).toBeNull(); expect(unknown.blocks[0]!.ratingActivityId).toBeNull()
    const hypotheses = [{ captured, prepared }], knownInput = assembleFixedBlockReadingsInput(source, [captured], hypotheses)
    expect(knownInput.capture).toBe(source.capture); expect(knownInput.surface).toBe(source.surface); expect(knownInput.rawPrefix).toBe(source.rawPrefix)
    const reading = measureFixedBlockReadings(knownInput, meter), known = await reading; await reading.actual
    expect(known.context).toEqual(unknown.context)
    expect(known.blocks[0]!.ratingActivityId).toBe(1_500); expect(known.blocks[0]!.reducedContextTokens).not.toBeNull(); expect(known.blocks[0]!.minimalContextTokens).not.toBeNull()
    const planInput = assembleFixedContextPlanInput(source, [{ captured, targetRepresentation: 'minimal' }], hypotheses)
    const plan = inspectFixedContextPlan(planInput, meter), planned = await plan; await plan.actual
    const input = meter.inspect({ inputs: [prepareFixedContextInput(firstInput, [captured])], comparisons: [] }), original = await input; await input.actual
    expect(planned.inputHash).toBe(original.inputs[0]!.inputHash); expect(planned.inputTokens).toBe(unknown.context.inputTokens)
    expect(planned.planTokens).toBe(known.blocks[0]!.minimalContextTokens)
    expect(JSON.stringify(source)).toBe(beforeSource); expect(JSON.stringify(unknown)).toBe(oldSample)
    expect(source.summaries).toEqual([]); expect(captured.block.summary).toBeNull(); expect(captured.block.rating).toBeNull()
  })

  it('rejects late material smuggled into original knowledge, foreign/duplicate hypotheses, invalid initial ratings and wrong immutable text', async () => {
    const f = await fixture(), captured = { ...f.captured, block: { ...f.captured.block, summary: null, rating: null } }
    const source = { ...f.source, capture: { ...f.source.capture, blocks: [captured] }, summaries: [] }
    const prepared = { ...f.prepared, summary: { ...f.prepared.summary, completionActivityId: activityId(1_500) },
      rating: { ...f.prepared.rating, activityId: activityId(1_500) } }, hypothesis = { captured, prepared }
    expect(() => assembleFixedBlockReadingsInput({ ...source, summaries: [hypothesis] }, [captured])).toThrow('accepted fixed references')
    expect(() => assembleFixedBlockReadingsInput(source, [captured], [{ ...hypothesis, captured: { ...captured } }])).toThrow('original captured block')
    expect(() => assembleFixedBlockReadingsInput(source, [captured], [hypothesis, hypothesis])).toThrow('original captured block')
    expect(() => assembleFixedContextPlanInput(source, [{ captured, targetRepresentation: 'minimal' }], [{ captured,
      prepared: { ...prepared, rating: { ...prepared.rating, activityId: activityId(1_501) } } }])).toThrow('initial summary rating')
    expect(() => assembleFixedBlockReadingsInput(source, [captured], [{ captured, prepared: { ...prepared,
      summary: { ...prepared.summary, completionActivityId: activityId(1_000) }, rating: { ...prepared.rating, activityId: activityId(1_000) } } }])).toThrow('accepted after its basis')
    expect(() => assembleFixedContextPlanInput(source, [{ captured, targetRepresentation: 'minimal' }], [{ captured,
      prepared: { ...prepared, minimal: 'another immutable payload' } }])).toThrow('content identity')
    expect(() => assembleFixedBlockReadingsInput(f.source, [f.captured], [{ captured: f.captured, prepared }])).toThrow('otherwise unprepared')
  })

})
