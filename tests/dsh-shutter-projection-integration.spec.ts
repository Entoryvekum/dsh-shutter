import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { testSession } from './test-session.js'
import type { ModelSurface } from '../src/source/model-context.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  LlmAdapter, ReasoningEffortId, ToolCallId, createAssistantMessage, createDeveloperMessage, createMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId, SessionLogOffset, SessionSeq, adoptSessionEvent, deriveEventMessage, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { buildReplacementCarrier, readShutterReplacement } from '../src/source/replacement-carrier.js'
import type { MeterContext } from '../src/measurement/context-meter.js'
import { readShutterProjectionSource, ShutterProjectionMetadata, publicShutterMessages, projectShutterContext, readShutterSourceRanges } from '../src/source/shutter-context-projection.js'
import type { ShutterBlockSources, ShutterContextProjection } from '../src/source/shutter-context-projection.js'
import { mergePrefix } from '../src/source/session-source-intake.js'
import { rawCut as sourceCut } from '../src/storage/primitives.js'
import { createStartupTestContext } from './startup-context.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { projectionHistoryGuard } from './projection-history-guard.js'

const effort = 'high' as const
const route = { provider: 'projection-integration', model: 'fixed', reasoningEffort: ReasoningEffortId(effort) }
const hashes = [Buffer.alloc(32, 1).toString('base64url'), Buffer.alloc(32, 2).toString('base64url')]
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const hidden = () => createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [] })
const visibleSeqs = (projection: ShutterContextProjection) => projection.nodes.map(node => node.seq)
type Fixture = Awaited<ReturnType<typeof createStartupTestContext>>

class ProjectionAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  /** Pure exact-route capability; real DSH validates effort before dispatch. */
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 1_000_000 },
      reasoning: { efforts: [{ id: route.reasoningEffort, name: 'High' }] } }
  }
  /** Real DSH streaming boundary; this local adapter performs no network IO. */
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    request.signal?.throwIfAborted()
    this.requests.push(request)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'projected answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** One new fixture fact per append; returned actual seqs fix source membership.
 * The enrollment boundary is captured before the first real managed marker. */
function seed(session: Session, withTools = false, missingStart = false, initialMetadata = false) {
  const events: SessionEvent[] = []
  const record = <T extends SessionEvent>(event: T): T => { events.push(event); return event }
  const append = (message: UserMessage) => record(session.append('user/message', message, { surfaceOp: 'append' }))
  record(session.append('turn/start', { turn: 1 }))
  record(session.append('step/start', { turn: 1, step: 1 }))
  const head = record(session.append('system/message', { turn: 1, step: 1,
    message: createSystemMessage('Keep the real fixed source.') }, { surfaceOp: 'append' }))
  const unmanaged = append(user('initial unmanaged prefix'))
  const firstManagedRawBoundary = session.seq
  const initial = initialMetadata ? [record(session.append('developer/message', { turn: 1, step: 1,
    message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [] }) }, { surfaceOp: 'append' })),
  record(session.append('system/message', { turn: 1, step: 1, message: createMessage({role:'system',content:[{type:'text', text:'visible initial system policy'}],source:{kind:'system-prompt',sections:[{name:'projection:retained-prefix',order:0,state:'active',contentIndex:0}],complete:true,reset:true}}) }, { surfaceOp: 'append' }))] : []
  const start1 = append(createBlockStart(1, hashes[0]!)), body1 = append(user('first block body'))
  const end1 = append(createBlockEnd(readBlockTag(start1.data)!))
  const start2 = missingStart ? undefined : append(createBlockStart(2, hashes[1]!))
  const x = append(user('body X'))
  const nullNode = record(session.append('system/message', { turn: 1, step: 1, message: initialMetadata ? createMessage({ role:'system', source:{kind:'system-prompt',sections:[]},content:[] }) : hidden() }, { surfaceOp: 'append' }))
  const y = append(user('body Y'))
  const second: SessionEvent[] = start2 === undefined ? [x, nullNode, y] : [start2, x, nullNode, y]
  if (start2 !== undefined) {
    second.push(append(user('Z after real start')))
    if (withTools) {
      const call = ToolCallId('historical-projection-call')
      second.push(record(session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        source: { provider: route.provider, model: route.model }, content: [
          { type: 'reasoning', text: 'historical reasoning' }, { type: 'tool-call', id: call, name: 'projection_read', arguments: '{"path":"x"}' },
        ],
      }) }, { surfaceOp: 'append' })))
      record(session.append('tool/call', { turn: 1, step: 1, callId: call, name: 'projection_read', arguments: '{"path":"x"}' }))
      second.push(record(session.append('tool/result', { turn: 1, step: 1,
        message: createToolResultMessage({ callId: call, isError: false, content: [{ type: 'text', text: 'historical result' }] }),
      }, { surfaceOp: 'append' })))
    }
    second.push(append(createBlockEnd(readBlockTag(start2.data)!)))
  }
  const openStart = missingStart ? undefined : append(createBlockStart(3, Buffer.alloc(32, 3).toString('base64url')))
  record(session.append('step/end', { turn: 1, step: 1 }))
  record(session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  const sources: readonly ShutterBlockSources[] = Object.freeze([
    { blockNumber: 1, hash: hashes[0]!, representation: 'raw' as const,
      rawSourceSeqs: [start1.seq, body1.seq, end1.seq], receiptSeq: null },
    ...(start2 === undefined ? [] : [{ blockNumber: 2, hash: hashes[1]!, representation: 'raw' as const,
      rawSourceSeqs: second.map(event => event.seq), receiptSeq: null }]),
  ].map(source => Object.freeze({ ...source, rawSourceSeqs: Object.freeze(source.rawSourceSeqs) })))
  return { firstManagedRawBoundary, head, unmanaged, initial, x, y, nullNode, start2, openStart, second, sources, events: Object.freeze(events) }
}

/** Pure replay of exactly one fixed persisted prefix, with public DSH folding.
 * Messages remain the backend's immutable projections; no Session history read. */
function coldCapture(events: readonly SessionEvent[], rawEnd: number, projections: readonly SessionMessageProjection[]): ModelSurface {
  expect(events.length).toBeGreaterThanOrEqual(rawEnd)
  const prefix = events.slice(0, rawEnd), surface = foldSurface(prefix, projections)
  return Object.freeze({ rawEnd: SessionLogOffset(rawEnd), nodes: Object.freeze(surface.nodes.map(seq => {
    const message = deriveEventMessage(prefix[seq]!, surface.projectedMessages)
    if (message !== null) expect(Object.isFrozen(message)).toBe(true)
    return Object.freeze({ seq, message })
  })) })
}

/** One operation owns one public read handle and one full JSONL read(0).
 * read slice cost is the source log's bytes, never a per-seq reader loop. */
async function persisted(f: Fixture, session: Session) {
  const handle = await f.ctx.sessionPersistence.open(session.id, 'read')
  const read = vi.spyOn(handle, 'read')
  try {
    const result = await handle.read(0)
    expect(read).toHaveBeenCalledTimes(1)
    return { ...result, header: handle.header, inheritedEventCount: handle.inheritedEventCount }
  } finally { read.mockRestore(); await handle.close() }
}

/** Same initialization/read plus synchronous-notification handoff as the real Runtime.
 * Only narrow metadata survives initialization; the listener owns no historical body cache. */
async function sourceMetadata(f: Fixture, agent: Agent) {
  const tail: SessionEvent[] = []
  let metadata: ShutterProjectionMetadata | undefined
  const stop = agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session) return
    if (metadata === undefined) tail.push(event)
    else metadata.observe(event)
  }, { prepend: true })
  try {
    expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
    const initial = await persisted(f, agent.session)
    const fixed = new ShutterProjectionMetadata(mergePrefix(initial, tail, sourceCut(agent.session.seq)))
    metadata = fixed; tail.length = 0
    return { metadata: fixed, async close() { await stop(); fixed.clear() } }
  } catch (cause: unknown) { await stop(); throw cause }
}

/** Request controls are fixed by the real call, not reread from a later Session. */
function context(request: GenerateOptions, messages = request.messages): MeterContext {
  if (request.reasoningEffort !== undefined) expect(request.reasoningEffort).toBe(effort)
  return { messages, tools: request.tools ?? [],
    ...(request.toolHistory === undefined ? {} : { toolHistory: request.toolHistory }),
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: effort }) }
}

function carrier(target: 'reduced' | 'minimal' | 'hidden', ownerSessionId: string) {
  return buildReplacementCarrier({ decisionKey: '["projection-original",20]', ownerSessionId,
    choice: { blockNumber: 2, hash: hashes[1]!, targetRepresentation: target }, text: target === 'hidden' ? null : `${target} retained text` })
}

describe('shared Shutter projection through real DSH and native interfaces', () => {
  let f: Fixture, meter: ContextMeter, adapter: ProjectionAdapter, serial = 0
  beforeAll(async () => {
    f = await createStartupTestContext(false)
    adapter = new ProjectionAdapter(); f.ctx.llm.registerAdapter([route.provider], adapter)
    f.ctx.tools.register(defineContentToolFixture({ name: 'projection_read', description: 'Read for projection testing',
      parameters: { path: { type: 'string', required: true } },
      execute: () => [{ type: 'text', text: 'read' }] }))
    meter = new ContextMeter(nativeArtifacts.meter)
  })
  // Setup failure can precede either allocation; preserve it while closing all
  // resources that were actually constructed.
  afterAll(async () => { try { await meter?.dispose() } finally { await f?.dispose() } })
  async function withAgent(work: (agent: Agent, source: ReturnType<typeof seed>, metadata: ShutterProjectionMetadata) => Promise<void>, withTools = false, missingStart = false, initialMetadata = false) {
    const id = SessionId(`shared-projection-${++serial}`), source = seed(testSession(id), withTools, missingStart, initialMetadata)
    const handle = await f.ctx.agents.createFromData(await f.ctx.sessionData.create(id, {}, { seed: source.events }), { agentOptions: route })
    // A real capable route preserves an unchanged latest system prompt at series start.
    // Otherwise LOOP legitimately clears later system nodes; an adapter identity check would
    // then test that normalization rather than Shutter's source-boundary ordering.
    if (initialMetadata) handle.agent.ctx.systemPrompt.section({ name: 'projection:retained-prefix', order: 0,
      complete: true, interpolate: false, text: 'visible initial system policy' })
    let observed: Awaited<ReturnType<typeof sourceMetadata>> | undefined
    try {
      observed = await sourceMetadata(f, handle.agent)
      await work(handle.agent, source, observed.metadata)
    } finally {
      try { await handle.dispose() } finally { await observed?.close() }
    }
  }

  it('preserves a real ordinary null then visible pre-start prefix through actual LOOP, cold replay and a fixed seeded child', async () => {
    await withAgent(async (agent, source, metadata) => {
      const old = modelSurfaceFixture(agent.session), events = source.events
      const fixed = projectShutterContext(old, source.firstManagedRawBoundary, metadata.capture(old))
      const first = fixed.blocks.find(block => block.blockNumber === 1)!, prefix = source.initial[1]!
      expect(old.nodes.find(node => node.seq === source.initial[0]!.seq)!.message).toBeNull()
      expect(visibleSeqs(fixed).indexOf(prefix.seq)).toBeLessThan(first.messageIndices[0]!)
      expect(first.messageIndices.map(index => fixed.nodes[index]!.seq)).toEqual(source.sources[0]!.rawSourceSeqs)
      agent.followup(user('use the same initial prefix')); await agent.whenIdle()
      const request = adapter.requests.filter(request => request.sessionId === agent.id).at(-1)!
      const prefixMessage = deriveEventMessage(prefix)!
      const startMessage = deriveEventMessage(events[source.sources[0]!.rawSourceSeqs[0]!]!)!
      const prefixIndex = request.messages.findIndex(message => message.id === prefixMessage.id)
      const startIndex = request.messages.findIndex(message => message.id === startMessage.id)
      expect(prefixIndex).toBeGreaterThanOrEqual(0); expect(startIndex).toBeGreaterThanOrEqual(0)
      expect(prefixIndex).toBeLessThan(startIndex)
      expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
      const cold = await persisted(f, agent.session), replay = coldCapture(cold.events, old.rawEnd, f.ctx.sessions.messageProjections)
      const replayed = projectShutterContext(replay, source.firstManagedRawBoundary, seq => readShutterProjectionSource(cold.events[seq]!))
      expect(replayed).toEqual(fixed)
      const child = await f.ctx.agents.createFromData(await f.ctx.sessionData.create(SessionId(`initial-null-child-${++serial}`),
        { isSeeded: true }, { seed: cold.events.slice(0, old.rawEnd), inheritedEventCount: SessionLogOffset(old.rawEnd) }), { agentOptions: route })
      let childSources: Awaited<ReturnType<typeof sourceMetadata>> | undefined
      try {
        childSources = await sourceMetadata(f, child.agent)
        const childCapture = modelSurfaceFixture(child.agent.session)
        const inherited = projectShutterContext(childCapture, source.firstManagedRawBoundary,
          childSources.metadata.capture(childCapture))
        expect((await persisted(f, child.agent.session)).events[old.rawEnd]!.type).toBe('session/end-seed')
        expect(inherited.rawEnd).toBe(old.rawEnd + 1)
        expect(inherited.nodes).toEqual(fixed.nodes); expect(inherited.blocks).toEqual(fixed.blocks)
        const ranges = readShutterSourceRanges(replay, replayed, source.sources, cold.events.slice(0, old.rawEnd))
        expect(ranges[0]!.surfaceSourceSeqs).toEqual(source.sources[0]!.rawSourceSeqs)
        expect(ranges[0]!.modelMessageIndices).not.toContain(visibleSeqs(fixed).indexOf(prefix.seq))
      } finally { try { await child.dispose() } finally { await childSources?.close() } }
    }, false, false, true)
  })

  it('sends the same fixed projection through LOOP, cold replay, maintenance and complete native inspection', async () => {
    await withAgent(async (agent, source, metadata) => {
      const projections = f.ctx.sessions.messageProjections
      const errors: unknown[] = []
      agent.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      let capture: ModelSurface | undefined, projected: ShutterContextProjection | undefined
      const deniedReads: string[] = [], guard = projectionHistoryGuard(agent.session, deniedReads)
      let guardedProjections = 0
      const stopProjection = agent.ctx.on('llm/stream', (request, next) => {
        if (request.purpose === 'compaction') return next()
        capture = modelSurfaceFixture(agent.session)
        const fixed = guard(() => projectShutterContext(capture!, source.firstManagedRawBoundary, metadata.capture(capture!)))
        expect(guard(()=>publicShutterMessages(metadata.capturePublic(agent.session),source.firstManagedRawBoundary))).toEqual(fixed.nodes.map(node=>node.message))
        projected = fixed; guardedProjections++
        expect(deniedReads).toEqual([])
        return next()
      })
      try {
        agent.followup(user('actual foreground input')); await agent.whenIdle()
        if (errors.length !== 0) throw new AggregateError(errors, 'The real LOOP rejected the projection fixture')
        const request = adapter.requests.filter(value => value.sessionId === agent.id).at(-1)!
        expect(guardedProjections).toBeGreaterThan(0)
        expect(deniedReads).toEqual([])
        expect(request.purpose).not.toBe('compaction')
        expect(request.reasoningEffort).toBe('high')
        expect(request.tools!.some(tool => tool.name === 'projection_read')).toBe(true)
        expect(request.messages).toEqual(projected!.nodes.map(node => node.message))
        expect(request.messages[0]).toBe(projected!.nodes[0]!.message)
        expect(Object.isFrozen(request)).toBe(true); expect(Object.isFrozen(request.messages)).toBe(true)
        expect(() => { Object.assign(projected!.nodes[0]!.message.content[0]!, { text: 'forbidden mutation' }) }).toThrow()
        expect(visibleSeqs(projected!).indexOf(source.start2!.seq)).toBeLessThan(visibleSeqs(projected!).indexOf(source.x.seq))
        expect(capture!.nodes.map(node => node.seq).indexOf(source.x.seq)).toBeGreaterThan(capture!.nodes.map(node => node.seq).indexOf(source.start2!.seq))
        for (const node of projected!.nodes) expect(capture!.nodes).toContain(node)
        expect(projected!.nodes).not.toContain(capture!.nodes.find(node => node.seq === source.nullNode.seq))

        expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
        const cold = await persisted(f, agent.session), replay = coldCapture(cold.events, capture!.rawEnd, projections)
        const coldProjection = projectShutterContext(replay, source.firstManagedRawBoundary, seq => readShutterProjectionSource(cold.events[seq]!))
        const sdkRewrites = cold.events.filter(event => isReplacementSurfaceEvent(event) && event.type === 'system/message'
          && readShutterReplacement(event) === undefined)
        expect(sdkRewrites.some(event => isReplacementSurfaceEvent(event) && event.surfaceOp.startSeq === source.head.seq)).toBe(true)
        expect(cold.events[source.head.seq]).toEqual(source.head)
        expect(coldProjection.nodes).toEqual(projected!.nodes)
        expect(coldProjection.blocks).toEqual(projected!.blocks)
        const range = readShutterSourceRanges(replay, coldProjection, source.sources, cold.events.slice(0, replay.rawEnd))[1]!
        expect(replay.nodes[range.surfaceStartIndex!]!.seq).toBe(source.start2!.seq)
        expect(coldProjection.nodes[range.modelMessageIndices[0]!]!.seq).toBe(source.start2!.seq)
        expect(range.surfaceSourceSeqs).toContain(source.nullNode.seq)

        const maintenance = await agent.runMaintenance(async signal => {
          const fixed = projectShutterContext(replay, source.firstManagedRawBoundary, seq => readShutterProjectionSource(cold.events[seq]!))
          const input = { ...request, messages: fixed.nodes.map(node => node.message), signal, purpose: 'compaction' as const }
          for await (const _chunk of f.ctx.llm.stream(input)) { /* Actual local maintenance IO is fully consumed. */ }
          return adapter.requests.at(-1)!
        })
        expect(maintenance.purpose).toBe('compaction')
        expect(maintenance.messages).toEqual(request.messages)
        const blocks = projected!.blocks.map(block => ({ id: String(block.blockNumber), messageIndices: block.messageIndices }))
        const result = await meter.inspect({ inputs: [
          { id: 'foreground', context: context(request), blocks },
          { id: 'cold', context: context(request, coldProjection.nodes.map(node => node.message)), blocks },
          { id: 'maintenance', context: context(maintenance), blocks },
        ], comparisons: [{ id: 'live-cold', left: 'foreground', right: 'cold' }, { id: 'live-maintenance', left: 'foreground', right: 'maintenance' }] })
        expect(result.inputs[1]!.inputHash).toBe(result.inputs[0]!.inputHash)
        expect(result.inputs[2]!.inputHash).toBe(result.inputs[0]!.inputHash)
        expect(result.inputs.map(input => input.blocks)).toEqual([result.inputs[0]!.blocks, result.inputs[0]!.blocks, result.inputs[0]!.blocks])
        expect(result.inputs[0]!.inputTokens).toBe(await meter.countRequest(context(request)))
        for (const comparison of result.comparisons) expect(comparison).toMatchObject({
          firstDifferenceTokens: result.inputs[0]!.inputTokens, leftIsPrefix: true, rightIsPrefix: true,
        })
      } finally { await stopProjection() }
    }, true)
  })

  it.each(['reduced', 'minimal', 'hidden'] as const)('checkpoints an actual %s replacement from original X through end, including null, and matches the complete plan', async target => {
    await withAgent(async (agent, source, metadata) => {
      const tail = agent.session.append('user/message', user('unreplaced following gap'), { surfaceOp: 'append' })
      agent.session.append('turn/start', { turn: 2 })
      agent.session.append('step/start', { turn: 2, step: 1 })
      // Public runtime-context replacement is legal input. The current LOOP itself appends
      // runtime snapshots; only its SystemPromptProjection produces automatic rewrites.
      // The runtime producer's module-local SourceMap augmentation is not a root public type.
      // Feed its actual extensible source JSON through the public event validator instead of
      // importing private SDK types or inventing a different source for this witness.
      const candidate = { seq: agent.session.seq, time: Date.now(), type: 'user/message',
        data: { ...user('current runtime replacement for original gap Y'), source: { kind: 'runtime-context' } },
        surfaceOp: { op: 'replace', startSeq: source.y.seq, endSeq: source.y.seq }, sourceEventSeqs: [source.y.seq] }
      const validated = adoptSessionEvent(candidate as unknown as SessionEvent<'user/message'>)
      const runtime = agent.session.append('user/message', validated.data, {
        surfaceOp: { op: 'replace', startSeq: source.y.seq, endSeq: source.y.seq }, sourceEventSeqs: [source.y.seq] })
      expect(readShutterReplacement(runtime)).toBeUndefined()
      const before = modelSurfaceFixture(agent.session)
      const projected = projectShutterContext(before, source.firstManagedRawBoundary, metadata.capture(before))
      expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
      const beforePrefix = await persisted(f, agent.session)
      const range = readShutterSourceRanges(before, projected, source.sources, beforePrefix.events)[1]!
      const replacement = carrier(target, agent.id)
      const selection = new Set(range.modelMessageIndices), first = range.modelMessageIndices[0]!
      const planned = projected.nodes.flatMap((node, index) => index === first
        ? target === 'hidden' ? [] : [replacement]
        : selection.has(index) ? [] : [node.message])
      expect(before.nodes[range.surfaceStartIndex!]!.seq).toBe(source.start2!.seq)
      expect(projected.nodes[first]!.seq).toBe(source.start2!.seq)
      expect(range.surfaceSourceSeqs).toContain(source.nullNode.seq)
      expect(range.surfaceSourceSeqs).toContain(runtime.seq)
      expect(range.surfaceSourceSeqs).not.toContain(source.y.seq)
      expect(range.rawSourceSeqs).toContain(source.y.seq)
      expect(range.rawSourceSeqs).not.toContain(runtime.seq)
      const surfaceBefore = before.nodes.map(node => node.seq)
      const options = { surfaceOp: { op: 'replace' as const,
        startSeq: before.nodes[range.surfaceStartIndex!]!.seq,
        endSeq: before.nodes[range.surfaceEndIndexExclusive! - 1]!.seq },
      sourceEventSeqs: range.surfaceSourceSeqs.map(SessionSeq) }
      // This is one actual append + real checkpoint, without a fabricated SQL
      // authorization/receipt. The raw event is the DSH replacement fact.
      const event = replacement.role === 'system'
        ? agent.session.append('system/message', { turn: 2, step: 1, message: replacement }, options)
        : agent.session.append('user/message', replacement, options)
      agent.session.append('step/end', { turn: 2, step: 1 })
      agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
      const after = modelSurfaceFixture(agent.session), actual = projectShutterContext(after, source.firstManagedRawBoundary, metadata.capture(after))
      expect(before.nodes.map(node => node.seq)).toEqual(surfaceBefore)
      expect(actual.nodes.map(node => node.message)).toEqual(planned)
      expect(after.nodes.map(node => node.seq)).toEqual([source.head.seq, source.unmanaged.seq, ...source.sources[0]!.rawSourceSeqs, event.seq, source.openStart!.seq, tail.seq])
      expect(event.seq).toBeGreaterThan(tail.seq)
      const changedSource: ShutterBlockSources = { ...source.sources[1]!, representation: target, receiptSeq: event.seq }
      const cold = await persisted(f, agent.session)
      const actualRange = readShutterSourceRanges(after, actual, [source.sources[0]!, changedSource], cold.events)[1]!
      expect(actualRange.rawSourceSeqs).toEqual(source.second.map(value => value.seq))
      expect(actualRange.surfaceSourceSeqs).toEqual([event.seq])
      expect(cold.events[event.seq]).toMatchObject({ surfaceOp: options.surfaceOp, sourceEventSeqs: range.surfaceSourceSeqs })
      for (const original of source.second) expect(cold.events[original.seq]).toEqual(original)
      const replay = coldCapture(cold.events, after.rawEnd, f.ctx.sessions.messageProjections)
      const replayed = projectShutterContext(replay, source.firstManagedRawBoundary, seq => readShutterProjectionSource(cold.events[seq]!))
      expect(replayed).toEqual(actual)
      const controls = { tools: f.ctx.tools.getAll(agent).map(tool => projectToolSchema(tool, false)), reasoningEffort: effort }
      const cover = (projection: ShutterContextProjection) => source.sources.map(block => ({ id: String(block.blockNumber),
        messageIndices: projection.blocks.find(value => value.blockNumber === block.blockNumber)?.messageIndices ?? [] }))
      const result = await meter.inspect({ inputs: [
        { id: 'I', context: { ...controls, messages: projected.nodes.map(node => node.message) }, blocks: cover(projected) },
        { id: 'plan', context: { ...controls, messages: planned }, blocks: [] },
        { id: 'after', context: { ...controls, messages: actual.nodes.map(node => node.message) }, blocks: cover(actual) },
        { id: 'cold', context: { ...controls, messages: replayed.nodes.map(node => node.message) }, blocks: cover(replayed) },
      ], comparisons: [{ id: 'plan-p', left: 'I', right: 'plan' }, { id: 'actual-p', left: 'I', right: 'after' }] })
      expect(result.inputs[1]!.inputHash).toBe(result.inputs[2]!.inputHash)
      expect(result.inputs[3]!.inputHash).toBe(result.inputs[2]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.comparisons[1]!.firstDifferenceTokens)
      expect(result.inputs[2]!.blocks).toEqual(result.inputs[3]!.blocks)
      if (target === 'hidden') expect(result.inputs[2]!.blocks[1]).toEqual({ id: '2', ranges: [], start: null, end: null })
      else expect(result.inputs[2]!.blocks[1]!.ranges.length).toBeGreaterThan(0)
    })
  })

  it('rejects a checkpointed body interval in live, cold and seeded-child sources even after a late parent start', async () => {
    await withAgent(async (agent, source, metadata) => {
      const old = modelSurfaceFixture(agent.session)
      const projections = f.ctx.sessions.messageProjections
      const fixed = metadata.capture(old)
      expect(() => projectShutterContext(old, source.firstManagedRawBoundary, fixed)).toThrow('before its successor start')
      expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
      const cut = await persisted(f, agent.session)
      const rawCut = Object.freeze(cut.events.slice(0, old.rawEnd))
      const cold = coldCapture(rawCut, old.rawEnd, projections)
      expect(() => projectShutterContext(cold, source.firstManagedRawBoundary, seq => readShutterProjectionSource(rawCut[seq]!)))
        .toThrow('before its successor start')
      // Actual create adopts this fixed original prefix. No fork completion or
      // storage authorization is invented; inherited source identity is explicit.
      const child = await f.ctx.agents.createFromData(await f.ctx.sessionData.create(SessionId(`gap-child-${++serial}`),
        { isSeeded: true }, { seed: rawCut, inheritedEventCount: SessionLogOffset(rawCut.length) }), { agentOptions: route })
      let childSources: Awaited<ReturnType<typeof sourceMetadata>> | undefined
      try {
        childSources = await sourceMetadata(f, child.agent)
        const childCapture = modelSurfaceFixture(child.agent.session)
        expect(() => projectShutterContext(childCapture, source.firstManagedRawBoundary, childSources!.metadata.capture(childCapture)))
          .toThrow('before its successor start')
        const start = agent.session.append('user/message', createBlockStart(2, hashes[1]!), { surfaceOp: 'append' })
        agent.session.append('user/message', user('later parent Z'), { surfaceOp: 'append' })
        agent.session.append('user/message', createBlockEnd(readBlockTag(start.data)!), { surfaceOp: 'append' })
        expect(await f.ctx.sessions.flush(agent.session)).toBe(true)
        const laterCapture = modelSurfaceFixture(agent.session)
        expect(() => projectShutterContext(laterCapture, source.firstManagedRawBoundary, metadata.capture(laterCapture)))
          .toThrow('before its successor start')
        expect(() => projectShutterContext(old, source.firstManagedRawBoundary, fixed)).toThrow('before its successor start')
        const reread = await persisted(f, agent.session)
        expect(reread.events.slice(0, old.rawEnd)).toEqual(rawCut)
        const childCurrent = modelSurfaceFixture(child.agent.session)
        expect(() => projectShutterContext(childCurrent, source.firstManagedRawBoundary, childSources!.metadata.capture(childCurrent)))
          .toThrow('before its successor start')
      } finally { try { await child.dispose() } finally { await childSources?.close() } }
    }, false, true)
  })
})
