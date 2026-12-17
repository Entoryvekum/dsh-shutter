import { testSession, testReplayData } from './test-session.js'
import { prefixInput } from './prefix-input-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { SessionId, SessionLogOffset, SESSION_FORMAT_VERSION, deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionMessageProjection, SessionMessageProjectionContext } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createSystemMessage, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'

import { describe, expect, it } from 'vitest'
import { assembleMaintenanceInput, reconstructCallInputs, reconstructPrefixSurface, restorePrefixRequestControls } from '../src/call/call-input-reconstruction.js'
import type { CallInputMaterial, ResolvedRequestInputPart } from '../src/call/call-input-reconstruction.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { localRequestPartMessage } from '../src/call/request-message.js'
import { createForegroundInputOverride } from '../src/call/request-message-overrides.js'
import { createRequestControlOverrides, nativeRequestControls, partitionRequestControlOverrides } from '../src/call/request-controls.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, rawCut, rawSeq, routeId } from '../src/storage/primitives.js'
import { readShutterProjectionSource, projectShutterContext } from '../src/source/shutter-context-projection.js'
import type { JsonValue } from '../src/storage/primitives.js'
import type { CallInputSource, CallInputSourcePart, CallReferenceCapture, MaintenanceReplay } from '../src/storage/accounting/call-types.js'
import type { PayloadValue, RawRef } from '../src/storage/core/source-types.js'

const route = { provider: 'p', model: 'm' }, hash = Buffer.alloc(32, 7).toString('base64url')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(10 + event.seq * 2), seq: rawSeq(event.seq),
  eventType: event.type, eventHash: canonicalJsonHash(event).hash })
function dictionary(value: JsonValue): PayloadValue {
  const saved = canonicalJsonHash(value)
  return { payloadId: saved.hash, value: JSON.parse(saved.json) as JsonValue }
}

/** Real public Session/fold source plus a narrow legal source-graph fixture. These tests verify
 * pure reconstruction and actual native encoding, not SQL acceptance, actual call issuance or
 * execution ownership. Mixed activity addresses are independent of original seqs/cuts. */
function fixture(definitions: readonly SessionMessageProjection[] = [], lateStart = false) {
  const session = testSession(SessionId('call-input-source'), undefined, undefined, undefined, definitions)
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
  const oldHeader = { config: { ...route, temperature: 0.2 }, tools: [{ name: 'old', description: 'historical',
    parameters: { type: 'object', properties: { zeta: { type: 'integer' }, alpha: { type: 'string' } } } }] }
  const header = session.append('request/header', { reason: 'initial', header: oldHeader })
  const system = session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('initial system') }, { surfaceOp: 'append' })
  const firstManaged = session.seq, start = session.append('user/message', createBlockStart(1, hash), { surfaceOp: 'append' })
  const body = session.append('user/message', user('first body'), { surfaceOp: 'append' })
  const end = session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' })
  const appendStart2 = () => session.append('user/message', createBlockStart(2, Buffer.alloc(32, 8).toString('base64url')), { surfaceOp: 'append' })
  const earlyStart2 = lateStart ? undefined : appendStart2()
  const x = session.append('user/message', user('member X'), { surfaceOp: 'append' }), y = session.append('user/message', user('member Y'), { surfaceOp: 'append' })
  const start2 = earlyStart2 ?? appendStart2()
  const body2 = session.append('user/message', user('second body'), { surfaceOp: 'append' })
  const end2 = session.append('user/message', createBlockEnd(readBlockTag(start2.data)!), { surfaceOp: 'append' }), cut = rawCut(session.seq)
  session.append('request/header', { reason: 'series', header: { config: { ...route, temperature: 0.9 },
    tools: [{ name: 'future', description: 'outside original summary cut', parameters: { type: 'object', properties: {} } }] } })
  session.append('user/message', createBlockStart(3, Buffer.alloc(32, 9).toString('base64url')), { surfaceOp: 'append' })
  const source = (): CallInputMaterial => ({ rawPrefix: session.snapshotEvents(), sessionHeader: session.header,
    inheritedEventCount: session.inheritedEventCount, replayData: testReplayData, projectionDefinitions: definitions, capture: { firstManagedRawBoundary: rawCut(firstManaged) } })
  const ordered = [system, start, body, end, start2, x, y, body2, end2]
  return { session, source, cut, header, system, start, body, end, start2, body2, end2, x, y, ordered, oldHeader }
}
function graphSources(inputs: readonly CallInputSource[]): Pick<CallReferenceCapture, 'basisActivityId' | 'inputs'> {
  return { basisActivityId: activityBasis(1_000), inputs }
}
function maintenance(f: ReturnType<typeof fixture>, start: number, base: number | null,
  parts: readonly CallInputSourcePart[]): CallInputSource {
  return { purpose: 'summary', startActivityId: activityId(start), taskStartActivityId: activityId(100), routeId: routeId(1),
    originalPriceActivityId: activityId(140), basisActivityId: activityBasis(90), rawEnd: f.cut, generationOptions: {},
    end: { activityId: activityId(start + 1), kind: 'complete', pullObserved: true }, baseCallStartActivityId: base === null ? null : activityId(base), parts }
}

describe('fixed actual input reconstruction', () => {
  it('validates control replay with the fixed projection and excludes later headers', () => {
    const projected: number[] = []
    const definition: SessionMessageProjection = Object.freeze({ type: 'request/header',
      project(event: SessionEvent) { projected.push(event.seq); return new Map() } })
    const f = fixture([definition]), source = f.source(), before = JSON.stringify(source.rawPrefix)
    const delta = createRequestControlOverrides({ request: { ...route, temperature: 0.4, tools: [], system: 'adopted one-shot system' },
      loggedHeader: f.oldHeader, loggedToolHistory: { tools: f.oldHeader.tools, updates: [] } })
    const baseline = projected.length, restored = restorePrefixRequestControls(source, f.cut, delta)
    // The public Session validates projected events even when only the header is requested.
    expect(projected.slice(baseline)).toEqual([f.header.seq])
    expect(restored).toEqual({ temperature: 0.4, tools: [], system: 'adopted one-shot system' })
    expect(Object.hasOwn(restored, 'toolHistory')).toBe(false)
    const surface = reconstructPrefixSurface(source, f.cut)
    expect(surface.rawEnd).toBe(f.cut)
    expect(projectShutterContext(surface, source.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(source.rawPrefix[seq]!)).nodes.map(node => node.message)).toEqual(f.ordered.map(event => deriveEventMessage(event)))
    expect(surface.nodes.map(node => node.seq).indexOf(f.x.seq)).toBeGreaterThan(surface.nodes.map(node => node.seq).indexOf(f.start2.seq))
    expect(Object.isFrozen(surface)).toBe(true); expect(Object.isFrozen(surface.nodes)).toBe(true)
    expect(JSON.stringify(source.rawPrefix)).toBe(before)
    expect(() => reconstructPrefixSurface(source, rawCut(source.rawPrefix.length + 1))).toThrow('complete contiguous')
    expect(() => restorePrefixRequestControls(source, f.cut, '{"set":{},"omit":[]}')).toThrow('empty control difference')
  })

  it('uses the original raw cut for controls/model order and does not borrow a future start or later header', () => {
    const f = fixture(), source = f.source(), before = JSON.stringify(source.rawPrefix)
    const original = prefixInput(source, f.cut)
    expect(original.messages).toEqual(f.ordered.map(event => deriveEventMessage(event)))
    expect(original.controls).toEqual({ temperature: 0.2, tools: f.oldHeader.tools, toolHistory: { tools: f.oldHeader.tools, updates: [] } })
    const closed = prefixInput(source, rawCut(f.start2.seq))
    expect(closed.messages.at(-1)).toBe(f.end.data)
    expect(closed.messages).not.toContain(f.x.data)
    expect(closed.messages).not.toContain(f.y.data)
    expect(closed.messages).not.toContain(f.start2.data)
    expect(prefixInput(source, rawCut(source.rawPrefix.length)).controls.temperature).toBe(0.9)
    expect(JSON.stringify(source.rawPrefix)).toBe(before)
  })

  it('rejects the original source gap even when a later start exists instead of reordering model input', () => {
    const f = fixture([], true), source = f.source(), before = JSON.stringify(source.rawPrefix)
    expect(() => prefixInput(source, f.cut)).toThrow('before its successor start')
    expect(() => reconstructPrefixSurface(source, f.cut)).not.toThrow() // Public surface replay alone is not managed admission.
    expect(JSON.stringify(source.rawPrefix)).toBe(before)
  })

  it('keeps root/repair/truncation/deletion and same-input retry exact through the same sender builder and native encoding', async () => {
    const f = fixture(), instruction = dictionary('fixed instruction'), feedback = dictionary('repair remaining B only')
    const replay = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'readable partial response' }] })
    const responses: MaintenanceReplay[] = [{ endActivityId: activityId(201), replayMessage: replay as unknown as JsonValue }]
    const raw = f.ordered.map(event => ({ raw: ref(event) })), root = maintenance(f, 200, null, [...raw, { payloadId: instruction.payloadId }])
    const repair = maintenance(f, 300, 200, [{ replayEndActivityId: activityId(201) }, { payloadId: feedback.payloadId }])
    const retry = maintenance(f, 400, 300, [])
    const reset = maintenance(f, 500, null, [...raw, { payloadId: instruction.payloadId }, { payloadId: feedback.payloadId }])
    const changed = maintenance(f, 600, null, [{ raw: ref(f.body2) }, { payloadId: feedback.payloadId }])
    const roots = [root, repair, retry, reset, changed]
    const originalMessages = f.ordered.map(event => deriveEventMessage(event)!)
    const expected = [
      [...originalMessages, localRequestPartMessage(instruction.value)],
      [...originalMessages, localRequestPartMessage(instruction.value), replay, localRequestPartMessage(feedback.value)],
      [...originalMessages, localRequestPartMessage(instruction.value), replay, localRequestPartMessage(feedback.value)],
      [...originalMessages, localRequestPartMessage(instruction.value), localRequestPartMessage(feedback.value)],
      [f.body2.data, localRequestPartMessage(feedback.value)],
    ]
    const source = f.source(), meter = new ContextMeter(nativeArtifacts.meter)
    try {
      for (const [index, current] of roots.entries()) {
        const graph = index === 1 ? [repair, root] : index === 2 ? [retry, repair, root] : [current]
        const inputs = reconstructCallInputs(graphSources(graph), [current.startActivityId], source, [instruction, feedback], responses)
        const rebuilt = inputs.get(current.startActivityId)!
        expect(rebuilt.messages).toEqual(expected[index])
        const base = current.purpose === 'foreground' || current.baseCallStartActivityId === null ? [] : inputs.get(current.baseCallStartActivityId)!.messages
        const resolved: readonly ResolvedRequestInputPart[] = index === 1 ? [{ replay }, { local: 'repair remaining B only' }] : index === 2 ? []
          : index === 3 ? [...raw, { local: 'fixed instruction' }, { local: 'repair remaining B only' }]
            : index === 4 ? [{ raw: ref(f.body2) }, { local: 'repair remaining B only' }] : [...raw, { local: 'fixed instruction' }]
        const assembled = assembleMaintenanceInput(source, f.cut, base, resolved)
        expect(assembled.messages).toEqual(expected[index])
        expect(assembled.logged).toEqual({ loggedHeader: f.oldHeader, loggedToolHistory: { tools: f.oldHeader.tools, updates: [] } })
        if (index === 2) {
          expect(inputs.has(activityId(300))).toBe(true); expect(inputs.has(activityId(400))).toBe(true)
          expect(inputs.get(activityId(400))).not.toBe(inputs.get(activityId(300)))
          expect(inputs.get(activityId(400))!.messages).toEqual(inputs.get(activityId(300))!.messages)
        }
        const actual = { messages: rebuilt.messages, ...nativeRequestControls(rebuilt.controls) }
        const oracle = { messages: expected[index]!, tools: f.oldHeader.tools, toolHistory: { tools: f.oldHeader.tools, updates: [] } }
        const comparison = await meter.inspect({ inputs: [{ id: 'rebuilt', context: actual, blocks: [] }, { id: 'expected', context: oracle, blocks: [] }],
          comparisons: [{ id: 'full', left: 'rebuilt', right: 'expected' }] })
        expect(comparison.inputs[0]!.inputHash).toBe(comparison.inputs[1]!.inputHash)
        expect(comparison.comparisons[0]!.firstDifferenceTokens).toBe(comparison.inputs[0]!.inputTokens)
      }
    } finally { await meter.dispose() }
  })

  it('recovers foreground necessary messages and scalar/tool presence from the original source without selecting its route', () => {
    const f = fixture(), source = f.source(), original = prefixInput(source, f.cut)
    const actual = [original.messages[0]!, user('actual middleware changed messages')]
    const full = createRequestControlOverrides({ request: { ...route, temperature: 0.2, tools: [], system: 'one-shot actual system' },
      loggedHeader: f.oldHeader, loggedToolHistory: { tools: f.oldHeader.tools, updates: [] } })
    const partitions = partitionRequestControlOverrides(full), override = dictionary(createForegroundInputOverride(original.messages, actual, full))
    const call: CallInputSource = { purpose: 'foreground', startActivityId: activityId(200), routeId: routeId(2), originalPriceActivityId: activityId(190),
      basisActivityId: activityBasis(ref(f.end2).activityId), rawEnd: f.cut, generationOptions: { scalarOverrides: partitions.scalarOverrides },
      inputOverridePayloadId: override.payloadId, end: { activityId: activityId(201), kind: 'committed', pullObserved: true } }
    const input = reconstructCallInputs(graphSources([call]), [call.startActivityId], source, [override], []).get(call.startActivityId)!
    expect(input.messages).toEqual(actual)
    expect(input.controls).toEqual({ temperature: 0.2, tools: [], system: 'one-shot actual system' })
    expect(Object.hasOwn(input.controls, 'toolHistory')).toBe(false)
    expect(Object.hasOwn(input.controls, 'provider')).toBe(false); expect(Object.hasOwn(input.controls, 'model')).toBe(false)
  })

  it('rebuilds multiple explicit roots and their exact closure, including a no-pull base and response-only source without its input', () => {
    const f = fixture(), instruction = dictionary('actual root instruction'), feedback = dictionary('new retry feedback')
    const base: CallInputSource = { ...maintenance(f, 200, null, [{ payloadId: instruction.payloadId }]),
      end: { activityId: activityId(201), kind: 'cancelled', pullObserved: false } }
    const retry = maintenance(f, 300, 200, [{ payloadId: feedback.payloadId }])
    const secondRoot = maintenance(f, 400, null, [{ raw: ref(f.body) }])
    const replay = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'actual older response' }] })
    const responseRoot = maintenance(f, 500, null, [{ replayEndActivityId: activityId(151) }])
    const input = graphSources([responseRoot, secondRoot, retry, base])
    const result = reconstructCallInputs(input, [retry.startActivityId, secondRoot.startActivityId, responseRoot.startActivityId, retry.startActivityId],
      f.source(), [instruction, feedback], [{ endActivityId: activityId(151), replayMessage: replay as unknown as JsonValue }])
    expect([...result.keys()]).toEqual([base.startActivityId, retry.startActivityId, secondRoot.startActivityId, responseRoot.startActivityId])
    expect(result.get(retry.startActivityId)?.messages).toEqual([localRequestPartMessage(instruction.value), localRequestPartMessage(feedback.value)])
    expect(result.get(secondRoot.startActivityId)?.messages).toEqual([f.body.data])
    expect(result.get(responseRoot.startActivityId)?.messages).toEqual([replay])
    expect(result.has(activityId(150))).toBe(false)
    expect(() => reconstructCallInputs(input, [retry.startActivityId], f.source(), [instruction, feedback], [])).toThrow('unselected')
    expect(() => reconstructCallInputs(graphSources([retry]), [retry.startActivityId], f.source(), [], [])).toThrow('Maintenance input base is not an earlier same-task fixed source')
    expect(reconstructCallInputs(graphSources([]), [], f.source(), [], []).size).toBe(0)
  })

  it('accepts explicit replacement carriers and shadowed raw sources, with same-cut projections including projected empty messages', () => {
    let target = -1
    const definition: SessionMessageProjection = Object.freeze({ type: 'request/context' as const,
      project(event: SessionEvent, context: SessionMessageProjectionContext) {
        if (event.type !== 'request/context') throw new Error('Wrong fixed event')
        const original = deriveEventMessage(context.events[target - context.baseSeq]!, context.messages)!
        return new Map([[context.events[target - context.baseSeq]!.seq, freezeMessage({ ...original,
          content: event.data.model === 'empty' ? [] : [{ type: 'text', text: event.data.model }] })]])
      } })
    const f = fixture([definition]); target = f.system.seq
    const message = buildReplacementCarrier({ decisionKey: '["original-parent",9]', ownerSessionId: f.session.id,
      choice: { blockNumber: 1, hash, targetRepresentation: 'reduced' }, text: 'prepared' })
    if (message.role !== 'user') throw new Error('Expected visible carrier')
    const receipt = f.session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: f.start.seq, endSeq: f.end.seq }, sourceEventSeqs: [f.start.seq, f.body.seq, f.end.seq],
    })
    f.session.append('request/context', { provider: 'p', model: 'same-cut projection' })
    const projectedCut = rawCut(f.session.seq)
    f.session.append('request/context', { provider: 'p', model: 'empty' })
    const source = f.source(), { messages: projected } = assembleMaintenanceInput(source, projectedCut, [], [{ raw: ref(receipt) }, { raw: ref(f.body) }, { raw: ref(f.system) }])
    expect(projected[0]).toEqual(receipt.data); expect(projected[1]).toEqual(f.body.data)
    expect(projected[2]!.content).toEqual([{ type: 'text', text: 'same-cut projection' }])
    const { messages: empty } = assembleMaintenanceInput(source, rawCut(source.rawPrefix.length), [], [{ raw: ref(f.system) }])
    expect(empty).toHaveLength(1); expect(empty[0]!.id).toBe(f.system.data.message.id); expect(empty[0]!.content).toEqual([])
    const rawEmpty = f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
    expect(() => assembleMaintenanceInput(f.source(), rawCut(f.session.seq), [], [{ raw: ref(rawEmpty) }])).toThrow('no actual Message')
    expect(assembleMaintenanceInput(f.source(), rawCut(f.session.seq), [], [{ local: rawEmpty.data.message }]).messages).toEqual([rawEmpty.data.message])
    expect(() => assembleMaintenanceInput(source, projectedCut, [], [{ raw: ref(f.header) }])).toThrow('not a Message event')
    expect(() => assembleMaintenanceInput(source, projectedCut, [], [{ raw: { ...ref(receipt), eventHash: '0'.repeat(64) } }])).toThrow('complete accepted event')
  })

  it('keeps response-only input references independent of the referenced call input graph', () => {
    const f = fixture(), feedback = dictionary('repair'), replay = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'retained replay' }] })
    const input = maintenance(f, 500, null, [{ replayEndActivityId: activityId(201) }, { payloadId: feedback.payloadId }])
    const rebuilt = reconstructCallInputs(graphSources([input]), [input.startActivityId], f.source(), [feedback],
      [{ endActivityId: activityId(201), replayMessage: replay as unknown as JsonValue }])
    expect([...rebuilt.keys()]).toEqual([input.startActivityId])
    expect(rebuilt.get(input.startActivityId)!.messages).toEqual([replay, localRequestPartMessage('repair')])
  })

  it('rejects an actual Message after task rawEnd even when it is present, has its exact hash and precedes the mixed basis', () => {
    const f = fixture(), future = f.session.append('user/message', user('after the fixed source seal, before SQL basis'), { surfaceOp: 'append' })
    const source = f.source(), later = ref(future)
    expect(later.seq).toBeGreaterThanOrEqual(f.cut)
    expect(later.activityId).toBeLessThanOrEqual(90)
    expect(source.rawPrefix[later.seq]).toBe(future)
    expect(() => assembleMaintenanceInput(source, f.cut, [], [{ raw: later }])).toThrow('fixed task cut')
    const call = maintenance(f, 200, null, [{ raw: later }])
    expect(() => reconstructCallInputs(graphSources([call]), [call.startActivityId], source, [], [])).toThrow('fixed task cut')
  })

  it('fails promised missing/corrupt sources, foreign/future bases and nonselected graph additions instead of inventing unknown input', () => {
    const f = fixture(), payload = dictionary('instruction'), call = maintenance(f, 200, null, [{ payloadId: payload.payloadId }])
    const capture = graphSources([call])
    expect(() => reconstructCallInputs(capture, [call.startActivityId], f.source(), [], [])).toThrow('promised local payload')
    expect(() => reconstructCallInputs(capture, [call.startActivityId], f.source(), [{ ...payload, value: 'different body' }], [])).toThrow('exact content address')
    const repair = maintenance(f, 300, 200, [])
    if (call.purpose === 'foreground') throw new Error('Fixture purpose changed')
    expect(() => reconstructCallInputs(graphSources([{ ...call, taskStartActivityId: activityId(99) }, repair]), [repair.startActivityId], f.source(), [payload], [])).toThrow('same-task')
    expect(() => reconstructCallInputs(graphSources([{ ...call, rawEnd: rawCut(f.cut - 1) }, repair]), [repair.startActivityId], f.source(), [payload], [])).toThrow('same-task')
    expect(() => reconstructCallInputs(graphSources([maintenance(f, 200, 200, [])]), [activityId(200)], f.source(), [], [])).toThrow('same-task')
    expect(() => reconstructCallInputs(graphSources([call, maintenance(f, 400, null, [])]), [call.startActivityId], f.source(), [payload], [])).toThrow('unselected')
    const response = maintenance(f, 300, null, [{ replayEndActivityId: activityId(201) }])
    expect(() => reconstructCallInputs(graphSources([response]), [response.startActivityId], f.source(), [], [{ endActivityId: activityId(201), replayMessage: null }])).toThrow('no actual retained')
    expect(() => prefixInput({ ...f.source(), rawPrefix: f.source().rawPrefix.slice(1) }, f.cut)).toThrow('missing')
  })

  it('validates dictionaries and source metadata before borrowing raw history, and skips it for an empty graph', () => {
    const f = fixture()
    const material = f.source()
    let reads = 0
    const observed: CallInputMaterial = {
      ...material,
      get rawPrefix() { reads++; return material.rawPrefix },
    }
    expect(reconstructCallInputs(graphSources([]), [], observed, [], []).size).toBe(0)
    expect(reads).toBe(0)
    const payload = dictionary('instruction')
    const call = maintenance(f, 200, null, [{ payloadId: payload.payloadId }])
    const invalid = { ...call, basisActivityId: activityBasis(200) }
    expect(() => reconstructCallInputs(graphSources([invalid]), [call.startActivityId], observed,
      [{ ...payload, value: 'changed body' }], [])).toThrow('unique exact content address')
    expect(reads).toBe(0)
    expect(() => reconstructCallInputs(graphSources([invalid]), [call.startActivityId], observed,
      [payload], [])).toThrow('unique real source order')
    expect(reads).toBe(0)
    const rebuilt = reconstructCallInputs(graphSources([call]), [call.startActivityId], observed, [payload], [])
    expect(reads).toBeGreaterThan(0)
    expect(rebuilt.get(call.startActivityId)!.messages).toEqual([localRequestPartMessage('instruction')])
  })

  it('clips actual inherited metadata at a historical cut without modifying the borrowed seed or using a synthetic seq', () => {
    const f = fixture(), seed = f.source().rawPrefix, id = SessionId('clipped-fork')
    const child = testSession(id, seed, { version: SESSION_FORMAT_VERSION, id, isSeeded: true, createdAt: Date.now() }, SessionLogOffset(seed.length))
    const source: CallInputMaterial = { ...f.source(), sessionHeader: child.header, inheritedEventCount: child.inheritedEventCount,
      rawPrefix: seed.slice(0, f.cut) }
    const before = JSON.stringify(source.rawPrefix), result = prefixInput(source, f.cut)
    expect(source.inheritedEventCount).toBeGreaterThan(source.rawPrefix.length)
    expect(result.messages).toEqual(f.ordered.map(event => deriveEventMessage(event)))
    expect(result.controls.temperature).toBe(0.2)
    expect(JSON.stringify(source.rawPrefix)).toBe(before)
  })
})
