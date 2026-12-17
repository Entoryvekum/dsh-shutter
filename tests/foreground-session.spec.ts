import { once } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { originalContent } from '../src/source/block-tag.js'
import type { HistoryAnchorReference } from '../src/storage/core/source-types.js'
import { lifecyclePrefix } from './lifecycle-fixture.js'
import { nativeLifecycleFixture as lifecycleFixture } from './native-lifecycle-fixture.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { deferMeterOperation } from './meter-operation-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
let oracle: ContextMeter
beforeAll(() => { oracle = new ContextMeter(defaultArtifactPaths().meter) })
afterAll(async () => { await oracle.dispose() })
async function result<T>(operation: MeterOperation<T>): Promise<T> { const value = await operation; await operation.actual; return value }
/** Explicit immutable raw input only; no Session snapshot/active surface or reconstructed H. */
function originalMessages(events: readonly SessionEvent[], rawEnd: number) {
  return events.slice(0, rawEnd).filter(isAppendSurfaceEvent).flatMap(event => {
    const message = deriveEventMessage(event), raw = message === null ? undefined : originalContent(message)
    return raw === undefined ? [] : [raw]
  })
}
/** The exact plugin-runtime constructor result for this one actual installation. */
function meter(f: Fixture) {
  const meters = f.nativeOwners.filter(event => event.kind === 'meter')
  expect(meters).toHaveLength(1)
  return meters[0]!.owner
}
function status(f: Fixture, agent: Agent) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
  const value: ReturnType<typeof lookup> = Reflect.apply(lookup, f.ctx.shutter, [agent.session])
  return value
}
async function clock(f: Fixture, agent: Agent): Promise<HistoryAnchorReference> {
  const accepted = (await f.ctx.shutter.readOverview(agent.id)).foregroundHistory
  if (accepted === null) throw new Error('Real foreground has no adopted original-history reading')
  expect(accepted.reading.tokens).toBe(await result(oracle.countRange(originalMessages(await lifecyclePrefix(f, agent), accepted.sourceRawEnd))))
  return accepted
}
function response(ids: string[] = [], reasoning = false): StreamChunk[] {
  const chunks: StreamChunk[] = reasoning ? [{ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'actual reasoning belongs to this call' } }] : []
  const offset = chunks.length
  if (ids.length === 0) chunks.push({ type: 'block-end', index: offset, block: { type: 'text', text: 'actual answer' } })
  else for (const [index, id] of ids.entries()) chunks.push({ type: 'block-end', index: offset + index,
    block: { type: 'tool-call', id: ToolCallId(id), name: 'work', arguments: JSON.stringify({ id }) } })
  return [...chunks, { type: 'finish', reason: { kind: ids.length === 0 ? 'stop' : 'tool-calls' } }]
}
function script(f: Fixture, rounds: StreamChunk[][]) {
  vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (options) {
    const chunks = rounds[f.adapter.requests.length]
    if (chunks === undefined) throw new Error('Unexpected real foreground request')
    f.adapter.requests.push(options)
    for (const chunk of chunks) { options.signal?.throwIfAborted(); yield chunk }
  })
}

describe('accepted original history through real foreground requests', () => {
  it('adopts the raw prefix on a legal precheck, keeps status read-only, and preserves the fact on real reopen', async () => {
    const f = await lifecycleFixture('foreground-reopen')
    let reopened: Fixture | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('foreground-reopen'), agentOptions: route })
      agent.followup(input('first immutable user')); await agent.whenIdle()
      agent.followup(input('next user fixes prior answer')); await agent.whenIdle()
      await f.settleForeground(agent)
      const accepted = await clock(f, agent), prefix = await lifecyclePrefix(f, agent)
      expect(accepted.sourceRawEnd).toBeLessThan(agent.session.seq) // Last answer is a later raw fact, not finish-time H.
      const count = vi.spyOn(meter(f), 'countRange'), converted = vi.spyOn(meter(f), 'countConvertedRange')
      const readings = await Promise.all([f.ctx.shutter.readOverview(agent.id), f.ctx.shutter.readOverview(agent.id)])
      expect(readings.map(reading => reading.foregroundHistory)).toEqual([accepted, accepted])
      expect(count).not.toHaveBeenCalled(); expect(converted).not.toHaveBeenCalled()
      count.mockRestore(); converted.mockRestore()
      expect(f.adapter.requests).toHaveLength(2)
      await f.dispose()
      reopened = await lifecycleFixture('foreground-reopened', true, f.options)
      const { agent: resumed } = await reopened.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: route })
      expect((await reopened.ctx.shutter.readOverview(resumed.id)).foregroundHistory).toEqual(accepted)
      expect((await lifecyclePrefix(reopened, resumed)).slice(0, prefix.length)).toEqual(prefix)
      expect(reopened.adapter.requests).toEqual([])
      resumed.followup(input('new real observation')); await resumed.whenIdle()
      const next = await clock(reopened, resumed)
      expect(next.activityId).toBeGreaterThan(accepted.activityId); expect(next.sourceRawEnd).toBeGreaterThan(accepted.sourceRawEnd)
      expect(next.reading.tokens).toBeGreaterThan(accepted.reading.tokens)
    } finally { vi.restoreAllMocks(); await reopened?.dispose(); await f.dispose() }
  })

  it('fixes the counted source before a Native wait and leaves later followup to a later real request', async () => {
    const f = await lifecycleFixture('foreground-fixed-cut'), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('foreground-fixed-cut'), agentOptions: route })
      agent.followup(input('first original')); await agent.whenIdle()
      const actualMeter = meter(f), count = actualMeter.countConvertedRange
      let intercepted = false, items: unknown, cut: number | undefined
      vi.spyOn(actualMeter, 'countConvertedRange').mockImplementation(function (this: ContextMeter, value, signal) {
        if (intercepted) return count.call(this, value, signal)
        intercepted = true; items = structuredClone(value); cut = agent.session.seq; entered.resolve()
        return deferMeterOperation(permit.promise, () => count.call(this, value, signal))
      })
      agent.followup(input('second known input')); await entered.promise
      const fixed = JSON.stringify(items)
      agent.followup(input('future inbox is not old I')); await setImmediate()
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.events.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('future inbox'))).toBe(false)
      expect(JSON.stringify(items)).toBe(fixed)
      permit.resolve(); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(3)
      const prefix = await lifecyclePrefix(f, agent), late = prefix.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes('future inbox'))!
      expect(late.seq).toBeGreaterThanOrEqual(cut!)
      expect(fixed).not.toContain('future inbox')
      await clock(f, agent)
      expect(status(f, agent)?.failure).toBeNull()
    } finally { const closing = f.dispose(); permit.resolve(); await closing; vi.restoreAllMocks() }
  })

  it.each([false, true])('preserves actual assistant/tool order, protection and the next original clock (reasoning: %s)', async reasoning => {
    const f = await lifecycleFixture(`foreground-tools-${reasoning}`), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    const bodies: string[] = []
    try {
      script(f, [response(['b', 'a'], reasoning), response(), response()])
      f.ctx.tools.register(defineContentToolFixture({ name: 'work', description: 'real parallel tool', parameters: { id: { type: 'string', required: true } }, isConcurrencySafe: () => true,
        async execute({ id }) { bodies.push(id); if (bodies.length === 2) entered.resolve(); await permit.promise; return [{ type: 'text', text: `original-result-${id}` }] } }))
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId(`foreground-tools-${reasoning}`), agentOptions: route })
      agent.followup(input('run actual tools')); await entered.promise
      expect(bodies).toEqual(['b', 'a']); expect(f.adapter.requests).toHaveLength(1)
      expect(f.events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
      expect(f.events.filter(event => event.type === 'tool/result')).toEqual([])
      const protectedBlock = await readCommittedView(f.ctx, agent.id,
        async () => (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks[0]!,
        block => block.protection.openToolCallIds.length === 2)
      expect([...protectedBlock.protection.openToolCallIds].sort()).toEqual(['a', 'b'])
      permit.resolve(); await agent.whenIdle()
      const prefix = await lifecyclePrefix(f, agent), assistant = prefix.find(event => event.type === 'assistant/message')!
      const results = prefix.filter(event => event.type === 'tool/result')
      expect(results).toHaveLength(2); expect(results.every(event => event.seq > assistant.seq && !event.data.message.isError)).toBe(true)
      expect((await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks[0]!.protection.openToolCallIds).toEqual([])
      agent.followup(input('observe tools through next legal precheck')); await agent.whenIdle()
      const accepted = await clock(f, agent)
      expect(accepted.sourceRawEnd).toBeGreaterThan(results.at(-1)!.seq)
      expect(status(f, agent)?.failure).toBeNull()
    } finally { permit.resolve(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('keeps real schema-only updates out of the clock and retains later original-message sources', async () => {
    const f = await lifecycleFixture('foreground-schema')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('foreground-schema'), agentOptions: route })
      agent.followup(input('before actual schema change')); await agent.whenIdle()
      f.ctx.tools.register(defineContentToolFixture({ name: 'late_tool', description: 'real later schema', parameters: {}, async execute() { return [] } }))
      agent.followup(input('after actual schema change')); await agent.whenIdle()
      agent.followup(input('observe the accepted metadata and original answer')); await agent.whenIdle()
      const prefix = await lifecyclePrefix(f, agent), metadata = prefix.filter(event => event.type === 'developer/message')
      expect(metadata.length).toBeGreaterThan(0)
      const messages = metadata.map(event => event.data.message)
      expect(await result(oracle.countRange(messages))).toBe(0)
      expect(JSON.stringify(f.adapter.requests[1]!.tools)).toContain('late_tool')
      const accepted = await clock(f, agent)
      expect(accepted.sourceRawEnd).toBeGreaterThan(metadata.at(-1)!.seq)
      expect(prefix.some(event => event.seq > metadata.at(-1)!.seq && event.type === 'assistant/message')).toBe(true)
      expect(status(f, agent)?.failure).toBeNull()
    } finally { await f.dispose() }
  })
})

describe('real Native process exit at foreground boundaries', () => {
  it('retains the accepted history fact but blocks the next real generation after Native close', async () => {
    const f = await lifecycleFixture('foreground-native-exit')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('foreground-native-exit'), agentOptions: route })
      agent.followup(input('accepted before actual death')); await agent.whenIdle()
      const accepted = await clock(f, agent)
      const child: ChildProcessWithoutNullStreams = Reflect.get(meter(f), 'child'), closed = once(child, 'close')
      child.kill('SIGKILL'); await closed
      expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
      expect((await f.ctx.shutter.readOverview(agent.id)).foregroundHistory).toEqual(accepted)
      agent.followup(input('must not send after death')); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect(status(f, agent)?.failure?.cause).toHaveProperty('message', expect.stringContaining('context meter exited'))
      expect(f.adapter.maintenanceRequests).toEqual([])
    } finally { await f.dispose(); vi.restoreAllMocks() }
  })

  it('lets already running tools finish after Native close and blocks the next generation', async () => {
    const f = await lifecycleFixture('foreground-running-tools-exit'), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    const bodies: string[] = []
    try {
      script(f, [response(['a', 'b'])])
      f.ctx.tools.register(defineContentToolFixture({ name: 'work', description: 'actual async body', parameters: { id: { type: 'string', required: true } }, isConcurrencySafe: () => true,
        async execute({ id }) { bodies.push(id); if (bodies.length === 2) entered.resolve(); await permit.promise; return [{ type: 'text', text: `actual-${id}` }] } }))
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('foreground-running-tools-exit'), agentOptions: route })
      agent.followup(input('run tools before fault')); await entered.promise
      const child: ChildProcessWithoutNullStreams = Reflect.get(meter(f), 'child'), closed = once(child, 'close')
      child.kill('SIGKILL'); await closed
      expect(f.adapter.requests).toHaveLength(1); expect(f.events.filter(event => event.type === 'tool/result')).toEqual([])
      permit.resolve(); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      const results = f.events.filter(event => event.type === 'tool/result')
      expect(results).toHaveLength(2)
      expect(results.every(event => !event.data.message.isError && JSON.stringify(event.data.message.content).includes('actual-'))).toBe(true)
      const prefix = await lifecyclePrefix(f, agent)
      expect(prefix.filter(event => event.type === 'tool/result')).toEqual(results)
      expect(status(f, agent)?.failure?.cause).toHaveProperty('message', expect.stringContaining('context meter exited'))
    } finally { const closing = f.dispose(); permit.resolve(); await closing; vi.restoreAllMocks() }
  })
})
