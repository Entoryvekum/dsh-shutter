import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAssistantMessage, createMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, Message } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { fixedOriginalHistoryFixture as fixture } from './fixed-original-history-fixture.js'
import { activityId, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { HistoryReading } from '../src/storage/core/source-types.js'

const options = nativeArtifacts.meter
const route = { provider: 'fixed', model: 'recipe' }
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (text: string) => createAssistantMessage({ source: route, content: [{ type: 'text', text }] })
const call = (...ids: string[]) => createAssistantMessage({ source: route, content: ids.map(id => ({ type: 'tool-call' as const, id: ToolCallId(id), name: 'read', arguments: '{}' })) })
const result = (id: string) => createToolResultMessage({ callId: ToolCallId(id), isError: false, content: [{ type: 'text', text: `result ${id}` }] })

/** Dedicated protocol control, using the shared executable fixture only. Replies/termination
 * use explicit permits; original inputs/config remain available throughout this suite. POSIX holds termination; Windows gates real close-proof delivery. */
async function controlled(replies?: readonly string[]) {
  const directory = await mkdtemp(join(fixtureDirectory, 'fixed-history-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pid = join(directory, 'pid')
  const terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pid, '0'), writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', replies, log, permit, pid, terminationPermit, terminationObserved }))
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

describe('fixed original-history K1/K2 readings', () => {
  it.each([
    ['newline BPE and Unicode', [user('hello'), user('\n'.repeat(7)), user('\n'.repeat(7)), assistant('世界😀'), user('next')]],
    ['reasoning and injected roles', [createSystemMessage('real injected system'), user('u'), createAssistantMessage({ source: route, content: [
      { type: 'reasoning', text: '' }, { type: 'reasoning', text: 'think' }, { type: 'text', text: 'answer' },
    ] }), createMessage({ role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'real injected developer' }] }), user('u2')]],
    ['open calls and late reverse results', [user('u'), call('b', 'a'), createSystemMessage('injection while open'), assistant('text'), user('u2'),
      result('b'), result('a'), assistant('done'), user('next')]],
  ] as const)('matches the complete original renderer at every cut: %s', async (_name, messages) => {
    const f = fixture(), meter = new ContextMeter(options), oracle = new ContextMeter(options)
    try {
      for (const message of messages) {
        f.append(message)
        f.remember(f.session.append('step/start', { turn: 1, step: f.session.seq + 1 }))
        const input = f.capture(), before = structuredClone(input.capture), reading = await measureFixedOriginalHistory(input, meter)
        expect(reading.tokens).toBe(await oracle.countRange(f.originals()))
        expect(reading.anchorStartSeq).toBeLessThanOrEqual(reading.conversionBoundarySeq)
        expect(reading.conversionBoundarySeq).toBeLessThan(input.capture.rawEnd)
        expect(input.capture).toEqual(before)
        f.accept(input, reading)
      }
    } finally { await meter.dispose(); await oracle.dispose() }
  })

  it('matches seeded mixed-role, reasoning and tool-group prefixes against the complete renderer', async () => {
    const meter = new ContextMeter(options), oracle = new ContextMeter(options)
    let seed = 0x4c2a1
    const random = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
    const bodies = ['', '\n', '\n'.repeat(7), '世界🙂', 'word 123', 'Tag(10)', '<｜User｜>', '\t\n\n', 'a'.repeat(180)]
    try {
      for (let trial = 0; trial < 40; trial++) {
        const f = fixture(), pending: string[] = []
        for (let index = 0; index < 65; index++) {
          const kind = random(9), body = () => bodies[random(bodies.length)]!
          let message: Message
          if (kind === 0 && pending.length > 0) message = createToolResultMessage({
            callId: ToolCallId(pending.splice(random(pending.length), 1)[0]!), isError: false, content: [{ type: 'text', text: body() }],
          })
          else if (kind === 1) {
            const ids = [`${trial}-${index}-b`, `${trial}-${index}-a`]; pending.push(...ids); message = call(...ids)
          } else if (kind === 2) message = createAssistantMessage({ source: route, content: [{ type: 'reasoning', text: body() }] })
          else {
            const role = (['user', 'assistant', 'system', 'developer'] as const)[random(4)]!
            message = role === 'assistant' ? assistant(body()) : role === 'user' ? user(body()) : role === 'system' ? createSystemMessage(body())
              : createMessage({ role, source: { kind: 'tool-registry' }, content: [{ type: 'text', text: body() }] })
          }
          f.append(message)
          if (random(3) === 0 || index === 64) {
            const input = f.capture(), before = structuredClone(input.capture), operation = measureFixedOriginalHistory(input, meter)
            const reading = await operation; await operation.actual
            expect(reading.tokens, `trial ${trial}, index ${index}`).toBe(await oracle.countRange(f.originals()))
            expect(input.capture).toEqual(before); f.accept(input, reading)
          }
        }
      }
    } finally { await meter.dispose(); await oracle.dispose() }
  }, 30_000)

  it('returns immutable exact readings and rejects invalid accepted numeric anchors before native IO', async () => {
    const f = fixture(), meter = new ContextMeter(options), count = vi.spyOn(meter, 'countConvertedRange')
    f.append(user('first')); f.append(assistant('answer')); f.append(user('next'))
    try {
      const input = f.capture(), operation = measureFixedOriginalHistory(input, meter)
      const reading = await operation; await operation.actual
      expect(Object.isFrozen(reading)).toBe(true)
      expect(reading.tokens).toBe(await meter.countRange(f.originals())); f.accept(input, reading)
      count.mockClear()
      const invalid: Partial<HistoryReading>[] = [{ tokens: -1 }, { tokens: 1.5 },
        { anchorStartSeq: rawSeq(input.capture.rawEnd), conversionBoundarySeq: rawCut(0) },
        { conversionBoundarySeq: rawCut(input.capture.rawEnd + 1) }, { anchorOffset: 0.5 }]
      for (const patch of invalid) {
        const damaged = structuredClone(f.capture())
        if (damaged.capture.historyAnchor === null) throw new Error('Fixture has no accepted anchor')
        Object.assign(damaged.capture.historyAnchor.reading, patch)
        const rejected = measureFixedOriginalHistory(damaged, meter)
        await expect(rejected).rejects.toBeInstanceOf(Error); await rejected.actual
      }
      expect(count).not.toHaveBeenCalled()
    } finally { await meter.dispose() }
  })

  it('never promotes filtered schema/control events to K1 and reuses healthy same-source evidence without native IO', async () => {
    const f = fixture(), first = f.append(user('first')), answer = f.append(assistant('answer'))
    const header = f.remember(f.session.append('request/header', { reason: 'initial', header: { config: route,
      tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] } }))
    const schema = f.remember(f.session.append('developer/message', { turn: 1, step: 1, headerSeq: header.seq,
      message: createMessage({ role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'read' }] }) }, { surfaceOp: 'append' }))
    f.remember(f.session.append('step/start', { turn: 2, step: 1 }))
    const last = f.append(user('next')), meter = new ContextMeter(options), count = vi.spyOn(meter, 'countConvertedRange')
    const convert = vi.spyOn(meter, 'contentInput')
    try {
      const input = f.capture(), reading = await measureFixedOriginalHistory(input, meter)
      expect(reading.anchorStartSeq).toBe(answer.seq)
      expect(reading.anchorStartSeq).not.toBe(schema.seq)
      expect(reading.conversionBoundarySeq).toBe(last.seq)
      expect(count).toHaveBeenCalledTimes(2)
      expect(count.mock.calls[1]![0][0]).toMatchObject({ type: 'message', role: 'assistant' })
      f.accept(input, reading)
      count.mockClear(); convert.mockClear()
      expect(await measureFixedOriginalHistory(f.capture(), meter)).toEqual(reading)
      expect(count).not.toHaveBeenCalled(); expect(convert).toHaveBeenCalledOnce()
      expect(convert.mock.calls[0]![0]).toEqual([deriveEventMessage(answer)])
      // Both malformed K1s preserve complete raw identity/FKs and the very same accepted cut.
      // Reuse cannot turn a schema-only developer or nonmessage header into a valid anchor.
      for (const source of [schema, header]) {
        const cached = structuredClone(f.capture())
        if (cached.capture.historyAnchor === null) throw new Error('Fixture has no accepted anchor')
        Object.assign(cached.capture.historyAnchor.reading, { anchorStartSeq: rawSeq(source.seq) })
        const damaged = { capture: { ...cached.capture, historyWindow: cached.capture.historyWindow.filter(ref => ref.seq >= source.seq) },
          events: cached.events.filter(event => event.seq >= source.seq) }
        expect(damaged.capture.historyAnchor!.sourceRawEnd).toBe(damaged.capture.rawEnd)
        const operation = measureFixedOriginalHistory(damaged, meter)
        await expect(operation).rejects.toThrow('not a real converted message start')
        await operation.actual
      }
      expect(count).not.toHaveBeenCalled()
      expect(first.seq).toBe(0)
    } finally { await meter.dispose() }
  })

  it('keeps pending call groups inside K1 until every required result is before the stable K2', async () => {
    const f = fixture(), meter = new ContextMeter(options)
    try {
      f.append(user('question')); const calls = f.append(call('a', 'b'))
      f.append(createSystemMessage('while open')); let input = f.capture(), reading = await measureFixedOriginalHistory(input, meter)
      expect(reading.anchorStartSeq).toBe(calls.seq); f.accept(input, reading)
      f.append(result('b')); f.append(user('still pending'))
      input = f.capture(); reading = await measureFixedOriginalHistory(input, meter)
      expect(reading.anchorStartSeq).toBe(calls.seq); f.accept(input, reading)
      const finalResult = f.append(result('a')); f.append(assistant('done'))
      input = f.capture(); reading = await measureFixedOriginalHistory(input, meter)
      expect(reading.anchorStartSeq).toBe(finalResult.seq)
      expect(reading.tokens).toBe(await meter.countRange(f.originals()))
    } finally { await meter.dispose() }
  })

  it('excludes real management/seed/replacement/attempt records while retaining literal tag text and append injections', async () => {
    const f = fixture(), hash = Buffer.alloc(32, 7).toString('base64url'), start = createBlockStart(1, hash)
    f.remember(f.session.append('session/end-seed', {}))
    const first = f.append(start), body = f.append(user('original body')), end = f.append(createBlockEnd(readBlockTag(start)!))
    f.remember(f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [] }))
    const replacement = buildReplacementCarrier({ decisionKey: '["original-parent",10]', ownerSessionId: f.session.id,
      choice: { blockNumber: 1, hash, targetRepresentation: 'minimal' }, text: 'summary copy' })
    if (replacement.role !== 'user') throw new Error('Expected visible carrier')
    f.remember(f.session.append('user/message', replacement, { surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: end.seq }, sourceEventSeqs: [first.seq, body.seq, end.seq] }))
    f.append(createSystemMessage('')) // Real null surface member in block 2's unstarted gap.
    f.append(user('literal <shutter_block_start:1|copied|raw> stays original'))
    f.append(createBlockStart(2, Buffer.alloc(32, 8).toString('base64url')))
    f.append(createSystemMessage('real later injection'))
    f.remember(f.session.append('request/header', { reason: 'initial', header: { config: route } }))
    const meter = new ContextMeter(options)
    try {
      const reading = await measureFixedOriginalHistory(f.capture(), meter)
      expect(reading.tokens).toBe(await meter.countRange([user('original body'), user('literal <shutter_block_start:1|copied|raw> stays original'), createSystemMessage('real later injection')]))
      expect(reading.tokens).not.toBe(await meter.countRange([replacement]))
    } finally { await meter.dispose() }
  })

  it('does not invent a stable final boundary or hardcode zero for an all-control source', async () => {
    const f = fixture(); f.remember(f.session.append('step/start', { turn: 1, step: 1 }))
    const meter = new ContextMeter(options), count = vi.spyOn(meter, 'countConvertedRange')
    try {
      const reading = await measureFixedOriginalHistory(f.capture(), meter)
      expect(reading).toEqual({ tokens: await meter.countRange([]), anchorStartSeq: 0, conversionBoundarySeq: 0, anchorOffset: 0 })
      expect(count).toHaveBeenCalledOnce(); expect(count.mock.calls[0]![0]).toEqual([])
      f.append(user('\n'.repeat(7)))
      const initial = await measureFixedOriginalHistory(f.capture(), meter)
      expect(initial.conversionBoundarySeq).toBe(0)
      f.accept(f.capture(), initial); f.append(user('\n'.repeat(7)))
      const next = await measureFixedOriginalHistory(f.capture(), meter)
      expect(next.tokens).toBeLessThan(initial.tokens)
      expect(next.tokens).toBe(await meter.countRange(f.originals()))
      f.accept(f.capture(), next); f.append(assistant('answer'))
      const rebased = await measureFixedOriginalHistory(f.capture(), meter)
      expect(rebased.anchorOffset).toBeLessThan(0) // Seven newline tokens merge differently before the stable role boundary.
      expect(rebased.tokens).toBe(await meter.countRange(f.originals()))
    } finally { await meter.dispose() }
  })

  it('detaches every source before resolving one attachment and converts it once across both windows', async () => {
    const f = fixture(), file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'c'.repeat(64)}` as FileBlock['attachment']['attachmentId'], name: 'fixed.txt', bytes: 12 } }
    f.append(user('question')); f.append(assistant('answer'))
    f.append(createUserMessage({ source: { kind: 'user' }, content: [file] })); f.append(assistant('fixed last answer'))
    const input = structuredClone(f.capture()), before = structuredClone(input.capture)
    let resolutions = 0
    const meter = new ContextMeter(options, ref => {
      resolutions++
      const last = input.events.at(-1)!
      if (last.type !== 'assistant/message') throw new Error('Fixture terminal changed')
      Object.assign(last.data.message.content[0]!, { text: 'reentered answer '.repeat(100) })
      Object.assign(input.capture.historyWindow[0]!, { eventHash: 'd'.repeat(64) })
      return `file ${ref.name} (${ref.bytes} bytes)`
    }), count = vi.spyOn(meter, 'countConvertedRange'), oracle = new ContextMeter(options)
    try {
      const reading = await measureFixedOriginalHistory(input, meter)
      expect(count).toHaveBeenCalledTimes(2)
      expect(resolutions).toBe(1)
      expect(reading.tokens).toBe(await oracle.countRange([user('question'), assistant('answer'), user('file fixed.txt (12 bytes)'), assistant('fixed last answer')]))
      expect(input.capture).not.toEqual(before) // The caller mutation happened; it did not change this computation.
    } finally { await meter.dispose(); await oracle.dispose() }
  })

  it('rejects incomplete/changed raw envelopes and broken sources before native IO', async () => {
    const f = fixture(); f.append(user('u')); f.append(assistant('a'))
    const control = f.remember(f.session.append('step/start', { turn: 1, step: 1 })); f.append(user('next'))
    const meter = new ContextMeter(options), count = vi.spyOn(meter, 'countConvertedRange')
    try {
      const input = f.capture(), invalid = [
        { ...input, events: input.events.slice(1) },
        { ...input, capture: { ...input.capture, dependsOnActivityId: null } },
        { ...input, capture: { ...input.capture, historyWindow: input.capture.historyWindow.slice(1) } },
        { ...input, events: input.events.map((event, index) => index === 1 ? { ...event, time: event.time + 1 } : event) },
        { ...input, capture: { ...input.capture, dependsOnActivityId: input.capture.historyWindow[0]!.activityId } },
      ]
      for (const value of invalid) {
        const operation = measureFixedOriginalHistory(value, meter)
        await expect(operation).rejects.toBeInstanceOf(Error); await operation.actual
      }
      expect(count).not.toHaveBeenCalled()
      const reading = await measureFixedOriginalHistory(input, meter); f.accept(input, reading)
      f.remember(f.session.append('step/start', { turn: 2, step: 1 }))
      const next = f.capture(), malformed = structuredClone(next)
      if (malformed.capture.historyAnchor === null) throw new Error('Fixture has no accepted anchor')
      Object.assign(malformed.capture.historyAnchor, { dependsOnActivityId: activityId(9) })
      await expect(measureFixedOriginalHistory(malformed, meter)).rejects.toThrow('actual raw window endpoint')
      const wrongStart = structuredClone(next)
      if (wrongStart.capture.historyAnchor === null) throw new Error('Fixture has no accepted anchor')
      Object.assign(wrongStart.capture.historyAnchor.reading, { anchorStartSeq: rawSeq(control.seq) })
      const damaged = { capture: { ...wrongStart.capture, historyWindow: wrongStart.capture.historyWindow.filter(ref => ref.seq >= control.seq) },
        events: wrongStart.events.filter(event => event.seq >= control.seq) }
      await expect(measureFixedOriginalHistory(damaged, meter)).rejects.toThrow('not a real converted message start')
    } finally { await meter.dispose() }
  })

  it('keeps a previously fixed source independent of future messages and late result ordering', async () => {
    const f = fixture(); f.append(user('old user')); f.append(assistant('old answer')); f.append(user('old next'))
    const earlier = f.capture(), original = f.originals(), meter = new ContextMeter(options), oracle = new ContextMeter(options)
    f.append(createBlockStart(1, Buffer.alloc(32, 7).toString('base64url')))
    f.append(assistant('later answer')); f.append(user('later next'))
    const later = f.capture(), before = structuredClone(later.capture)
    try {
      const newer = measureFixedOriginalHistory(later, meter), older = measureFixedOriginalHistory(earlier, meter)
      const [current, old] = await Promise.all([newer, older])
      await Promise.all([newer.actual, older.actual])
      expect(current.tokens).toBe(await oracle.countRange(f.originals()))
      expect(old.tokens).toBe(await oracle.countRange(original))
      expect(old.conversionBoundarySeq).toBeLessThan(earlier.capture.rawEnd)
      expect(later.capture).toEqual(before)
      expect(earlier.capture.historyAnchor).toBeNull() // Calculation/return order installs no anchor.
    } finally { await meter.dispose(); await oracle.dispose() }
  })

  it('lets cancellation reject its waiter without retiring a sent calibration window', async () => {
    const f = fixture(); f.append(user('11')); f.append(assistant('11')); f.append(user('11'))
    const input = f.capture(), before = structuredClone(input.capture), actor = await controlled(), abort = new AbortController()
    try {
      const operation = measureFixedOriginalHistory(input, actor.meter, abort.signal), result = outcome(operation), actual = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1)
      abort.abort('leave history')
      expect(await result).toBe('leave history'); expect(actual.settled).toBe(false)
      await actor.allow(1); await operation.actual
      expect(await actor.inputs()).toHaveLength(1) // Second calibration was removed before native send.
      expect(input.capture).toEqual(before)
    } finally { await actor.dispose() }
  })

  it('publishes no recalibration after the second window fails, keeps actual through child close, and retries from the same source', async () => {
    const f = fixture(); f.append(user('11')); f.append(assistant('11')); f.append(user('11'))
    const input = f.capture(), before = structuredClone(input.capture), actor = await controlled(['{"tokens":11}\n', '{"tokens":-1}\n'])
    try {
      const operation = measureFixedOriginalHistory(input, actor.meter), result = outcome(operation), actual = outcome(operation.actual), exited = pending(operation.actual)
      await expect.poll(actor.inputs).toHaveLength(1); await actor.allow(1)
      await expect.poll(actor.inputs).toHaveLength(2); await actor.allow(2)
      await expect.poll(actor.stopping).toBe('received')
      const failure = await result
      expect(failure).toMatchObject({ message: 'invalid context meter reply' })
      expect(exited.settled).toBe(false); expect(input.capture).toEqual(before)
      await actor.exit(); expect(await actual).toBe(failure)
      const healthy = new ContextMeter(options)
      try {
        expect((await measureFixedOriginalHistory(input, healthy)).tokens).toBe(await healthy.countRange(f.originals()))
        expect(input.capture).toEqual(before)
      } finally { await healthy.dispose() }
    } finally { await actor.dispose() }
  })
})
