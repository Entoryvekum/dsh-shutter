import { testSession, testReplayData } from './test-session.js'
import { prefixInput } from './prefix-input-fixture.js'
import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ReasoningEffortId, createMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, adoptSessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readApplicationTargetRange, validateApplicationReplacementRange, measureApplicationAfter } from '../src/measurement/application-input-readings.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { restorePrefixRequestControls } from '../src/call/call-input-reconstruction.js'
import type { CallInputMaterial } from '../src/call/call-input-reconstruction.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { createRequestControlOverrides, nativeRequestControls } from '../src/call/request-controls.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { readPayloads } from '../src/storage/accounting/payloads.js'
import { adoptBefore, readPendingApplications } from '../src/storage/maintenance/applications.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { AdoptedBeforeSource } from '../src/storage/maintenance/maintenance-types.js'
import type { RawRef } from '../src/storage/core/source-types.js'
import { applicationsFixture } from './storage/applications-fixture.js'

const options = nativeArtifacts.meter
const route = { provider: 'p', model: 'm' }, key = '["original-session",19]'
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
type Target = Parameters<typeof readApplicationTargetRange>[1]
const freezeJSON = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') { for (const member of Object.values(value)) freezeJSON(member); Object.freeze(value) }
  return value
}
function carrier(target: Target, ownerSessionId: string, decisionKey = key) {
  const { blockNumber, hash, targetRepresentation } = target.choice
  if (targetRepresentation === 'raw') throw new Error('A raw renewal has no physical carrier')
  return buildReplacementCarrier({ decisionKey, ownerSessionId, choice: { blockNumber, hash, targetRepresentation },
    text: targetRepresentation === 'hidden' ? null : 'accepted prepared body' })
}
let meter: ContextMeter, serial = 0
beforeAll(() => { meter = new ContextMeter(options, () => 'fixed file body') })
afterAll(async () => { await meter.dispose() })

/** Public immutable DSH source plus a narrow accepted-before/target counterpart. These pure
 * cases do not invent a receipt writer, an adopted SQL fact, a checkpoint or model stream.
 * The separate real SQL adoption case below proves that exact boundary without a fake raw FK. */
function fixture(settings: { head?: boolean; file?: boolean; system?: boolean } = {}) {
  const session = testSession(SessionId(`application-native-${++serial}`))
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
  const tools = [{ name: 'before_tool', description: 'old tool schema', parameters: { type: 'object', properties: { zebra: { type: 'string' }, alpha: { type: 'integer' } } } }]
  const header = { config: { ...route, temperature: 0.2, reasoningEffort: ReasoningEffortId('high') }, tools }
  session.append('request/header', { reason: 'initial', header })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage(settings.head === false ? '' : 'stable global head') }, { surfaceOp: 'append' })
  const firstManagedRawBoundary = rawCut(session.seq), originals: SessionEvent[][] = []
  const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(10 + event.seq * 2), seq: rawSeq(event.seq), eventType: event.type, eventHash: canonicalJsonHash(event).hash })
  const targets: Target[] = []
  for (const number of [1, 2]) {
    const events: SessionEvent[] = [], hash = Buffer.alloc(32, number).toString('base64url')
    const start = session.append('user/message', createBlockStart(number, hash), { surfaceOp: 'append' }); events.push(start)
    if (number === 2) {
      events.push(session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' }))
      events.push(session.append('user/message', user('ordinary member after true second start'), { surfaceOp: 'append' }))
    }
    events.push(session.append('user/message', user(`original block ${number} body`), { surfaceOp: 'append' }))
    events.push(session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' }))
    originals.push(events)
    targets.push({ choice: { blockNumber: blockNumber(number), hash, targetRepresentation: 'hidden', retentionLevel: null }, original: events.map(ref), receipt: null })
  }
  if (settings.file) {
    session.append('user/message', createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file',
    attachment: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'f.txt', bytes: 10 } }] }), { surfaceOp: 'append' })
  }
  const beforeCut = rawCut(session.seq), actual = { ...route, tools, reasoningEffort: ReasoningEffortId('high'),
    ...(settings.system === false ? {} : { system: 'adopted one-shot system' }) }
  const delta = createRequestControlOverrides({ request: actual, loggedHeader: header, loggedToolHistory: session.toolHistory() })
  const before: AdoptedBeforeSource = { measurement: { activityId: activityId(400), kind: 'context', basisActivityId: activityBasis(350),
    dependsOnActivityId: ref(session.snapshotEvents().at(-1)!).activityId, inputTokens: 200,
    foregroundHistoryMeasurementActivityId: activityId(300), baselineMeasurementActivityId: activityId(250) },
  adoptionActivityId: activityId(401), rawEnd: beforeCut, controlOverrides: delta }
  const source = (): CallInputMaterial => ({ rawPrefix: session.snapshotEvents(), sessionHeader: session.header,
    inheritedEventCount: session.inheritedEventCount, replayData: testReplayData, projectionDefinitions: [], capture: { firstManagedRawBoundary } })
  const append = (target: Target) => {
    const range = readApplicationTargetRange(source(), target, rawCut(session.seq))
    const message = carrier(target, session.id)
    const intent = { surfaceOp: { op: 'replace' as const, startSeq: session.snapshotEvents()[range.surfaceSourceSeqs[0]!]!.seq,
      endSeq: session.snapshotEvents()[range.surfaceSourceSeqs.at(-1)!]!.seq }, sourceEventSeqs: range.surfaceSourceSeqs.map(seq => session.snapshotEvents()[seq]!.seq) }
    return message.role === 'system' ? session.append('system/message', { turn: 1, step: 1, message }, intent) : session.append('user/message', message, intent)
  }
  return { session, source, before, targets, originals, ref, append, history: { measurementActivityId: activityId(300) } }
}

describe('real application range and last-after Native production', () => {
  it('locates current gap/null/rewrite members independently of immutable originals and visible model order', () => {
    const f = fixture(), target = f.targets[1]!, original = f.originals[1]![1]!
    const changed = f.session.append('user/message', user('rewritten current gap body'), { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
    const range = readApplicationTargetRange(f.source(), target, rawCut(f.session.seq))
    expect(range.rawSourceSeqs).toContain(original.seq); expect(range.rawSourceSeqs).not.toContain(changed.seq)
    expect(range.surfaceSourceSeqs).toContain(changed.seq); expect(range.surfaceSourceSeqs).not.toContain(original.seq)
    expect(range.surfaceSourceSeqs.some((seq, index, all) => index > 0 && seq < all[index - 1]!)).toBe(true)
    expect(range.surfaceSourceSeqs[0]).toBe(f.originals[1]![0]!.seq)
    const input = prefixInput(f.source(), rawCut(f.session.seq))
    const first = input.messages[range.modelMessageIndices[0]!]!
    expect(readBlockTag(first as UserMessage)?.kind).toBe('shutter-block-start')
    const event = f.append(target)
    expect(() => validateApplicationReplacementRange(f.source(), target, event)).not.toThrow()
    expect(f.session.snapshotEvents()[original.seq]).toBe(original)
  })

  it('rejects a legal public replacement that omits real gap members before any SQL recovery acceptance', () => {
    const f = fixture(), target = f.targets[1]!, members = f.originals[1]!.slice(2)
    const message = carrier(target, f.session.id)
    if (message.role !== 'system') throw new Error('Expected hidden carrier')
    const wrong = f.session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: { op: 'replace',
      startSeq: members[0]!.seq, endSeq: members.at(-1)!.seq }, sourceEventSeqs: members.map(event => event.seq) })
    expect(() => validateApplicationReplacementRange(f.source(), target, wrong)).toThrow('exact fixed public target range')
    const bad = { ...target, original: [{ ...target.original[0]!, eventHash: 'a'.repeat(64) }, ...target.original.slice(1)] }
    expect(() => readApplicationTargetRange(f.source(), bad, rawCut(wrong.seq))).toThrow('complete accepted raw reference')
  })

  it('resolves a prior actual carrier through its real receipt instead of original raw seq equality', () => {
    const f = fixture(), initial = { ...f.targets[1]!, choice: { ...f.targets[1]!.choice, targetRepresentation: 'reduced' as const, retentionLevel: 2 as const } }
    const first = f.append(initial), target = { ...f.targets[1]!, receipt: f.ref(first) }
    const range = readApplicationTargetRange(f.source(), target, rawCut(f.session.seq))
    expect(range.surfaceSourceSeqs).toEqual([first.seq]); expect(range.rawSourceSeqs).toEqual(target.original.map(ref => ref.seq))
    expect(range.rawSourceSeqs).not.toContain(first.seq)
    const event = f.append(target)
    expect(() => validateApplicationReplacementRange(f.source(), target, event)).not.toThrow()
    expect(() => readApplicationTargetRange(f.source(), { ...target, receipt: null }, rawCut(event.seq))).toThrow('Raw model range')
  })

  it('keeps the adopted before after partial physical application and ignores later header/tools for after controls', async () => {
    const f = fixture(), first = f.append(f.targets[0]!), before = structuredClone(f.before)
    const later = f.session.append('request/header', { reason: 'series', header: { config: { ...route, temperature: 0.9, reasoningEffort: ReasoningEffortId('max') },
      tools: [{ name: 'future_tool', description: 'later schema', parameters: { type: 'object', properties: { future: { type: 'string' } } } }] } })
    f.session.append('user/message', createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')), { surfaceOp: 'append' })
    f.session.append('developer/message', { turn: 1, step: 1, headerSeq: later.seq,
      message: createMessage({ role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'future_tool' }] }) }, { surfaceOp: 'append' })
    const event = f.append(f.targets[1]!), source = f.source(), count = vi.spyOn(meter, 'countPrefix')
    try {
      const op = measureApplicationAfter({ source, before: f.before, event, history: f.history }, meter)
      const value = await op; await op.actual
      expect(value.beforeMeasurementActivityId).toBe(before.measurement.activityId)
      expect(value.rawEnd).toBe(event.seq + 1); expect(value.history).toEqual(f.history)
      expect(f.before).toEqual(before); expect(first.seq).toBeGreaterThanOrEqual(before.rawEnd)
      expect(count).toHaveBeenCalledTimes(1)
      expect(count.mock.calls[0]![0]).toMatchObject({ reasoningEffort: 'high', system: 'adopted one-shot system', tools: [{ name: 'before_tool' }] })
      expect(count.mock.calls[0]![0]).not.toHaveProperty('toolHistory')
      const messages = prefixInput(source, rawCut(source.rawPrefix.length)).messages
      const controls = restorePrefixRequestControls(source, before.rawEnd, before.controlOverrides)
      const expected = meter.countPrefix({ messages, ...nativeRequestControls(controls) })
      expect(value.inputTokens).toBe(await expected); await expected.actual
      const wrong = meter.countPrefix({ messages, ...nativeRequestControls(prefixInput(source, rawCut(source.rawPrefix.length)).controls) })
      expect(value.inputTokens).not.toBe(await wrong); await wrong.actual
      expect(() => Object.defineProperty(op, 'actual', { value: Promise.resolve() })).toThrow()
    } finally { count.mockRestore() }
  })

  it('measures an all-hidden empty model context with the actual full recipe and reproduces it from cold events', async () => {
    const f = fixture({ head: false, system: false }); f.append(f.targets[0]!)
    const event = f.append(f.targets[1]!), source = f.source()
    expect(prefixInput(source, rawCut(source.rawPrefix.length)).messages).toEqual([])
    const op = measureApplicationAfter({ source, before: f.before, event, history: f.history }, meter), value = await op; await op.actual
    const controls = restorePrefixRequestControls(source, f.before.rawEnd, f.before.controlOverrides)
    const expected = meter.countPrefix({ messages: [], ...nativeRequestControls(controls) })
    expect(value.inputTokens).toBe(await expected); await expected.actual; expect(value.inputTokens).toBeGreaterThan(0)
    const cold: CallInputMaterial = { ...source, rawPrefix: Object.freeze(JSON.parse(JSON.stringify(source.rawPrefix)).map((event: SessionEvent) => freezeJSON(adoptSessionEvent(event)))) }
    const recovered = measureApplicationAfter({ source: cold, before: structuredClone(f.before), event: cold.rawPrefix[event.seq]!, history: f.history }, meter)
    expect(await recovered).toEqual(value); await recovered.actual
  })

  it('fixes source, before controls/identity and history before a native attachment resolver reenters', async () => {
    const f = fixture({ file: true }), event = f.append(f.targets[1]!), source = { ...f.source() }, before = structuredClone(f.before), history = { ...f.history }
    const mutableBefore = { ...f.before, measurement: { ...f.before.measurement } }
    const originalSource = { ...source }, originalHistory = { ...history }
    let called = false
    const local = new ContextMeter(options, () => {
      called = true; source.rawPrefix = []; source.projectionDefinitions = []
      mutableBefore.controlOverrides = null; mutableBefore.measurement.activityId = activityId(999); history.measurementActivityId = activityId(998)
      return 'fixed file body'
    })
    try {
      const op = measureApplicationAfter({ source, before: mutableBefore, event, history }, local), value = await op; await op.actual
      expect(called).toBe(true); expect(value.beforeMeasurementActivityId).toBe(before.measurement.activityId); expect(value.history).toEqual(originalHistory)
      const oracle = measureApplicationAfter({ source: originalSource, before, event, history: originalHistory }, meter)
      expect(await oracle).toEqual(value); await oracle.actual
    } finally { await local.dispose() }
  })

  it('rejects inconsistent physical cuts/events, before identity and history before issuing Native', async () => {
    const f = fixture(), event = f.append(f.targets[1]!), source = f.source(), count = vi.spyOn(meter, 'countPrefix')
    try {
      const cases = [
        { source: { ...source, rawPrefix: source.rawPrefix.slice(0, -1) }, before: f.before, event, history: f.history },
        { source, before: { ...f.before, adoptionActivityId: f.before.measurement.activityId }, event, history: f.history },
        { source, before: f.before, event: { ...event, time: event.time + 1 }, history: f.history },
        { source, before: f.before, event: f.originals[1]![0]!, history: f.history },
      ]
      for (const input of cases) { const op = measureApplicationAfter(input, meter); await expect(op).rejects.toBeInstanceOf(Error); await op.actual }
      expect(count).not.toHaveBeenCalled()
      const abort = new AbortController(), cause = new Error('already cancelled'); abort.abort(cause)
      const op = measureApplicationAfter({ source, before: f.before, event, history: f.history }, meter, abort.signal)
      await expect(op).rejects.toBe(cause); await op.actual; expect(count).not.toHaveBeenCalled()
    } finally { count.mockRestore() }
  })

  it('counts the final reduced carrier before its SQL receipt using the adopted before reading', async () => {
    const f = await applicationsFixture({ count: 1 })
    try {
      const d = f.complete().d, pending = readPendingApplications(f.db, { decisionActivityId: d }), target = pending.applications[0]!.targets[0]!
      const capture = { firstManagedRawBoundary: rawCut(0) }
      const material = (): CallInputMaterial => ({ rawPrefix: f.session.snapshotEvents(), sessionHeader: f.session.header,
        inheritedEventCount: f.session.inheritedEventCount, replayData: testReplayData, projectionDefinitions: [], capture })
      const old = prefixInput(material(), pending.rawEnd), native = meter.countRequest({ messages: old.messages, ...nativeRequestControls(old.controls) })
      const tokens = await native; await native.actual
      const accepted = adoptBefore(f.db, f.reading(d, tokens)), before = readPendingApplications(f.db, { decisionActivityId: d }).applications[0]!.before!
      expect(before.measurement.activityId).toBe(accepted.acceptance.measurementActivityId)
      const range = readApplicationTargetRange(material(), target, pending.rawEnd)
      expect(pending.applications[0]!.targets).toHaveLength(1)
      const { blockNumber, hash, targetRepresentation } = target.choice
      if (targetRepresentation !== 'reduced') throw new Error('Expected raw to reduced on first compression')
      const text = readPayloads(f.db, { payloadIds: [target.summary.reducedPayloadId] })[0]!.value
      if (typeof text !== 'string') throw new Error('Missing accepted reduced text')
      const message = buildReplacementCarrier({ decisionKey: pending.applications[0]!.decisionKey,
        ownerSessionId: f.session.id, choice: { blockNumber, hash, targetRepresentation }, text })
      if (message.role !== 'user') throw new Error('Expected a visible reduced carrier')
      const events = f.session.snapshotEvents(), event = f.session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: events[range.surfaceSourceSeqs[0]!]!.seq, endSeq: events[range.surfaceSourceSeqs.at(-1)!]!.seq },
        sourceEventSeqs: range.surfaceSourceSeqs.map(seq => events[seq]!.seq) })
      expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(event.seq)).toBeUndefined()
      validateApplicationReplacementRange(material(), target, event)
      const op = measureApplicationAfter({ source: material(), before, event, history: { measurementActivityId: before.measurement.foregroundHistoryMeasurementActivityId } }, meter)
      const result = await op; await op.actual
      expect(result.beforeMeasurementActivityId).toBe(before.measurement.activityId); expect(result.rawEnd).toBe(event.seq + 1)
      const after = prefixInput(material(), result.rawEnd)
      expect(after.messages).toContainEqual(message)
      const expected = meter.countPrefix({ messages: after.messages, ...nativeRequestControls(old.controls) })
      expect(result.inputTokens).toBe(await expected); await expected.actual
      expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(event.seq)).toBeUndefined()
      expect(f.db.prepare('SELECT 1 FROM compression_completions WHERE decisionActivityId=?').get(d)).toBeUndefined()
    } finally { await f.close() }
  })
})

const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
const pending = (promise: Promise<unknown>) => { const state = { settled: false }; void promise.then(() => { state.settled = true }, () => { state.settled = true }); return state }
/** Controlled real Node actor, no production flag. Windows gates actual close delivery;
 * POSIX holds termination itself. Functional native encoding is exercised separately above. */
async function controlled(reply = '{"tokens":31}\n') {
  const directory = await mkdtemp(join(fixtureDirectory, 'application-after-io-')), executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', reply, log, permit, pid: join(directory, 'pid'), terminationPermit, terminationObserved }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, inputs: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean), allow: (n: number) => writeFile(permit, String(n)),
    stopping: () => readFile(terminationObserved, 'utf8'), exit: () => writeFile(terminationPermit, 'exit'), async dispose() { await writeFile(terminationPermit, 'exit'); await meter.dispose() } }
}

describe('last-after real native exit responsibility', () => {
  it('cancels queued after without sending and lets the other active session continue', async () => {
    const f = fixture(), event = f.append(f.targets[1]!), actor = await controlled(), abort = new AbortController(), cause = new Error('queued waiter cancelled')
    try {
      const blocker = actor.meter.countPrefix({ messages: [user('11')], tools: [] }); await expect.poll(actor.inputs).toHaveLength(1)
      const op = measureApplicationAfter({ source: f.source(), before: f.before, event, history: f.history }, actor.meter, abort.signal)
      const result = outcome(op); abort.abort(cause); expect(await result).toBe(cause); await op.actual
      expect(await actor.inputs()).toHaveLength(1); await actor.allow(1); expect(await blocker).toBe(31); await blocker.actual
    } finally { await actor.dispose() }
  })
  it('keeps sent after actual until its valid response after the waiter cancelled', async () => {
    const f = fixture(), event = f.append(f.targets[1]!), actor = await controlled(), abort = new AbortController(), cause = new Error('sent waiter cancelled')
    try {
      const op = measureApplicationAfter({ source: f.source(), before: f.before, event, history: f.history }, actor.meter, abort.signal), result = outcome(op), actual = pending(op.actual)
      await expect.poll(actor.inputs).toHaveLength(1); abort.abort(cause); expect(await result).toBe(cause); expect(actual.settled).toBe(false)
      await actor.allow(1); await op.actual; expect(actual.settled).toBe(true)
      const next = actor.meter.countPrefix({ messages: [], tools: [] }); await actor.allow(2); expect(await next).toBe(31); await next.actual
    } finally { await actor.dispose() }
  })
  it('preserves malformed late response failure until real child close without filling unknown or zero', async () => {
    const f = fixture(), event = f.append(f.targets[1]!), actor = await controlled('{"tokens":-1}\n'), abort = new AbortController(), cause = new Error('waiter cancelled')
    try {
      const op = measureApplicationAfter({ source: f.source(), before: f.before, event, history: f.history }, actor.meter, abort.signal), result = outcome(op), actual = pending(op.actual), error = outcome(op.actual)
      await expect.poll(actor.inputs).toHaveLength(1); abort.abort(cause); expect(await result).toBe(cause)
      await actor.allow(1); await expect.poll(actor.stopping).toBe('received'); expect(actual.settled).toBe(false)
      await actor.exit(); expect(await error).toBeInstanceOf(Error); expect(actual.settled).toBe(true)
    } finally { await actor.dispose() }
  })
})
