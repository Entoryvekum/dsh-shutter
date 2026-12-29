import { fixtureDirectory } from './fixture-directory.js'
import { setImmediate } from 'node:timers/promises'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Worker } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { canonicalBlockHeader, canonicalRawMessage, originalContent, readBlockTag } from '../src/source/block-tag.js'
import { canSealMessages } from '../src/source/seal-boundary.js'
import { blockNumber, rawCut } from '../src/storage/primitives.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const sqlRoot = join(await mkdtemp(join(fixtureDirectory, 'boundary-sql-')), 'shutter')
const sql = new RuntimeSqlWorkerFixture(sqlRoot, ['boundary-cancel'])
afterAll(async () => { await sql.close() })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
let oracle: ContextMeter
beforeAll(() => { oracle = new ContextMeter(defaultArtifactPaths().meter) })
afterAll(async () => { await oracle.dispose() })
async function result<T>(operation: MeterOperation<T>): Promise<T> { const value = await operation; await operation.actual; return value }
const blocks = async (f: Fixture, agent: Agent) => (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 100 })).blocks
function tags(events: readonly SessionEvent[]) {
  return events.flatMap(event => {
    const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null
    const tag = message === null ? undefined : readBlockTag(message)
    return tag === undefined ? [] : [{ seq: event.seq, ...tag }]
  })
}
/** Current public pinned encoder fixes this real message's token size; never a substituted
 * meter result, raw character estimate or change to the production threshold. */
async function sizedInput(tokens: number) {
  let message = input('x '.repeat(tokens))
  const initial = await result(oracle.countRange([message]))
  if (initial !== tokens) message = input('x '.repeat(2 * tokens - initial))
  expect(await result(oracle.countRange([message]))).toBe(tokens)
  return message
}
function textResponse(): StreamChunk[] {
  return [{ type: 'block-end', index: 0, block: { type: 'text', text: 'actual boundary response' } }, { type: 'finish', reason: { kind: 'stop' } }]
}

describe('deterministic boundaries at real SDK request positions', () => {
  it.each([4_001, 5_999, 6_000, 6_001, 18_000])('seals strictly above 6000 original tokens at the first legal request (%s)', async tokens => {
    const f = await lifecycleFixture(`block-boundary-${tokens}`), original = await sizedInput(tokens)
    const calls: number[] = [], requestCuts: { rawEnd: number; present: boolean }[] = []
    try {
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (options) {
        const attempt = f.adapter.requests.push(options)
        yield { type: 'usage', usage: { inputTokens: 5 + attempt, outputTokens: attempt, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        if (attempt < 3) yield { type: 'finish', reason: { kind: 'error', failure: { code: 'network', message: `real SDK failed attempt ${attempt}` } } }
        else for (const chunk of textResponse()) yield chunk
      })
      f.ctx.on('agent/request-finish', async ({ reason }, next) => reason.kind === 'error' ? { kind: 'retry' as const } : next())
      f.ctx.on('agent/request', ({ agent }, next) => {
        requestCuts.push({ rawEnd: agent.session.seq, present: f.events.some(event => event.type === 'user/message' && event.data.id === original.id) }); return next()
      }, { prepend: true })
      f.ctx.on('shutter/runtime-read-change', change => {
        if (change.kind === 'committed' && change.change.kind === 'foreground-request-start') calls.push(change.change.activityId)
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId(`boundary-${tokens}`), agentOptions: route })
      agent.followup(original); await agent.whenIdle()
      const page = await blocks(f, agent), prefix = await lifecyclePrefix(f, agent), markers = tags(prefix)
      const overview = await f.ctx.shutter.readOverview(agent.id)
      expect(f.adapter.requests).toHaveLength(3); expect(calls).toHaveLength(3)
      expect(prefix.filter(event => event.type === 'step/start')).toHaveLength(1)
      expect(prefix.filter(event => event.type === 'assistant/attempt')).toHaveLength(2)
      expect(prefix.filter(event => event.type === 'user/message' && event.data.id === original.id)).toHaveLength(1)
      expect(overview.statistics.sealedBlocks).toBe(tokens > 6_000 ? 1 : 0)
      expect(page).toHaveLength(tokens > 6_000 ? 2 : 1)
      expect(markers.map(tag => [tag.kind, tag.number])).toEqual(tokens > 6_000
        ? [['shutter-block-start', 1], ['shutter-block-end', 1], ['shutter-block-start', 2]] : [['shutter-block-start', 1]])
      expect(page[0]!.representation).toBe('raw'); expect(page[0]!.rating).toBeNull()
      if (tokens > 6_000) {
        const sealed = page[0]!
        expect(sealed.protection.latestUserInputActivityId).not.toBeNull()
        expect(sealed.sample!.activityId).toBe(sealed.volumeMeasurementActivityId)
        expect(sealed.sample!.rawContextTokens - sealed.sample!.hiddenContextTokens).toBeGreaterThan(0)
        expect(sealed.sample!.minimalContextTokens).toBeNull()
        expect(sealed.unpreparedMeasurementActivityId).toBeNull()
        expect(sealed.candidateMeasurementActivityId).toBeNull()
        const eligible = requestCuts.findIndex(cut => cut.present)
        expect(eligible).toBeGreaterThanOrEqual(0)
        expect(markers[1]!.seq).toBeGreaterThanOrEqual(requestCuts[eligible]!.rawEnd)
        expect(page[0]!.sealActivityId!).toBeLessThan(sealed.sample!.activityId)
        expect(sealed.sample!.activityId).toBeLessThan(calls[eligible]!)
        expect(markers[1]!.hash).toBe(markers[0]!.hash)
        expect(page[1]!.sealActivityId).toBeNull()
        const canonical = prefix.filter(event => event.seq > markers[0]!.seq && event.seq < markers[1]!.seq && isAppendSurfaceEvent(event)).flatMap(event => {
          const message = deriveEventMessage(event)
          return message === null || originalContent(message) === undefined ? [] : [canonicalRawMessage(event, message)]
        })
        expect(markers[2]!.hash).toBe(await result(oracle.hash([canonicalBlockHeader(2, { previousHash: markers[0]!.hash }), ...canonical])))
      }
      expect(f.adapter.maintenanceRequests).toEqual([])
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it.each([false, true])('uses the genuine tool source rule and atomically protects the block (reasoning: %s)', async reasoning => {
    const f = await lifecycleFixture(`block-tools-${reasoning}`), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let bodies = 0
    try {
      f.ctx.tools.register(defineContentToolFixture({ name: 'work', description: 'real seal tool source', parameters: {}, isConcurrencySafe: () => true,
        async execute() { if (++bodies === 2) entered.resolve(); await permit.promise; return [{ type: 'text', text: 'real protected result' }] } }))
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (options) {
        const ordinal = f.adapter.requests.push(options)
        if (ordinal === 1) {
          const content = reasoning ? [{ type: 'reasoning' as const, text: 'actual reasoning source '.repeat(1_000) }] : [{ type: 'text' as const, text: 'actual plain source '.repeat(1_000) }]
          yield { type: 'block-end', index: 0, block: content[0]! }
          for (const [index, id] of ['a', 'b'].entries()) yield { type: 'block-end', index: index + 1,
            block: { type: 'tool-call', id: ToolCallId(id), name: 'work', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else for (const chunk of textResponse()) yield chunk
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId(`boundary-tools-${reasoning}`), agentOptions: route })
      const original = await sizedInput(7_000)
      agent.followup(original); await entered.promise
      const assistant = f.events.find(event => event.type === 'assistant/message')
      if (assistant?.type !== 'assistant/message') throw new Error('Actual SDK tool source is absent')
      // Pure boundary rule receives a REAL emitted assistant, not a fake step/request hook.
      // Standard SDK waits for tool results before its next request; it does not run a
      // request just to exercise the reasoning-only early boundary in this component proof.
      expect(canSealMessages([assistant.data.message])).toBe(reasoning)
      expect(await result(oracle.countRange([original, assistant.data.message]))).toBeGreaterThan(6_000)
      const open = (await blocks(f, agent))[0]!
      expect([...open.protection.openToolCallIds].sort()).toEqual(['a', 'b'])
      expect(open.sealActivityId).toBeNull(); expect(f.events.filter(event => event.type === 'tool/result')).toEqual([])
      permit.resolve(); await agent.whenIdle()
      const prefix = await lifecyclePrefix(f, agent), results = prefix.filter(event => event.type === 'tool/result')
      expect(results).toHaveLength(2); expect(results.every(event => !event.data.message.isError && event.seq > assistant.seq)).toBe(true)
      expect(canSealMessages([assistant.data.message, ...results.map(event => event.data.message)])).toBe(true)
      expect((await blocks(f, agent))[0]!.protection.openToolCallIds).toEqual([])
      expect((await f.ctx.shutter.readOverview(agent.id)).statistics.sealedBlocks).toBeGreaterThanOrEqual(1)
    } finally { permit.resolve(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('keeps real original membership after the next start and hashes the complete original span', async () => {
    const f = await lifecycleFixture('block-real-gap')
    let gap: SessionEvent | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('boundary-gap'), agentOptions: route })
      agent.followup(await sizedInput(7_000)); await agent.whenIdle()
      const gapMessage = await sizedInput(7_000)
      f.ctx.on('session/event', (session, event) => {
        const tag = event.type === 'user/message' ? readBlockTag(event.data) : undefined
        if (session === agent.session && tag?.kind === 'shutter-block-start' && tag.number === 2 && gap === undefined) {
          // A public append in a later microtask is legal; never append reentrantly from
          // Session's notification. The real SQL source owner assigns it after this end.
          queueMicrotask(() => { if (gap === undefined) gap = session.append('user/message', gapMessage, { surfaceOp: 'append' }) })
        }
      })
      agent.followup(input('seal the first original span')); await agent.whenIdle()
      if (gap === undefined) throw new Error('The actual next-block member was not appended')
      const before = await lifecyclePrefix(f, agent), secondStart = tags(before).find(tag => tag.kind === 'shutter-block-start' && tag.number === 2)!
      expect(gap.seq).toBeGreaterThan(secondStart.seq)
      agent.followup(input('seal the gap-owned second block')); await agent.whenIdle()
      const prefix = await lifecyclePrefix(f, agent), page = await blocks(f, agent)
      const selection = await f.ctx.shutter.readArchiveSelection(agent.id, { rawEnd: null, selection: { kind: 'fetch', number: blockNumber(2), detail: 'raw' } })
      if (selection.kind !== 'fetch' || selection.block === null || selection.block.sources.kind !== 'raw') throw new Error('Actual gap block has no complete archive source')
      expect(selection.block.sources.refs[0]!.seq).toBe(secondStart.seq)
      expect(selection.block.sources.refs.map(ref => ref.seq)).toContain(gap.seq)
      expect(selection.block.startRaw.seq).toBe(secondStart.seq)
      expect(page[1]!.sealActivityId).not.toBeNull()
      const canonical = selection.block.sources.refs.flatMap(ref => {
        const event = prefix[ref.seq]!, message = deriveEventMessage(event)
        return message === null || readBlockTag(message) !== undefined ? [] : [canonicalRawMessage(event, message)]
      })
      expect(tags(prefix).find(tag => tag.kind === 'shutter-block-start' && tag.number === 3)!.hash)
        .toBe(await result(oracle.hash([canonicalBlockHeader(3, { previousHash: secondStart.hash }), ...canonical])))
      expect(prefix.slice(0, before.length)).toEqual(before)
    } finally { await f.dispose() }
  })

  it('refuses a real body arriving after end before the actual successor and keeps the original and valid SQL prefix', async () => {
    const f = await lifecycleFixture('block-illegal-tail')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('boundary-illegal-tail'), agentOptions: route })
    let late: SessionEvent | undefined
    let stop: (() => void) | undefined
    try {
      handle.agent.followup(await sizedInput(7_000)); await handle.agent.whenIdle()
      await f.ctx.shutter.readOverview(handle.agent.id)
      stop = f.ctx.on('session/event', (session, event) => {
        if (session !== handle.agent.session || event.type !== 'user/message' || readBlockTag(event.data)?.kind !== 'shutter-block-end') return
        queueMicrotask(() => { late = session.append('user/message', input('illegal actual body before start2'), { surfaceOp: 'append' }) })
      })
      handle.agent.followup(input('seal the actual first block')); await handle.agent.whenIdle()
      expect(late).toBeDefined()
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(handle.agent.id)
      expect(f.adapter.requests).toHaveLength(1)
      await handle.dispose()
      const source = await f.ctx.sessionPersistence.open(handle.agent.id, 'read')
      let events
      try { events = (await source.read(0)).events } finally { await source.close() }
      expect(events[late!.seq]).toEqual(late)
      expect(tags(events).filter(tag => tag.kind === 'shutter-block-start')).toHaveLength(1)
      const root = await readStorageRoot(f.storageRoot)
      if (root === undefined) throw new Error('Failed boundary lost its valid target directory')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM blocks').get()!.n).toBe(1)
        expect(db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(late!.seq)).toBeUndefined()
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
    } finally { stop?.(); await handle.dispose(); await f.dispose() }
  })

  it('keeps the one issued seal SQL ticket owned across real cancellation and queued followup', async test => {
    const f = await lifecycleFixture('block-seal-cancel', true, { storageRoot: sqlRoot })
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let issued = 0, delivered = false
    const workers = new Set<Worker>()
    let stop: (() => void) | undefined, closing: Promise<void> | undefined
    const cleanup = () => closing ??= (async () => {
      const actual = f.dispose()
      permit.resolve()
      await actual
      stop?.()
    })()
    test.onTestFinished(cleanup)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('boundary-cancel'), agentOptions: route })
      agent.followup(await sizedInput(7_000)); await agent.whenIdle()
      stop = sql.watch({ beforeSend(command, worker) {
        workers.add(worker)
        if (command.kind === 'seal-block') {
          issued++
          if (issued === 1) {
            entered.resolve()
            return permit.promise.then(() => { delivered = true })
          }
        }
      } })
      agent.followup(input('cancel while real seal command waits')); await entered.promise
      agent.cancel({ kind: 'user' })
      let idle = false; const settled = agent.whenIdle().then(() => { idle = true })
      agent.followup(input('next actual request stays behind the old ticket')); await setImmediate()
      expect(delivered).toBe(false); expect(idle).toBe(false); expect(issued).toBe(1); expect(f.adapter.requests).toHaveLength(1)
      permit.resolve(); await settled
      expect(delivered).toBe(true); expect(issued).toBe(1)
      expect((await f.ctx.shutter.readOverview(agent.id)).statistics.sealedBlocks).toBe(1)
      expect(tags(await lifecyclePrefix(f, agent)).map(tag => [tag.kind, tag.number])).toEqual([
        ['shutter-block-start', 1], ['shutter-block-end', 1], ['shutter-block-start', 2]])
      expect(f.adapter.requests).toHaveLength(2)
      expect(workers.size).toBe(1)
    } finally { await cleanup() }
  })

  it.each(['end', 'seal', 'start'] as const)('finishes already issued boundary responsibility after cancellation at %s and reopens without duplicate facts', async position => {
    const f = await lifecycleFixture(`block-reopen-${position}`)
    let resumed: Awaited<ReturnType<typeof f.ctx.agents.resume>> | undefined
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId(`boundary-reopen-${position}`), agentOptions: route })
      const { agent } = handle
      agent.followup(await sizedInput(7_000)); await agent.whenIdle()
      let canceled = false
      const cancel = () => { if (!canceled) { canceled = true; agent.cancel({ kind: 'user' }) } }
      const stopEvent = f.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'user/message') return
        const tag = readBlockTag(event.data)
        if (position === 'end' && tag?.kind === 'shutter-block-end' || position === 'start' && tag?.kind === 'shutter-block-start' && tag.number === 2) cancel()
      })
      const stopCommit = f.ctx.on('shutter/runtime-read-change', notice => {
        if (position === 'seal' && notice.kind === 'committed' && notice.sessionId === agent.id && notice.change.kind === 'block-seal') cancel()
      })
      agent.followup(input(`cancel at actual ${position}`)); await agent.whenIdle(); await stopEvent(); await stopCommit()
      expect(canceled).toBe(true)
      const before = await blocks(f, agent), prefix = await lifecyclePrefix(f, agent), history = (await f.ctx.shutter.readOverview(agent.id)).foregroundHistory
      expect(before[0]!.sealActivityId).not.toBeNull(); expect(f.adapter.requests).toHaveLength(1)
      await handle.dispose()
      resumed = await f.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: route })
      expect(await blocks(f, resumed.agent)).toEqual(before)
      expect((await f.ctx.shutter.readOverview(resumed.agent.id)).foregroundHistory).toEqual(history)
      expect((await lifecyclePrefix(f, resumed.agent)).slice(0, prefix.length)).toEqual(prefix)
      expect(tags(await lifecyclePrefix(f, resumed.agent))).toHaveLength(3)
      expect(f.adapter.maintenanceRequests).toEqual([])
    } finally { await resumed?.dispose(); await f.dispose() }
  })

  it('forks at a real pre-end message without future closure and inherits an end-inclusive source through actual initialization', async () => {
    const f = await lifecycleFixture('block-fork-boundaries')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('boundary-parent'), agentOptions: route })
      const original = await sizedInput(7_000)
      agent.followup(original); await agent.whenIdle()
      const source = (await lifecyclePrefix(f, agent)).find(event => event.type === 'user/message' && event.data.id === original.id)!
      agent.followup(input('complete actual parent closure')); await agent.whenIdle()
      const parent = await blocks(f, agent), prefix = await lifecyclePrefix(f, agent)
      const open = await f.ctx.shutter.forkAgent(f.ctx, agent.id, source.seq, { sessionId: SessionId('boundary-open-child'), agentOptions: route })
      expect(tags(await lifecyclePrefix(f, open))).toHaveLength(1)
      expect((await blocks(f, open)).every(block => block.sealActivityId === null)).toBe(true)
      const closed = await f.ctx.shutter.forkAgent(f.ctx, agent.id, parent[0]!.endTagSeq!, { sessionId: SessionId('boundary-ended-child'), agentOptions: route })
      expect((await blocks(f, closed)).filter(block => block.sealActivityId !== null)).toHaveLength(1)
      expect(tags(await lifecyclePrefix(f, closed))).toHaveLength(3)
      expect(f.adapter.requests).toHaveLength(2); expect(f.adapter.maintenanceRequests).toEqual([])
      expect((await lifecyclePrefix(f, agent)).slice(0, prefix.length)).toEqual(prefix)
    } finally { await f.dispose() }
  })
})
