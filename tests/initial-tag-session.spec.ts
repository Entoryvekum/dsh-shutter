import { fixtureDirectory } from './fixture-directory.js'
import { mkdtemp, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { canonicalBlockHeader, canonicalRawMessage, readBlockTag } from '../src/source/block-tag.js'
import { probeSessionEventTags } from '../src/runtime/session-admission.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { rawCut, blockNumber } from '../src/storage/primitives.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { loadChatClassifier } from './native-chat-classifier.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const sqlRoot = join(await mkdtemp(join(fixtureDirectory, 'initial-tag-sql-')), 'shutter')
const sql = new RuntimeSqlWorkerFixture(sqlRoot, ['cancel-enrollment'])
afterAll(async () => { await sql.close() })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
type UserEvent = Extract<SessionEvent, { type: 'user/message' }>
let oracle: ContextMeter
beforeAll(() => { oracle = new ContextMeter(defaultArtifactPaths().meter) })
afterAll(async () => { await oracle.dispose() })
async function boot(name: string, withShutter = true) {
  const f = await lifecycleFixture(`initial-${name}`, withShutter)
  return { f, root: f.directory, options: f.options }
}
/** Pure inspection of the explicit public immutable prefix; no local numbering/Session snapshots. */
function userEvents(events: readonly SessionEvent[]): UserEvent[] {
  return events.filter((event): event is UserEvent => event.type === 'user/message' && isAppendSurfaceEvent(event))
}
function starts(events: readonly SessionEvent[]): UserEvent[] {
  return userEvents(events).filter(event => readBlockTag(event.data)?.kind === 'shutter-block-start')
}
function input(text = '什么是数值孔径？') {
  return createUserMessage({ source: { kind: 'user', rpcId: 'initial-input-rpc', clientTimeZone: 'Asia/Shanghai' }, content: [{ type: 'text', text }] })
}
async function digest(parts: readonly string[]) { const operation = oracle.hash(parts), value = await operation; await operation.actual; return value }
const blocks = async (f: Fixture, agent: Agent) => (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 100 })).blocks
/** The actual nine-method reader, not another resource/forwarding port. */
function archive(f: Fixture, agent: Agent) {
  const lookup: import('../src/runtime/startup.js').ShutterStartup['readRuntime'] = Reflect.get(f.ctx.shutter, 'readRuntime')
  const value: ReturnType<typeof lookup> = Reflect.apply(lookup, f.ctx.shutter, [agent.id])
  if (value === undefined) throw new Error('Initial-tag test has no actual published reader')
  return value
}
/** Explicit test observation only. lifecyclePrefix joins a real checkpoint/read/close;
 * product/status itself never cold reads or tokenizes for these logs. */
async function save(f: Fixture, agent: Agent, root: string, label: string, readings: unknown = {}) {
  await writeFile(join(root, `${label}.json`), JSON.stringify({ sessionId: agent.id,
    events: await lifecyclePrefix(f, agent), readings,
    foregroundRequests: f.adapter.requests.map(({ signal: _signal, ...request }) => request),
    maintenanceRequests: f.adapter.maintenanceRequests.map(({ signal: _signal, ...request }) => request),
  }, null, 2))
}

describe('standalone initial tag through the real DSH lifecycle', () => {
  it('retains user identity, source and body and recognizes standalone ownership', async () => {
    const { f, root } = await boot('shutter-input')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('managed-input'), agentOptions: route })
      const first = input(), second = input('second queued input')
      // Pure downstream admission supplies a multi-message accepted batch.
      f.ctx.on('agent/pre-step', async (_event, next) => {
        const decision = await next()
        return decision.kind === 'reject' ? decision : { ...decision, messages: [...decision.messages, second] }
      })
      agent.followup(first); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(readBlockTag(starts(await lifecyclePrefix(f, agent))[0]!.data)!.hash).toBe(await digest(['{"blockNumber":1,"sessionId":"managed-input"}']))
      expect(starts(await lifecyclePrefix(f, agent))[0]!.data.source).not.toHaveProperty('inputSource')
      expect(userEvents(await lifecyclePrefix(f, agent)).filter(event => event.data.source.kind === 'user').map(event => event.data)).toEqual([first, second])
      expect(probeSessionEventTags(await lifecyclePrefix(f, agent))).toMatchObject({ hasShutterEvidence: true, firstTag: { tag: { number: 1, kind: 'shutter-block-start' } } })
      expect((await f.ctx.shutter.readOverview(agent.id)).maintenance.mode).toBe('normal')
      const rows = (await loadChatClassifier())((await lifecyclePrefix(f, agent)))
      expect(rows.map(row => row.kind)).toEqual(['context', 'user', 'user'])
      expect(rows.map(row => row.visibleInChat)).toEqual([true, true, true])
      await save(f, agent, root, 'accepted', { chatRows: rows, admission: f.ctx.shutter.readAdmissionStatus(agent.session) })
    } finally { await f.dispose() }
  })

  it.each(['reject', 'empty'] as const)('%s pre-step admission commits no tag or input, and the next input can enter', async kind => {
    const { f, root } = await boot(kind)
    let remove: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('rejected'), agentOptions: route })
      remove = f.ctx.on('agent/pre-step', async () => kind === 'reject' ? { kind: 'reject' } : { kind: 'enter', messages: [] })
      agent.followup(input('rejected input')); await agent.whenIdle()
      expect(userEvents(await lifecyclePrefix(f, agent))).toEqual([]); expect(f.adapter.requests).toEqual([])
      await save(f, agent, root, 'rejected')
      remove(); remove = undefined
      const accepted = input('accepted input')
      agent.followup(accepted); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(userEvents(await lifecyclePrefix(f, agent)).at(-1)!.data).toEqual(accepted)
      await save(f, agent, root, 'accepted')
    } finally { remove?.(); await f.dispose() }
  })

  it('a cancellation observed at the tag commit cannot split the synchronous tag/input batch', async () => {
    const { f, root } = await boot('cancel-at-tag')
    let remove: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('cancel-at-tag'), agentOptions: route })
      const original = input('cancel exactly at the tag event')
      // Transient cancellation only; the immutable tag event remains authoritative.
      remove = f.ctx.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'user/message' && event.data.source.kind === 'shutter-block-start') {
          agent.cancel({ kind: 'user' })
        }
      })
      agent.followup(original); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(userEvents(await lifecyclePrefix(f, agent))[1]!.data).toEqual(original)
      expect(f.adapter.requests).toEqual([])
      await save(f, agent, root, 'cancelled')
      remove(); remove = undefined
      agent.followup(input('continue')); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(f.adapter.requests).toHaveLength(1)
      await save(f, agent, root, 'continued')
    } finally { remove?.(); await f.dispose() }
  })

  it('cancellation after pre-step preparation leaves no tag, and the next input creates start1 once', async () => {
    const { f, root } = await boot('cancel-prepared')
    const entered = Promise.withResolvers<void>()
    let remove: (() => void) | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('cancel-prepared'), agentOptions: route })
      remove = f.ctx.on('agent/request', async ({ signal }, next) => {
        entered.resolve()
        await new Promise<void>((_resolve, reject) => {
          const abort = () => reject(signal.reason)
          if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
        })
        return next()
      })
      agent.followup(input('cancelled before commit')); await entered.promise
      agent.cancel({ kind: 'user' }); await agent.whenIdle()
      expect(userEvents(await lifecyclePrefix(f, agent))).toEqual([]); expect(f.adapter.requests).toEqual([])
      await save(f, agent, root, 'cancelled')
      remove(); remove = undefined
      agent.followup(input('continue')); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(f.adapter.requests).toHaveLength(1)
      await save(f, agent, root, 'accepted')
    } finally { remove?.(); await f.dispose() }
  })

  it('cancellation of an issued enrollment does not publish the prepared tag or repeat enrollment', async test => {
    const f = await lifecycleFixture('initial-cancel-enrollment', true, { storageRoot: sqlRoot }), root = f.directory
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let stop: (() => void) | undefined, closing: Promise<void> | undefined
    const cleanup = () => closing ??= (async () => {
      const actual = f.dispose()
      release.resolve()
      await actual
      stop?.()
    })()
    test.onTestFinished(cleanup)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('cancel-enrollment'), agentOptions: route })
      let readyCount = 0
      const readyWorkers: Worker[] = []
      stop = sql.watch({ beforeMessage(response, worker) {
        if (response.kind === 'ready') {
          readyCount++; readyWorkers.push(worker)
          if (readyCount === 1) { entered.resolve(); return release.promise }
        }
      } })
      agent.followup(input('waiting enrollment')); await entered.promise
      const firstWorker = readyWorkers[0]!
      expect(userEvents(f.events)).toEqual([]) // This sole live Agent's public synchronous events; it still owns active work.
      agent.cancel({ kind: 'user' }); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent))).toEqual([]); expect(f.adapter.requests).toEqual([])
      agent.followup(input('resume enrollment')); release.resolve(); await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      expect(readyCount).toBe(1) // One real writer open/ready, never a replacement completion flag.
      expect(readyWorkers).toEqual([firstWorker])
      expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(f.adapter.requests).toHaveLength(1)
      await save(f, agent, root, 'accepted', { realEnrollmentActivityId: (await f.ctx.shutter.readOverview(agent.id)).enrollmentActivityId,
        readyCount, writerThreadIds: readyWorkers.map(worker => worker.threadId) })
      expect(readyCount).toBe(1); expect(readyWorkers).toEqual([firstWorker])
    } finally { await cleanup() }
  })

  it('three model attempts share one committed start1 and one original input', async () => {
    const { f, root } = await boot('model-retries')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('model-retries'), agentOptions: route })
      f.ctx.on('agent/request-finish', async ({ reason }, next) => reason.kind === 'error' ? { kind: 'retry' as const } : next())
      let attempts = 0
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        f.adapter.requests.push(request)
        yield ++attempts < 3 ? { type: 'finish', reason: { kind: 'error', failure: { code: 'network', message: 'scripted retry' } } }
          : { type: 'finish', reason: { kind: 'stop' } }
      })
      const original = input()
      agent.followup(original); await agent.whenIdle()
      expect(attempts).toBe(3); expect(starts(await lifecyclePrefix(f, agent))).toHaveLength(1)
      expect(userEvents(await lifecyclePrefix(f, agent)).filter(event => event.data.source.kind === 'user').map(event => event.data)).toEqual([original])
      await save(f, agent, root, 'accepted', { attempts })
    } finally { await f.dispose() }
  })

  it.each(['short', 'sealed'] as const)('real JSONL restart restores %s history and resumes without a second start1', async kind => {
    const { f, root, options } = await boot(`restart-${kind}`)
    let live: Fixture | undefined = f
    const id = SessionId(`restart-${kind}`)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: id, agentOptions: route })
      agent.followup(input(kind === 'short' ? 'short history' : 'alpha beta gamma delta '.repeat(1700))); await agent.whenIdle()
      if (kind === 'sealed') { agent.followup(input('seal previous span')); await agent.whenIdle() }
      const sealed = (await blocks(f, agent)).filter(block => block.sealActivityId !== null)
      expect(sealed).toHaveLength(kind === 'sealed' ? 1 : 0)
      const position = (await f.ctx.shutter.readOverview(agent.id)).foregroundHistory
      const prefix = (await lifecyclePrefix(f, agent))
      await save(f, agent, root, 'before-restart', { blocks: sealed, position })
      await f.dispose(); live = undefined
      live = await lifecycleFixture('initial-restored', true, options)
      const { agent: resumed } = await live.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      // DSH may append its own session/end-seed record when attaching a saved log.
      expect((await lifecyclePrefix(live, resumed)).slice(0, prefix.length)).toEqual(prefix)
      expect((await lifecyclePrefix(live, resumed)).slice(prefix.length).map(event => event.type)).toEqual(['session/end-seed'])
      expect((await blocks(live, resumed)).filter(block => block.sealActivityId !== null)).toEqual(sealed)
      expect((await live.ctx.shutter.readOverview(resumed.id)).foregroundHistory).toEqual(position)
      expect(live.ctx.shutter.readAdmissionStatus(resumed.session)).toEqual({ kind: 'managed' })
      resumed.followup(input('continue after restart')); await resumed.whenIdle()
      expect(starts(await lifecyclePrefix(live, resumed)).filter(event => readBlockTag(event.data)!.number === 1)).toHaveLength(1)
      expect(live.adapter.requests).toHaveLength(1)
      expect((await live.ctx.shutter.readOverview(resumed.id)).maintenance.mode).toBe('normal')
      await save(live, resumed, root, 'after-restart', { position: (await live.ctx.shutter.readOverview(resumed.id)).foregroundHistory })
    } finally { await live?.dispose() }
  })

  it('the next boundary hashes the actual original message and closes an independent start/end range', async () => {
    const { f, root } = await boot('next-boundary')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('next-boundary'), agentOptions: route })
      const original = input('alpha beta gamma delta '.repeat(1700))
      agent.followup(original); await agent.whenIdle()
      const first = starts(await lifecyclePrefix(f, agent))[0]!, before = (await lifecyclePrefix(f, agent))
      const parts = before.flatMap(event => {
        const message = isAppendSurfaceEvent(event) ? deriveEventMessage(event) : null
        return message !== null && event.seq > first.seq && readBlockTag(message) === undefined ? [canonicalRawMessage(event, message)] : []
      })
      const expected = await digest([canonicalBlockHeader(2, { previousHash: readBlockTag(first.data)!.hash }), ...parts])
      const next = input('next')
      agent.followup(next); await agent.whenIdle()
      expect(starts(await lifecyclePrefix(f, agent)).map(event => readBlockTag(event.data)!.number)).toEqual([1, 2])
      expect(readBlockTag(starts(await lifecyclePrefix(f, agent))[1]!.data)!.hash).toBe(expected)
      const block = (await blocks(f, agent))[0]!
      const selection = await f.ctx.shutter.readArchiveSelection(agent.id, { rawEnd: null, selection: { kind: 'fetch', number: blockNumber(1), detail: 'raw' } })
      if (selection.kind !== 'fetch' || selection.block === null || selection.block.sources.kind !== 'raw') throw new Error('Real original block membership disappeared')
      expect(selection.block.startRaw.seq).toBe(first.seq)
      expect(selection.block.sources.refs.map(ref => ref.seq)).toContain(userEvents(await lifecyclePrefix(f, agent)).find(event => event.data.id === original.id)!.seq)
      expect(block.endTagSeq).toBeGreaterThan(first.seq)
      const rows = (await loadChatClassifier())((await lifecyclePrefix(f, agent)))
      const tagRows = rows.filter(row => (row.data.source as { kind: string }).kind.startsWith('shutter-block-'))
      expect(tagRows).toHaveLength(3)
      expect(tagRows.every(row => row.kind === 'context' && row.visibleInChat)).toBe(true)
      expect(rows.filter(row => row.kind === 'user' && row.visibleInChat).map(row => row.data.content)).toEqual([original.content, next.content])
      await save(f, agent, root, 'accepted', { block, expectedSecondHash: expected, chatRows: rows })
    } finally { await f.dispose() }
  })

  it('standalone evidence prevents bypass if the Shutter domain is missing', async () => {
    const { f, root, options } = await boot('missing-domain')
    let live: Fixture | undefined = f
    try {
      const id = SessionId('missing-domain'), { agent } = await f.ctx.agents.create({ sessionId: id, agentOptions: route })
      agent.followup(input()); await agent.whenIdle(); await save(f, agent, root, 'before-loss')
      await f.dispose(); live = undefined
      await rename(f.storageRoot, join(root, 'archived-shutter'))
      live = await lifecycleFixture('initial-restored', true, options)
      await expect(live.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })).rejects.toThrow('Managed Session has no existing management root')
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      await writeFile(join(root, 'result.json'), JSON.stringify({ result: 'rejected managed source without its existing management root' }))
    } finally { await live?.dispose() }
  })

  it('ordinary tag-like text keeps bypass on restart', async () => {
    const { f, root, options } = await boot('ordinary-imitation', false)
    let live: Fixture | undefined = f
    try {
      const id = SessionId('ordinary-imitation'), { agent } = await f.ctx.agents.create({ sessionId: id, agentOptions: route })
      agent.followup(input('<shutter_block_start:1|AAAAAAAA|raw> literal user text')); await agent.whenIdle()
      await save(f, agent, root, 'ordinary'); await f.dispose(); live = undefined
      live = await lifecycleFixture('initial-restored', true, options)
      const { agent: resumed } = await live.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      expect(live.ctx.shutter.readAdmissionStatus(resumed.session)).toEqual({ kind: 'ordinary' })
      resumed.followup(input('ordinary continuation')); await resumed.whenIdle()
      expect(starts(await lifecyclePrefix(live, resumed))).toEqual([])
      const rows = (await loadChatClassifier())((await lifecyclePrefix(live, resumed)))
      expect(rows).toHaveLength(2)
      expect(rows.every(row => row.visibleInChat)).toBe(true)
      await save(live, resumed, root, 'after-restart', { footer: live.ctx.shutterUI.snapshot().footers.filter(value => value.owner === id), chatRows: rows })
    } finally { await live?.dispose() }
  })

  it('forking after the original input inherits standalone start1 and continues as managed', async () => {
    const { f, root } = await boot('fork')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('fork-parent'), agentOptions: route })
      const original = input()
      agent.followup(original); await agent.whenIdle()
      const cut = userEvents(await lifecyclePrefix(f, agent)).find(event => event.data.id === original.id)!.seq
      const child = await f.ctx.shutter.forkAgent(f.ctx, agent.id, cut, { sessionId: SessionId('fork-child'), agentOptions: route })
      expect(f.ctx.shutter.readAdmissionStatus(child.session)).toEqual({ kind: 'managed' })
      child.followup(input('continue child')); await child.whenIdle()
      expect(starts(await lifecyclePrefix(f, child))).toHaveLength(1)
      expect((await f.ctx.shutter.readOverview(child.id)).maintenance.mode).toBe('normal')
      await save(f, agent, root, 'parent'); await save(f, child, root, 'child', { cut })
    } finally { await f.dispose() }
  })

  it('preserves the first input through real preparation, all compression levels, restart and fork', async () => {
    const { f, root, options } = await boot('complete-lifecycle')
    let live: Fixture | undefined = f
    const id = SessionId('complete-lifecycle'), large = 'alpha beta gamma delta '.repeat(1700)
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: id, agentOptions: route })
      const original = input(large)
      agent.followup(original); await agent.whenIdle()
      agent.followup(input('second user input releases first-block protection')); await agent.whenIdle()
      expect((await blocks(f, agent)).filter(block => block.sealActivityId !== null)).toHaveLength(1)
      const raw = await archive(f, agent).fetchBlock({ number: 1, detail: 'raw' })
      if (raw.detail !== 'raw') throw new Error('Raw archive returned another representation')
      expect(raw.messages[0]!.content).toEqual(original.content)
      // Accept the genuine C for block one before adding aging content. Otherwise the
      // later batch's last newly sealed target legitimately gives this L1 a young rateAt.
      f.ctx.shutter.requestRollover(agent.session)
      agent.followup(input('Prepare the already sealed original without changing its age.')); await agent.whenIdle()
      const prepared = (await blocks(f, agent))[0]!
      expect(prepared.summary).not.toBeNull(); expect(prepared.rating!.retentionLevel).toBe(1)
      expect(prepared.representation).toBe('raw'); expect(prepared.expiryActivityId).toBeNull()
      const prefix = await lifecyclePrefix(f, agent)
      for (const [index, representation] of (['reduced', 'minimal', 'hidden'] as const).entries()) {
        // Advance past the previous representation's L1, L2 or L3 retention period.
        const aging = representation === 'reduced' ? large : 'alpha beta gamma delta '.repeat(representation === 'minimal' ? 8_300 : 32_300)
        agent.followup(input(aging)); await agent.whenIdle()
        f.ctx.shutter.requestRollover(agent.session)
        agent.followup(input(`apply ${representation}`)); await agent.whenIdle()
        const first = (await blocks(f, agent))[0]!, overview = await f.ctx.shutter.readOverview(agent.id)
        expect(first.representation).toBe(representation)
        expect(first.summary).toEqual(prepared.summary)
        if (representation === 'hidden') expect(first.rating).toBeNull()
        else expect(first.rating!.retentionLevel).toBe(representation === 'reduced' ? 2 : 3)
        expect(await archive(f, agent).fetchBlock({ number: 1, detail: 'raw' })).toEqual(raw)
        expect((await lifecyclePrefix(f, agent)).slice(0, prefix.length)).toEqual(prefix)
        expect(overview.statistics.completedCompressions).toBe(index + 1)
        expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toContain(id)
        await save(f, agent, root, representation, { first, overview })
      }
      const before = await lifecyclePrefix(f, agent)
      expect(before.filter(event => readShutterReplacement(event)?.marker.number === 1)).toHaveLength(3)
      const rows = (await loadChatClassifier())(before)
      const originalSeq = userEvents(before).find(event => event.data.id === original.id)!.seq
      expect(rows.find(row => row.data.seq === originalSeq)).toMatchObject({ kind: 'user', visibleInChat: true })
      const cut = userEvents(before).at(-1)!.seq
      await save(f, agent, root, 'before-restart', { chatRows: rows })
      await f.dispose(); live = undefined
      live = await lifecycleFixture('initial-complete-restored', true, options)
      const { agent: resumed } = await live.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      expect((await lifecyclePrefix(live, resumed)).slice(0, before.length)).toEqual(before)
      expect((await blocks(live, resumed))[0]!.representation).toBe('hidden')
      expect(await archive(live, resumed).fetchBlock({ number: 1, detail: 'raw' })).toEqual(raw)
      expect(live.adapter.maintenanceRequests).toEqual([])
      const consumer = live.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} }); await consumer.await()
      const scope = createScope(consumer.ctx, {})
      try {
        const child = await live.ctx.shutter.forkAgent(scope.ctx, id, cut, { sessionId: SessionId('complete-lifecycle-child'), agentOptions: route })
        expect((await blocks(live, child))[0]!.representation).toBe('hidden')
        child.followup(input('child continues')); await child.whenIdle()
        resumed.followup(input('parent continues')); await resumed.whenIdle()
        for (const current of [resumed, child]) {
          expect(starts(await lifecyclePrefix(live, current)).filter(event => readBlockTag(event.data)!.number === 1)).toHaveLength(1)
          expect((await live.ctx.shutter.readOverview(current.id)).maintenance.mode).toBe('normal')
        }
        expect(live.adapter.requests).toHaveLength(2)
        await save(live, resumed, root, 'parent-continued'); await save(live, child, root, 'child-continued')
      } finally { await scope.dispose() }
    } finally { await live?.dispose() }
  }, 120_000)
})
