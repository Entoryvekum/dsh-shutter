import { describe, expect, it, vi } from 'vitest'
import { createDeveloperMessage, createSystemMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { defineContentToolFixture } from './tool-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
/** An actual committed archive view; it does not wait for the live SDK tail's independent bills. */
async function source(f: Fixture, agent: Agent, number = 1) {
  const value = await f.ctx.shutter.readArchiveSelection(agent.id, { rawEnd: null, selection: { kind: 'fetch', number: blockNumber(number), detail: 'raw' } })
  if (value.kind !== 'fetch' || value.block === null || value.block.sources.kind !== 'raw') throw new Error('Real original block has no complete raw members')
  return { block: value.block, refs: value.block.sources.refs }
}
function readers(f: Fixture, agent: Agent) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readRuntime'] = Reflect.get(f.ctx.shutter, 'readRuntime')
  const value: ReturnType<typeof lookup> = Reflect.apply(lookup, f.ctx.shutter, [agent.id])
  if (value === undefined) throw new Error('Real managed occurrence has no published readers')
  return value
}
function verify(refs: Awaited<ReturnType<typeof source>>['refs'], prefix: readonly SessionEvent[]) {
  expect(refs.map(ref => ref.seq)).toEqual([...new Set(refs.map(ref => ref.seq))].sort((a, b) => a - b))
  for (const ref of refs) {
    const event = prefix[ref.seq]!
    expect(ref.eventType).toBe(event.type); expect(ref.eventHash).toBe(canonicalJsonHash(event).hash)
    expect(isAppendSurfaceEvent(event)).toBe(true)
  }
}

/** A real SDK retry/tool flow with a legal empty metadata append during its active step.
 * Empty messages are actual persisted NULL-derived members, not invented calls or counters. */
async function roleFixture(name: string) {
  const f = await lifecycleFixture(name), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  f.ctx.tools.register(defineContentToolFixture({ name: 'read', description: 'actual original result', parameters: {},
    async execute() { entered.resolve(); await permit.promise; return [{ type: 'text', text: 'actual original result' }] } }))
  vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (options) {
    const ordinal = f.adapter.requests.push(options)
    if (ordinal === 1) { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'network', message: 'actual first attempt' } } }; return }
    const blocks: StreamChunk[] = ordinal === 2 ? [
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'actual source reasoning' } },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('read-source'), name: 'read', arguments: '{}' } },
    ] : [{ type: 'block-end', index: 0, block: { type: 'text', text: 'actual source answer' } }]
    for (const block of blocks) yield block
    yield { type: 'finish', reason: { kind: ordinal === 2 ? 'tool-calls' : 'stop' } }
  })
  f.ctx.on('agent/request-finish', async ({ reason }, next) => reason.kind === 'error' ? { kind: 'retry' as const } : next())
  const handle = await f.ctx.agents.create({ sessionId: SessionId(name), agentOptions: route })
  return { f, handle, entered: entered.promise, release: () => permit.resolve(), async dispose() { permit.resolve(); vi.restoreAllMocks(); await f.dispose() } }
}

describe('original raw/member identities through real public DSH sources', () => {
  it('preserves actual roles and complete hashes once while keeping non-append call/attempt/header facts separate', async () => {
    const fixture = await roleFixture('message-roles'), { f, handle: { agent } } = fixture
    try {
      agent.followup(input('actual tool input')); await fixture.entered
      fixture.release(); await agent.whenIdle()
      f.ctx.tools.register(defineContentToolFixture({ name: 'late_schema', description: 'genuine schema metadata', parameters: {}, async execute() { return [] } }))
      agent.followup(input('alpha beta gamma delta '.repeat(1_700))); await agent.whenIdle()
      agent.followup(input('seal all prior original roles')); await agent.whenIdle()
      const { refs } = await source(f, agent), prefix = await lifecyclePrefix(f, agent)
      verify(refs, prefix)
      const members = refs.map(ref => prefix[ref.seq]!), messages = members.map(event => deriveEventMessage(event)).filter(value => value !== null)
      expect(messages.map(message => message.role)).toEqual(expect.arrayContaining(['user', 'developer', 'assistant', 'tool']))
      expect(prefix.some(event => event.type === 'system/message')).toBe(true) // Real global head is before this managed block, not a fabricated member.
      expect(prefix.some(event => event.type === 'tool/call')).toBe(true)
      expect(prefix.some(event => event.type === 'assistant/attempt')).toBe(true)
      expect(prefix.some(event => event.type === 'request/header')).toBe(true)
      expect(members.some(event => ['tool/call', 'assistant/attempt', 'request/header'].includes(event.type))).toBe(false)
      const assistant = f.events.find(event => event.type === 'assistant/message')!
      expect(assistant.type === 'assistant/message' && Object.isFrozen(assistant.data.message)).toBe(true)
      expect(messages.filter(message => message.role === 'tool')).toHaveLength(1)
    } finally { await fixture.dispose() }
  })

  it('keeps dormant NULL-derived metadata as raw members even though it produces no model message', async () => {
    const fixture = await roleFixture('message-null-members'), { f, handle: { agent } } = fixture
    try {
      agent.followup(input('real active source for empty metadata')); await fixture.entered
      const assistant = f.events.find(event => event.type === 'assistant/message')
      if (assistant?.type !== 'assistant/message') throw new Error('Real active step has no actual source')
      const { turn, step } = assistant.data
      const emptySystem = agent.session.append('system/message', { turn, step, message: createSystemMessage('') }, { surfaceOp: 'append' })
      const emptyDeveloper = agent.session.append('developer/message', { turn, step,
        message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [] }) }, { surfaceOp: 'append' })
      expect(deriveEventMessage(emptySystem)).toBeNull(); expect(deriveEventMessage(emptyDeveloper)).toBeNull()
      fixture.release(); await agent.whenIdle()
      agent.followup(input('alpha beta gamma delta '.repeat(1_700))); await agent.whenIdle()
      agent.followup(input('seal null members without dropping source')); await agent.whenIdle()
      const { refs } = await source(f, agent), prefix = await lifecyclePrefix(f, agent)
      verify(refs, prefix)
      expect(refs.map(ref => ref.seq)).toEqual(expect.arrayContaining([emptySystem.seq, emptyDeveloper.seq]))
      expect(refs.filter(ref => deriveEventMessage(prefix[ref.seq]!) === null).map(ref => ref.seq)).toEqual(expect.arrayContaining([emptySystem.seq, emptyDeveloper.seq]))
      expect(prefix[emptySystem.seq]).toEqual(emptySystem); expect(prefix[emptyDeveloper.seq]).toEqual(emptyDeveloper)
    } finally { await fixture.dispose() }
  })

  it('keeps original refs unchanged across two genuine receipts while actual model input uses the new representation', async () => {
    const f = await lifecycleFixture('message-real-replacements'), large = 'alpha beta gamma delta '.repeat(1_700)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('message-replacements'), agentOptions: route })
      const firstInput = input(large)
      for (const message of [firstInput, input('release original protection')]) { agent.followup(message); await agent.whenIdle() }
      const original = await source(f, agent), prefix = await lifecyclePrefix(f, agent)
      verify(original.refs, prefix)
      f.ctx.shutter.requestRollover(agent.session); agent.followup(input('prepare original once')); await agent.whenIdle()
      for (const representation of ['reduced', 'minimal'] as const) {
        // Advance past the previous representation's L1, L2 or L3 retention period.
        const aging = representation === 'reduced' ? large : 'alpha beta gamma delta '.repeat(8_300)
        agent.followup(input(aging)); await agent.whenIdle()
        f.ctx.shutter.requestRollover(agent.session); agent.followup(input(`apply ${representation}`)); await agent.whenIdle()
        const current = await source(f, agent)
        expect(current.refs).toEqual(original.refs)
        expect(current.block.representation).toBe(representation)
        expect((await lifecyclePrefix(f, agent)).slice(0, prefix.length)).toEqual(prefix)
        const messages = f.adapter.requests.at(-1)!.messages, actual = JSON.stringify(messages)
        // The independent aging input may have identical body bytes. The replaced source
        // is identified by its actual message identity, never a forbidden text substring.
        expect(messages.some(message => message.id === firstInput.id)).toBe(false)
        expect(actual).toContain(representation === 'reduced' ? 'Prepared detailed test summary.' : 'Prepared test memory.')
      }
      const after = await lifecyclePrefix(f, agent), receipts = after.filter(event => readShutterReplacement(event)?.marker.number === 1)
      expect(receipts).toHaveLength(2)
      expect(receipts.every(event => !original.refs.some(ref => ref.seq === rawSeq(event.seq)))).toBe(true)
      verify(original.refs, after)
    } finally { await f.dispose() }
  })

  it('rejects a real NULL-derived original after end without manufacturing its missing successor start', async () => {
    const f = await lifecycleFixture('message-null-gap')
    let gap: SessionEvent | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('message-null-gap'), agentOptions: route })
      agent.followup(input('alpha beta gamma delta '.repeat(1_700))); await agent.whenIdle()
      f.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || gap !== undefined || event.type !== 'user/message' || readBlockTag(event.data)?.kind !== 'shutter-block-end') return
        const start = f.events.findLast(event => event.type === 'step/start')
        if (start?.type !== 'step/start') throw new Error('Real gap has no active whole step source')
        const { turn, step } = start.data
        queueMicrotask(() => { if (gap === undefined) gap = session.append('system/message', { turn, step, message: createSystemMessage('') }, { surfaceOp: 'append' }) })
      })
      agent.followup(input('alpha beta gamma delta '.repeat(1_700))); await agent.whenIdle()
      if (gap === undefined) throw new Error('The actual null-derived original was not appended')
      expect(deriveEventMessage(gap)).toBeNull()
      await expect(f.ctx.shutter.readOverview(agent.id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      const prefix = await lifecyclePrefix(f, agent)
      expect(prefix[gap.seq]).toEqual(gap)
      expect(prefix.some(event => event.type === 'user/message' && readBlockTag(event.data)?.number === 2)).toBe(false)
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ctx.agents.get(agent.id)).toBe(agent)
    } finally { await f.dispose() }
  })

  it('reopens the same raw identities and extends only the new block without mutating earlier detached reads', async () => {
    const f = await lifecycleFixture('message-reopen')
    let next: Fixture | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('message-reopen'), agentOptions: route })
      for (const text of ['alpha beta gamma delta '.repeat(1_700), 'seal first block']) { agent.followup(input(text)); await agent.whenIdle() }
      const original = await source(f, agent), prefix = await lifecyclePrefix(f, agent)
      await f.dispose()
      next = await lifecycleFixture('message-reopened', true, f.options)
      const { agent: resumed } = await next.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: route })
      expect((await source(next, resumed)).refs).toEqual(original.refs)
      resumed.followup(input('new actual original after reopen')); await resumed.whenIdle()
      expect((await source(next, resumed)).refs).toEqual(original.refs)
      expect((await lifecyclePrefix(next, resumed)).slice(0, prefix.length)).toEqual(prefix)
      expect(next.adapter.requests).toHaveLength(1)
      verify(original.refs, await lifecyclePrefix(next, resumed))
    } finally { await next?.dispose(); await f.dispose() }
  })

  it('gives a reused Session id a new actual reader occurrence while preserving its durable source and retiring the old reader', async () => {
    const f = await lifecycleFixture('message-same-id-occurrences')
    try {
      const first = await f.ctx.agents.create({ sessionId: SessionId('message-occurrence'), agentOptions: route })
      for (const text of ['alpha beta gamma delta '.repeat(1_700), 'seal original occurrence']) { first.agent.followup(input(text)); await first.agent.whenIdle() }
      const old = readers(f, first.agent), original = await source(f, first.agent)
      await first.dispose()
      expect(() => old.readOverview()).toThrow('closing')
      const second = await f.ctx.agents.resume({ resumeSessionId: first.agent.id, agentOptions: route })
      expect(second.agent === first.agent).toBe(false); expect(readers(f, second.agent) === old).toBe(false)
      expect((await source(f, second.agent)).refs).toEqual(original.refs)
      second.agent.followup(input('only this actual occurrence can continue')); await second.agent.whenIdle()
      expect(() => old.readOverview()).toThrow('closing')
      expect((await source(f, second.agent)).refs).toEqual(original.refs)
      expect(tags(await lifecyclePrefix(f, second.agent))).toEqual([1, 1, 2])
    } finally { await f.dispose() }
  })
})
function tags(events: readonly SessionEvent[]) { return events.flatMap(event => {
  const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null, tag = message === null ? undefined : readBlockTag(message)
  return tag === undefined ? [] : [tag.number]
}) }
