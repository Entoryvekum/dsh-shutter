import { fixtureDirectory } from './fixture-directory.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { join } from 'node:path'
import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import type { Worker } from 'node:worker_threads'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createSystemMessage, createUserMessage, LlmAdapter, LlmError, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { captureRequestControls, fixRequestControlSource, historicalRequestControls, nativeRequestControls, restoreRequestControls } from '../src/call/request-controls.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import type { RuntimeReadChange } from '../src/runtime/runtime-read-notices.js'
import { createStartupTestContext } from './startup-context.js'
import { activityId } from '../src/storage/primitives.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { applicationDriverFixture } from './application-driver-fixture.js'
import { shutterSystemPrompt } from '../src/authored-prompts.js'
import { summaryRecords } from './preparation-record-fixture.js'
import { readPreparationHints } from './preparation-hints.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'
import { nativeLifecycleFixture } from './native-lifecycle-fixture.js'
import { once } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { piAiUsageResponse } from './pi-ai-usage-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

const route = { provider: 'runtime-m1', model: 'fixed' }

/** A real public LLM adapter, not a call/start or reader stand-in. Its first actual next
 * observes SQLite to prove start/cache durability before producing any provider response. */
class EntryAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
  }
  readonly requests: GenerateOptions[] = []
  constructor(readonly inspectStart: (request: GenerateOptions) => Promise<void>, private readonly beforeResponse?: () => Promise<void>,
    private readonly response?: (request: GenerateOptions) => Promise<readonly StreamChunk[] | undefined>) { super() }
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    await this.inspectStart(request)
    try {
    await this.beforeResponse?.()
    const scripted = await this.response?.(request)
    if (scripted !== undefined) { for (const chunk of scripted) yield chunk; return }
    yield { type: 'reasoning-delta', index: 0, text: 'actual local reasoning' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'actual local reasoning' } }
    yield { type: 'text-delta', index: 1, text: 'actual answer' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: 'actual answer' } }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      if(this.beforeResponse !== undefined) yield {type:'usage',usage:{inputTokens:5,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0}}
    }
  }
}

async function entryFixture(name: string, beforeResponse?: () => Promise<void>, response?: (request: GenerateOptions) => Promise<readonly StreamChunk[] | undefined>, rolloverTolerance?: { upper: number; lower: number }, sqlTarget?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, `${name}-`))
  const config = { storageRoot: join(directory, 'shutter'), persistenceRoot: join(directory, 'sessions'), ui: false,
    ...(rolloverTolerance === undefined ? {} : { rolloverTolerance }),
    rolloverPrices: { models: { fixed: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } } } }
  await writeFile(join(directory, 'configuration.json'), JSON.stringify({ ...config, node: process.version, execPath: process.execPath, route }, null, 2))
  const sql = new RuntimeSqlWorkerFixture(join(await realpath(directory), 'shutter'), sqlTarget === undefined ? [] : [sqlTarget])
  const nativeOwners: NativeOwnerConstruction[] = [], nativeDisposers: (() => Promise<void>)[] = []
  const nativeScope = observeLoaderNativeOwners(event => {
    nativeDisposers.push(event.owner.dispose.bind(event.owner))
    nativeOwners.push(event)
  })
  const restoreNativeObservation = (errors: unknown[]) => {
    // Observation always retires after the original actual joins; restoring a module
    // binding is unrelated to resource release or the production unproven fault anchor.
    try { nativeScope.restore() } catch (cause: unknown) { errors.push(cause) }
    finally { nativeOwners.length = 0; nativeDisposers.length = 0 }
  }
  let host: Awaited<ReturnType<typeof createStartupTestContext>>
  try { host = await createStartupTestContext(true, config) } catch (cause: unknown) {
    const errors: unknown[] = []
    try {
      const results = await Promise.allSettled([sql.close(), ...nativeDisposers.map(dispose => {
        try { return dispose() } catch (cleanup: unknown) { return Promise.reject(cleanup) }
      })])
      errors.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason] : []))
    } finally { restoreNativeObservation(errors) }
    if (errors.length !== 0) throw new AggregateError([cause, ...errors], 'Entry boot and actual acquired resources failed', { cause })
    throw cause
  }
  let closing: Promise<void> | undefined
  const f = { ...host, sql, nativeOwners, dispose: () => closing ??= (async () => {
    const actual = host.dispose()
    sql.release()
    const errors: unknown[] = []
    try {
      const results = [...await Promise.allSettled([actual]), ...await Promise.allSettled([sql.close()]),
        ...await Promise.allSettled(nativeDisposers.map(dispose => {
          try { return dispose() } catch (cause: unknown) { return Promise.reject(cause) }
        }))]
      errors.push(...new Set(results.flatMap(value => value.status === 'rejected' ? [value.reason] : [])))
    } finally { restoreNativeObservation(errors) }
    if (errors.length === 1) throw errors[0]
    if (errors.length !== 0) throw new AggregateError(errors, 'Entry host and SQL observation close failed', { cause: errors[0] })
  })() }
  const notices: RuntimeReadChange[] = []
  f.ctx.on('shutter/runtime-read-change', change => { notices.push(change) })
  const purposes = new Map<number, 'summary' | 'decision'>()
  f.ctx.on('shutter/maintenance-started', operation => {
    if (operation.reference.kind === 'summary' || operation.reference.kind === 'decision') purposes.set(operation.reference.taskStartActivityId, operation.reference.kind)
  })
  let starts = 0
  const adapter = new EntryAdapter(async request => {
    // Capture the real committed start synchronously at THIS lower adapter entry. The
    // published notice originates at the actual worker COMMIT; purpose is its real task
    // observation. Never open a second SQLite reader while the other live call may commit.
    const purpose = request.purpose !== 'compaction' ? 'foreground' : request.messages.some(message => message.role === 'user'
      && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks'))) ? 'summary' : 'decision'
    const begin = notices.findLast(change => change.kind === 'committed' && change.sessionId === request.sessionId
      && (purpose === 'foreground' ? change.change.kind === 'foreground-request-start'
        : change.change.kind === 'maintenance-call-start' && purposes.get(change.change.taskStartActivityId) === purpose))
    if (begin?.kind !== 'committed') throw new Error('Lower adapter has no real committed call start')
    const details = await f.ctx.shutter.readCallDetails(request.sessionId!, { kind: 'call', startActivityId: begin.change.activityId })
    expect(details.calls).toHaveLength(1)
    expect(details.calls[0]!.startActivityId).toBe(begin.change.activityId)
    expect(details.calls[0]!.purpose).toBe(purpose)
    expect(details.calls[0]!.end).toBeNull()
    // The sole cold detail reader requires the real call_cache_inputs FK and decodes the
    // complete original evidence. A missing row fails rather than fabricating this DTO.
    expect(details.calls[0]!.cacheInput.estimationRule).toBe('ideal-prefix-v1')
    expect((await f.ctx.shutter.readOverview(request.sessionId!)).quality.baseline).not.toBeNull()
    if (purpose === 'foreground') starts++
  }, beforeResponse, response)
  f.ctx.llm.registerAdapter([route.provider], adapter)
  return { f, config, directory, notices, adapter, getStarts: () => starts }
}

/** Actual built public plugin/Loader → official JSONL/AgentLoop → Source/worker/Native →
 * actual published product reads. No HTTP/model API or fake publication gate is involved. */
describe('actual Runtime M1 public entry', () => {
  it.for([['entry', false], ['entry', true], ['lifecycle', false], ['lifecycle', true]] as const)(
    'returns Native observation after actual host cleanup rejects (%s, undefined=%s)', async ([kind, undefinedCause]) => {
    const f = kind === 'entry' ? (await entryFixture('native-observation-cleanup')).f
      : await nativeLifecycleFixture('native-observation-cleanup')
    const B = undefinedCause ? undefined : new Error('Owned host reported a diagnostic after actual disposal')
    const fiber = f.ctx.fiber, original = fiber.dispose.bind(fiber)
    let returned: { readonly cause: unknown } | undefined
    let primary: { readonly cause: unknown } | undefined
    const disposal = vi.spyOn(fiber, 'dispose').mockImplementation(async () => { await original(); throw B })
    try {
      const meters = f.nativeOwners.filter(event => event.kind === 'meter')
      expect(meters).toHaveLength(1)
      const child: ChildProcessWithoutNullStreams = Reflect.get(meters[0]!.owner, 'child')
      const closed = once(child, 'close')
      returned = await f.dispose().then(() => {
        throw new Error('The original cleanup diagnostic disappeared')
      }, cause => ({ cause: cause as unknown }))
      expect(Object.hasOwn(returned, 'cause')).toBe(true)
      if (kind === 'entry') expect(returned.cause).toBe(B)
      else {
        if (!(returned.cause instanceof AggregateError)) throw new Error('Native lifecycle lost its cleanup failures')
        expect(returned.cause.errors).toEqual([B])
      }
      expect(await closed).toEqual([child.exitCode, child.signalCode])
      expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true)
      // A new native ESM observation can acquire and restore the cached live bindings.
      // This is independent of the earlier cleanup's diagnostic and grants no release proof.
      const probe = observeLoaderNativeOwners(() => { throw new Error('The restoration probe must not construct a resource') })
      try {
        expect(probe.boundary.ContextMeter).not.toBe(probe.boundary.NativeContextMeter)
      } finally { probe.restore() }
      expect(f.nativeOwners.length).toBe(0)
    } catch (cause: unknown) { primary = { cause }; throw cause } finally {
      const settled = await Promise.allSettled([f.dispose()])
      const errors = settled.flatMap(value => value.status === 'rejected'
        && (returned === undefined || value.reason !== returned.cause) ? [value.reason] : [])
      try { disposal.mockRestore() } catch (cause: unknown) { errors.push(cause) }
      if (errors.length !== 0) throw new AggregateError(
        [...(primary === undefined ? [] : [primary.cause]), ...errors], 'Actual cleanup and observation restoration failed',
        primary === undefined ? undefined : { cause: primary.cause })
    }
  })

  it('admits the first input before tool resolution and durably accepts a real foreground call with independent local/provider reads', async () => {
    const { f, config, directory, notices, adapter, getStarts } = await entryFixture('first')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m1-first'), agentOptions: route })
    try {
      expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual({ kind: 'pending', enabled: true })
      await expect(f.ctx.shutter.readOverview(handle.agent.id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first actual managed input' }] })
      handle.agent.followup(original)
      await handle.agent.whenIdle()
      const overview = await f.settleForeground(handle.agent)
      expect(getStarts()).toBe(1); expect(adapter.requests).toHaveLength(1)
      const sent = adapter.requests[0]!
      expect(sent.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['fetch_block', 'search_block']))
      expect(sent.messages.filter(message => message.role === 'system').flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toContain(shutterSystemPrompt.trim())
      expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual({ kind: 'managed' })
      const tags = f.events.flatMap(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start' ? [event] : [])
      expect(tags).toHaveLength(1)
      const actualUser = f.events.find(event => event.type === 'user/message' && event.data.id === original.id)!
      const globalHead = f.events.find(event => event.type === 'system/message')!
      expect(globalHead.seq).toBeLessThan(tags[0]!.seq); expect(tags[0]!.seq).toBeLessThan(actualUser.seq)
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Managed root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      let start: ReturnType<typeof activityId>
      try {
        start = activityId(Number(db.prepare('SELECT startActivityId FROM foreground_requests').get()!.startActivityId))
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
      const details = await f.ctx.shutter.readCallDetails(handle.agent.id, { kind: 'call', startActivityId: start })
      expect(details.calls).toHaveLength(1)
      expect(details.calls[0]!.end).toMatchObject({ kind: 'committed', pullObserved: true })
      expect(details.calls[0]!.local!.inputTokens).toBeGreaterThan(5)
      expect(details.calls[0]!.local!.cacheRead! + details.calls[0]!.local!.cacheWrite!).toBe(details.calls[0]!.local!.inputTokens)
      expect(details.calls[0]!.provider?.quantities).toEqual({ uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2 })
      const published = notices.find(change => change.kind === 'published')!
      expect(published).toBeDefined(); expect(Reflect.ownKeys(published.readers)).toEqual([])
      expect(notices.filter(change => change.kind === 'committed').every(change => change.readers === published.readers)).toBe(true)
      await writeFile(join(directory, 'accepted.json'), JSON.stringify({ events: f.events, overview, details,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request), notices: notices.map(({ readers: _readers, ...change }) => change) }, null, 2))
    } finally { await handle.dispose(); await f.dispose() }
  })

  it('seals the genuine >6000 original block, checkpoints its successor and reopens the same actual products with one Shutter public read', async () => {
    const { f, config, directory, notices } = await entryFixture('close-reopen')
    const sessionId = SessionId('actual-m1-close-reopen')
    let handle = await f.ctx.agents.create({ sessionId, agentOptions: route })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    try {
      for (const text of ['first actual input', 'long original managed content '.repeat(1_800), 'next actual step seals the previous complete body']) {
        handle.agent.followup(user(text)); await handle.agent.whenIdle()
        await f.settleForeground(handle.agent) // Exact prior end/local/provider facts, independently of SDK idle.
      }
      const before = await f.ctx.shutter.readOverview(sessionId), blocks = await f.ctx.shutter.readBlocks(sessionId, { afterNumber: null, limit: 10 })
      expect(before.statistics.sealedBlocks).toBe(1)
      expect(blocks.blocks).toHaveLength(2)
      expect(blocks.blocks[0]).toMatchObject({ blockNumber: 1, representation: 'raw' })
      expect(blocks.blocks[0]!.sealActivityId).not.toBeNull(); expect(blocks.blocks[0]!.endTagSeq).not.toBeNull()
      expect(blocks.blocks[1]!.startTagSeq).not.toBeNull()
      expect(blocks.blocks[0]!.endTagSeq!).toBeLessThan(blocks.blocks[1]!.startTagSeq!)
      const oldReader = notices.find(change => change.kind === 'published')!.readers
      await handle.dispose()
      expect(() => oldReader.readOverview()).toThrow('closing')
      expect(notices.filter(change => change.kind === 'withdrawn' && change.readers === oldReader)).toHaveLength(1)
      const offline = await f.ctx.shutter.readOverview(sessionId)
      expect(offline.counts).toEqual(before.counts); expect(offline.local).toEqual(before.local); expect(offline.provider).toEqual(before.provider)
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      handle = await f.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
      const reopened = await f.ctx.shutter.readOverview(sessionId)
      expect(reopened.counts).toEqual(before.counts); expect(reopened.local).toEqual(before.local); expect(reopened.provider).toEqual(before.provider)
      expect(open.mock.calls.filter(([, access]) => access === 'read')).toEqual([[sessionId, 'read']])
      const nextReader = notices.filter(change => change.kind === 'published').at(-1)!.readers
      expect(nextReader).not.toBe(oldReader)
      expect((await f.ctx.shutter.readBlocks(sessionId, { afterNumber: null, limit: 10 })).blocks).toEqual(blocks.blocks)
      open.mockRestore()
      handle.agent.followup(user('actual input after close and reopen')); await handle.agent.whenIdle()
      const after = await f.settleForeground(handle.agent)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 4, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      await writeFile(join(directory, 'closed-reopened.json'), JSON.stringify({ events: f.events, before, offline, reopened, after, blocks,
        notices: notices.map(({ readers: _reader, ...notice }) => notice), storageRoot: config.storageRoot }, null, 2))
    } finally { vi.restoreAllMocks(); await handle.dispose(); await f.dispose() }
  })

  it('recovers a checkpointed accepted end after seal COMMIT failure and withholds publication until the successor raw really commits', async () => {
    const { f, config, directory, notices, adapter } = await entryFixture('missing-seal', undefined, undefined, undefined, 'actual-m1-missing-seal')
    const sessionId = SessionId('actual-m1-missing-seal')
    let handle = await f.ctx.agents.create({ sessionId, agentOptions: route })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    let holder: DatabaseSync | undefined
    const permitStart = Promise.withResolvers<void>(), startEntered = Promise.withResolvers<void>()
    let resume: ReturnType<typeof f.ctx.agents.resume> | undefined
    let stopWorker: (() => void) | undefined
    try {
      for (const text of ['first actual input', 'original long block '.repeat(3_000)]) {
        handle.agent.followup(user(text)); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(sessionId)
      }
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Actual managed root disappeared')
      const paths = sessionPaths(root, sessionId)
      const owner = findStorageOwnerForAgent(handle.agent)
      if (owner === undefined) throw new Error('The actual sealed source lost its Owner')
      const exited = Promise.withResolvers<number>()
      let sealWorker: Worker | undefined
      stopWorker = f.sql.watch({ beforeSend(request, worker) {
        if (request.kind === 'seal-block' && sealWorker === undefined) {
          sealWorker = worker; worker.once('exit', exited.resolve)
        }
      } })
      const stop = f.ctx.on('shutter/runtime-read-change', change => {
        if (change.kind !== 'committed' || change.sessionId !== sessionId || change.change.kind !== 'raw-event' || holder !== undefined) return
        const db = new DatabaseSync(paths.databasePath, { readOnly: true })
        const raw = db.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(change.change.activityId)
        const event = raw === undefined ? undefined : f.events.find(event => event.seq === raw.seq)
        if (event?.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-end') {
          holder = db; holder.exec('BEGIN'); holder.prepare('SELECT * FROM session_statistics').get()
        } else db.close()
      })
      handle.agent.followup(user('this pre-step checkpoints its end before the real seal transaction'))
      await handle.agent.whenIdle()
      await stop()
      expect(holder).toBeDefined()
      holder!.exec('ROLLBACK'); holder!.close(); holder = undefined
      expect(adapter.requests).toHaveLength(2)
      const executionStatus: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      const original = Reflect.apply(executionStatus, f.ctx.shutter, [handle.agent.session])?.failure?.cause
      expect(original).toMatchObject({ message: expect.stringContaining('database is locked') })
      await expect(f.ctx.shutter.readOverview(sessionId)).rejects.toBeDefined()
      // SDK idle is not Worker/Binding exit. Join the exact failed resource/Owner before
      // this independent cold reader can acquire its finite SQLite read scope.
      await handle.dispose()
      const closure = await owner.closed
      expect(closure.release).toBe('released'); expect(await exited.promise).toBe(0)
      await writeFile(join(directory, 'missing-seal-old-owner-closed.json'), JSON.stringify({ closure,
        failure: original instanceof Error ? { message: original.message, stack: original.stack } : String(original), events: f.events }, null, 2))
      const failed = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        const block = failed.prepare('SELECT endTagSeq,sealActivityId FROM blocks WHERE number=1').get()!
        expect(block.endTagSeq).not.toBeNull(); expect(block.sealActivityId).toBeNull()
        expect(failed.prepare('SELECT COUNT(*) n FROM raw_events WHERE seq=?').get(block.endTagSeq!)!.n).toBe(1)
      } finally { failed.close() }
      // The failed source remains observable; a real released old Binding may be replaced,
      // while its model request was never issued and no reader claims a complete recovery.
      stopWorker()
      stopWorker = f.sql.watch({ beforeSend(request) {
        const event = request.kind === 'accept-raw' ? request.input.event as SessionEvent : undefined
        if (event?.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start'
          && readBlockTag(event.data)?.number === 2) {
          startEntered.resolve()
          return permitStart.promise // Sole helper sends the original fixed command once.
        }
      } })
      let successorSession: Session | undefined
      f.ctx.on('session/event', (session, event) => {
        if (event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start' && readBlockTag(event.data)?.number === 2) successorSession = session
      })
      const count = notices.filter(change => change.kind === 'published').length
      resume = f.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
      await Promise.race([startEntered.promise, resume.then(() => { throw new Error('Recovery published without issuing its actual successor acceptance') })])
      expect(successorSession).toBeDefined()
      expect(await f.ctx.sessions.flush(successorSession!)).toBe(true) // Actual public durability, while SQL still lacks this row.
      expect(notices.filter(change => change.kind === 'published')).toHaveLength(count)
      await expect(f.ctx.shutter.readOverview(sessionId)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      permitStart.resolve(); handle = await resume
      const recovered = await f.ctx.shutter.readOverview(sessionId)
      expect(recovered.statistics.sealedBlocks).toBe(1)
      const blocks = await f.ctx.shutter.readBlocks(sessionId, { afterNumber: null, limit: 10 })
      expect(blocks.blocks).toHaveLength(2); expect(blocks.blocks[0]!.sealActivityId).not.toBeNull(); expect(blocks.blocks[1]!.startTagSeq).not.toBeNull()
      expect(adapter.requests).toHaveLength(2)
      await writeFile(join(directory, 'missing-seal-recovered.json'), JSON.stringify({ events: f.events, recovered, blocks,
        notices: notices.map(({ readers: _readers, ...notice }) => notice) }, null, 2))
    } finally {
      permitStart.resolve()
      if (holder !== undefined) { holder.exec('ROLLBACK'); holder.close() }
      if (resume !== undefined) await Promise.allSettled([resume])
      vi.restoreAllMocks(); await handle.dispose(); await f.dispose(); stopWorker?.()
    }
  })

  it('replays an actually unmanaged SDK settlement as R02 with independent usage, without borrowing the old foreground start or price', async () => {
    const mapped = await piAiUsageResponse(0, 0)
    let responses = 0
    const { f, config, directory, notices, adapter } = await entryFixture('R02', undefined,
      async () => ++responses === 2 ? mapped : undefined, undefined, 'actual-m1-R02')
    const sessionId = SessionId('actual-m1-R02'), handle = await f.ctx.agents.create({ sessionId, agentOptions: route })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    try {
      handle.agent.followup(user('first managed call')); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(sessionId)
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
      await entry.update({ disabled: true }); await f.ctx.loader.await()
      expect(f.ctx.get('shutter')).toBeUndefined()
      let unmanagedStarts = 0
      // This single deliberately unmanaged SDK request has no Shutter start to inspect.
      // Prove the service is actually absent; every other adapter invocation keeps the exact
      // managed post-COMMIT/cache proof above. No missing-reader fallback is permitted.
      const probe = vi.spyOn(adapter, 'inspectStart').mockImplementationOnce(async request => {
        expect(request.sessionId).toBe(sessionId); expect(f.ctx.get('shutter')).toBeUndefined(); unmanagedStarts++
      })
      handle.agent.followup(user('this real SDK call runs while Shutter has no SourceOwner'))
      await handle.agent.whenIdle(); expect(await f.ctx.sessions.flush(handle.agent.session)).toBe(true)
      probe.mockRestore(); expect(unmanagedStarts).toBe(1)
      const unmanaged = f.events.findLast(event => event.type === 'assistant/message' && event.data.turn === 2)
      expect(unmanaged?.type === 'assistant/message' ? unmanaged.data.usage : undefined)
        .toEqual({ inputTokens: 17, outputTokens: 11, totalTokens: 28 })
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('R02 source lost the actual managed root')
      const paths = sessionPaths(root, sessionId), before = new DatabaseSync(paths.databasePath, { readOnly: true })
      let acceptedCut:number
      try {
        expect(before.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1)
        acceptedCut=Number(before.prepare('SELECT MAX(seq)+1 rawEnd FROM raw_events').get()!.rawEnd)
      } finally { before.close() }
      for(let index=0;index<32;index++)handle.agent.session.append('user/message',user(`actual ordinary suffix ${index}`),{surfaceOp:'append'})
      expect(await f.ctx.sessions.flush(handle.agent.session)).toBe(true)
      const replayed=handle.agent.session.seq-acceptedCut,commands:string[]=[]
      f.sql.watch({ beforeSend(command) { commands.push(command.kind) } })
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      await entry.update({ disabled: false }); await f.ctx.loader.await()
      expect(commands.filter(kind=>kind==='accept-raw')).toHaveLength(replayed)
      expect(commands.filter(kind=>kind==='capture-context').length).toBeLessThanOrEqual(4)
      const overview = await f.ctx.shutter.readOverview(sessionId)
      expect(open.mock.calls.filter(([, access]) => access === 'read')).toEqual([[sessionId, 'read']])
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, unassociatedSettlements: 1, localIncompleteCalls: 1, providerIncompleteCalls: 1 }))
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1)
        const settlement = db.prepare('SELECT eventActivityId,priceActivityId,tierOrdinal FROM foreground_settlements WHERE eventActivityId NOT IN (SELECT endActivityId FROM foreground_requests WHERE endActivityId IS NOT NULL)').get()!
        expect(settlement).toBeDefined(); expect(settlement.priceActivityId).toBeNull(); expect(settlement.tierOrdinal).toBeNull()
        expect(db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output,priceActivityId,tierOrdinal FROM provider_measurements WHERE dependsOnActivityId=?').get(settlement.eventActivityId!))
          .toMatchObject({ uncachedInput: 17, cacheRead: 0, cacheWrite: 0, output: 11, priceActivityId: null, tierOrdinal: null })
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      } finally { db.close() }
      expect(adapter.requests).toHaveLength(2)
      await writeFile(join(directory, 'R02-replayed.json'), JSON.stringify({ events: f.events, overview, replayed, commands, sourceBytes:Buffer.byteLength(JSON.stringify(f.events)), notices: notices.map(({readers:_readers,...notice})=>notice) }, null, 2))
    } finally { vi.restoreAllMocks(); await handle.dispose(); await f.dispose() }
  })

  it('completes both real pending calculators from the accepted end and original input on cold reopen before publishing', async () => {
    const { f, config, directory, notices } = await entryFixture('pending-calculators', undefined, undefined, undefined, 'actual-m1-pending-calculators')
    const sessionId = SessionId('actual-m1-pending-calculators')
    let handle = await f.ctx.agents.create({ sessionId, agentOptions: route })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const failure = new Error('actual provider-calculator send failed after the durable call end')
    let injected = false
    const injectedAt = Promise.withResolvers<void>(), failedAt = Promise.withResolvers<void>()
    f.ctx.on('shutter/maintenance-state-changed', session => { if (session.id === sessionId && injected) failedAt.resolve() })
    try {
      handle.agent.followup(user('first complete actual call')); await handle.agent.whenIdle(); await f.settleForeground(handle.agent)
      const stopSend = f.sql.watch({ beforeSend(request) {
        if (!injected && request.kind === 'accept-provider-call-entry') { injected = true; injectedAt.resolve(); throw failure }
      } })
      handle.agent.followup(user('actual input whose end commits but calculators have not yet committed'))
      await handle.agent.whenIdle()
      await injectedAt.promise; await failedAt.promise
      await expect(Promise.resolve().then(() => f.ctx.shutter.readOverview(sessionId))).rejects.toBeDefined()
      expect(injected).toBe(true)
      await handle.dispose() // Actual failed Binding/worker/SQL release before the cold fact read.
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Pending call source lost its actual root')
      const paths = sessionPaths(root, sessionId), interrupted = new DatabaseSync(paths.databasePath, { readOnly: true })
      let start: ReturnType<typeof activityId>
      try {
        start = activityId(Number(interrupted.prepare('SELECT startActivityId FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1').get()!.startActivityId))
        expect(interrupted.prepare('SELECT endActivityId FROM foreground_requests WHERE startActivityId=?').get(start)!.endActivityId).not.toBeNull()
        expect(interrupted.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(start).map(row=>row.calculator)).toEqual(['local','provider'])
      } finally { interrupted.close() }
      await handle.dispose(); stopSend()
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'), published = notices.filter(change=>change.kind==='published').length
      handle = await f.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
      const details = await f.ctx.shutter.readCallDetails(sessionId, { kind: 'call', startActivityId: start })
      expect(open.mock.calls.filter(([,access])=>access==='read')).toEqual([[sessionId,'read']])
      expect(notices.filter(change=>change.kind==='published')).toHaveLength(published+1)
      expect(details.calls[0]!.pendingCalculations).toEqual([])
      expect(details.calls[0]!.local!.inputTokens).toBeGreaterThan(5)
      expect(details.calls[0]!.provider?.quantities).toEqual({uncachedInput:5,cacheRead:0,cacheWrite:0,output:2})
      const overview = await f.ctx.shutter.readOverview(sessionId)
      expect(overview.counts).toContainEqual(expect.objectContaining({purpose:'foreground',calls:2,openCalls:0,localIncompleteCalls:0,providerIncompleteCalls:0}))
      await writeFile(join(directory,'pending-calculators-recovered.json'),JSON.stringify({events:f.events,overview,details},null,2))
    } finally { vi.restoreAllMocks(); await handle.dispose(); await f.dispose() }
  })

  it.each([false, true])('finishes the actual authorized multi-target pending application at the first real request after cold resume (existing before=%s)', async partial => {
    // Only the model summary/decision observations are scripted domain counterparts. Public
    // DSH/raw/Native/authorization facts, close/resume, Driver/checkpoint/receipt and publication
    // are actual. This does not claim M2 generation/choice collection is already wired.
    const f = await applicationDriverFixture(['reduced', 'reduced'], `actual-m1-pending-${partial}`)
    let resumed: Awaited<ReturnType<typeof f.ctx.agents.resume>> | undefined
    let oldBefore: number | null = null
    try {
      if (partial) {
        f.onReceipt(() => { void f.binding.drain() })
        await expect(f.driver.run(f.intake, f.controls, f.d, { turn: 1, step: 1 }, undefined, undefined)).rejects.toBeDefined()
      }
      await f.binding.drain(); await f.handle.dispose(); await f.owner.closed
      const before = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        const row = before.prepare('SELECT beforeMeasurementActivityId FROM decisions WHERE activityId=?').get(f.d)!
        oldBefore = row.beforeMeasurementActivityId === null ? null : Number(row.beforeMeasurementActivityId)
        expect(oldBefore === null).toBe(!partial)
        expect(before.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(partial ? 1 : 0)
        expect(before.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(partial ? 1 : 2)
      } finally { before.close() }
      const notices: RuntimeReadChange[] = []
      f.ctx.on('shutter/runtime-read-change', change => { notices.push(change) })
      await f.ctx.loader.root.update([...f.ctx.loader.root.data, { id: 'shutter', name: new URL('../dist/index.js', import.meta.url).href, config: {
        ui: false,
        rolloverPrices: { models: { fixed: { fixedCost: 0, tiers: [{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}] } } },
        meter: nativeArtifacts.meter,
        search: nativeArtifacts.search,
      } }])
      await f.ctx.loader.await()
      const open = vi.spyOn(f.ctx.sessionPersistence,'open')
      resumed = await f.ctx.agents.resume({resumeSessionId:f.handle.agent.id,agentOptions:{provider:'startup-test',model:'fixed'}})
      const overview = await f.ctx.shutter.readOverview(resumed.agent.id)
      expect(open.mock.calls.filter(([,access])=>access==='read')).toEqual([[resumed.agent.id,'read']])
      expect(notices.filter(change=>change.kind==='published')).toHaveLength(1)
      const idleBlocks=await f.ctx.shutter.readBlocks(resumed.agent.id,{afterNumber:null,limit:10})
      expect(idleBlocks.blocks[0]!.representation).toBe(partial ? 'reduced' : 'raw')
      expect(idleBlocks.blocks[1]!.representation).toBe('raw')
      const idle=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {
        expect(idle.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(partial ? 1 : 2)
        expect(idle.prepare('SELECT beforeMeasurementActivityId FROM decisions WHERE activityId=?').get(f.d)!.beforeMeasurementActivityId).toBe(oldBefore)
        expect(idle.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(partial ? 1 : 0)
      } finally {idle.close()}
      let sent=false
      const check=f.ctx.on('llm/stream',(request,next)=>{
        if(request.sessionId!==resumed!.agent.id || request.purpose!==undefined)return next()
        return (async function*(){
          const blocks=await f.ctx.shutter.readBlocks(resumed!.agent.id,{afterNumber:null,limit:10})
          expect(blocks.blocks[0]!.representation).toBe('reduced')
          expect(blocks.blocks[1]!.representation).toBe('reduced')
          sent=true
          yield*next()
        })()
      })
      try {resumed.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'First real request completes existing authority'}]}));await resumed.agent.whenIdle()}
      finally {check()}
      expect(sent).toBe(true)
      const blocks = await f.ctx.shutter.readBlocks(resumed.agent.id,{afterNumber:null,limit:10})
      expect(blocks.blocks[0]!.representation).toBe('reduced'); expect(blocks.blocks[1]!.representation).toBe('reduced')
      expect(blocks.blocks[1]!.rating).toMatchObject({retentionLevel:2})
      const after = new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {
        const decision = after.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(f.d)!
        if(partial) expect(decision.beforeMeasurementActivityId).toBe(oldBefore)
        expect(decision.beforeMeasurementActivityId).toBeGreaterThan(f.d)
        expect(after.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(2)
        expect(after.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(1)
        expect(after.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0)
        expect(after.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        const receipts = after.prepare('SELECT activityId FROM replacement_receipts ORDER BY activityId').all()
        expect(receipts[0]!.activityId).toBeGreaterThan(Number(decision.beforeMeasurementActivityId))
        const completion = after.prepare('SELECT afterMeasurementActivityId FROM compression_completions').get()!
        expect(completion.afterMeasurementActivityId).toBeGreaterThan(Number(decision.beforeMeasurementActivityId))
        expect(after.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { after.close() }
      await writeFile(join(f.directory,`public-pending-${partial}.json`),JSON.stringify({overview,blocks,events:f.events,oldBefore,notices:notices.map(({readers:_reader,...notice})=>notice)},null,2))
    } finally { vi.restoreAllMocks(); await resumed?.dispose(); await f.close() }
  })

  it('hot unload joins the actual blocked lower adapter and preserves missing public usage on remount', async () => {
    const entered=Promise.withResolvers<void>(), permit=Promise.withResolvers<void>()
    const {f,config,directory,notices}=await entryFixture('inflight-unload',async()=>{entered.resolve();await permit.promise})
    const sessionId=SessionId('actual-m1-inflight-unload'),handle=await f.ctx.agents.create({sessionId,agentOptions:route})
    let unload:Promise<void>|undefined
    try {
      handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'real lower next remains in flight during hot unload'}]}))
      await entered.promise
      const owner=findStorageOwnerForAgent(handle.agent)
      if(owner===undefined) throw new Error('Issued lower adapter lost its actual Owner')
      const root=await readStorageRoot(config.storageRoot)
      if(root===undefined) throw new Error('Issued adapter lost its real management root')
      const paths=sessionPaths(root,sessionId),withdrawn=Promise.withResolvers<void>()
      f.ctx.on('shutter/runtime-read-change',change=>{if(change.kind==='withdrawn'&&change.sessionId===sessionId)withdrawn.resolve()})
      const entry=[...f.ctx.loader.entries()].find(entry=>entry.options.id==='shutter')!
      unload=(async()=>{await entry.update({disabled:true});await f.ctx.loader.await()})()
      await withdrawn.promise
      const draining=owner.bindingDrain
      if(draining===undefined) throw new Error('Hot unload did not register its real Binding drain')
      let released=false,unloaded=false
      void draining.then(()=>{released=true});void unload.then(()=>{unloaded=true})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      expect(released).toBe(false);expect(unloaded).toBe(false)
      const paused=new DatabaseSync(paths.databasePath,{readOnly:true})
      try{expect(paused.prepare('SELECT endActivityId FROM foreground_requests').get()!.endActivityId).toBeNull()}finally{paused.close()}
      permit.resolve();await unload;await handle.agent.whenIdle()
      const closure=await draining
      expect(closure.release).toBe('released');expect(closure.errors).toEqual([])
      const ended=new DatabaseSync(paths.databasePath,{readOnly:true})
      try{
        expect(ended.prepare('SELECT endActivityId FROM foreground_requests').get()!.endActivityId).not.toBeNull()
        // The original SDK does not expose finally-yielded usage in its cancelled
        // assistant raw. Shutter cannot recover it from a private cleanup channel.
        expect(ended.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get()).toEqual({uncachedInput:null,cacheRead:null,cacheWrite:null,output:null})
      }finally{ended.close()}
      await entry.update({disabled:false});await f.ctx.loader.await()
      const overview=await f.ctx.shutter.readOverview(sessionId)
      expect(overview.counts).toContainEqual(expect.objectContaining({purpose:'foreground',calls:1,openCalls:0,providerIncompleteCalls:1,localIncompleteCalls:0}))
      expect(notices.filter(change=>change.kind==='published')).toHaveLength(2)
      await writeFile(join(directory,'inflight-closed.json'),JSON.stringify({events:f.events,closure,overview,notices:notices.map(({readers:_reader,...notice})=>notice)},null,2))
    } finally {permit.resolve();if(unload!==undefined)await Promise.allSettled([unload]);await handle.dispose();await f.dispose()}
  })

  it('accepts a genuine late user notification while the first recovery capture reply is paused and publishes the new exact cut', async()=>{
    const {f,notices}=await entryFixture('late-recovery-cut', undefined, undefined, undefined, 'actual-m1-late-recovery-cut')
    const sessionId=SessionId('actual-m1-late-recovery-cut')
    let handle=await f.ctx.agents.create({sessionId,agentOptions:route}), resumed:ReturnType<typeof f.ctx.agents.resume>|undefined
    const entered=Promise.withResolvers<void>()
    const replyPermit=Promise.withResolvers<void>()
    let observed:Session|undefined
    try{
      handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual initial complete call'}]}))
      await handle.agent.whenIdle();await f.ctx.shutter.readOverview(sessionId);await handle.dispose()
      f.ctx.on('session/created',session=>{if(session.id===sessionId)observed=session})
      let afterPending=false, captureId:number|undefined
      f.sql.watch({
        beforeSend(request) {
          if(request.kind==='read-pending-call-calculations')afterPending=true
          if(captureId===undefined&&afterPending&&request.kind==='capture-context')captureId=request.id
        },
        beforeMessage(reply) {
          if(reply.kind==='result'&&reply.id===captureId) {entered.resolve();return replyPermit.promise}
        },
      })
      const count=notices.filter(change=>change.kind==='published').length
      resumed=f.ctx.agents.resume({resumeSessionId:sessionId,agentOptions:route})
      await Promise.race([entered.promise,resumed.then(()=>{throw new Error('Recovery did not reach its actual capture reply')})])
      if(observed===undefined)throw new Error('Recovery lost its current public Session')
      const late=observed.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'genuine original appended while recovery SQL reply is paused'}]}),{surfaceOp:'append'})
      expect(notices.filter(change=>change.kind==='published')).toHaveLength(count)
      replyPermit.resolve()
      handle=await resumed
      const overview=await f.ctx.shutter.readOverview(sessionId)
      expect(overview.acceptedRawEnd).toBe(late.seq+1)
      expect(overview.acceptedRawEnd).toBe(handle.agent.session.seq)
      expect(notices.filter(change=>change.kind==='published')).toHaveLength(count+1)
    }finally{replyPermit.resolve();if(resumed!==undefined)await Promise.allSettled([resumed]);vi.restoreAllMocks();await handle.dispose();await f.dispose()}
  })

  it('uses historical controls and the fixed step selection for the first ordinary baseline with independent actual-call facts',async()=>{
    const {f,config,directory,adapter}=await entryFixture('ordinary-actual-controls')
    const sessionId=SessionId('actual-m1-ordinary-controls'),effort=ReasoningEffortId('high')
    const metadata=vi.spyOn(adapter,'resolveModel').mockImplementation(async(provider,model)=>({provider,id:model,name:model,
      context:{contextWindow:1_000_000},defaultMaxTokens:8192,reasoning:{efforts:[{id:effort,name:'high'}],defaultEffort:effort}}))
    const handle=await f.ctx.agents.create({sessionId,agentOptions:route})
    const meter=new ContextMeter(nativeArtifacts.meter)
    try{
      handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'first source has a genuine nonempty ordinary self baseline'}]}))
      await handle.agent.whenIdle()
      const overview=await f.settleForeground(handle.agent),sent=adapter.requests[0]!
      expect(sent.system).toBeUndefined();expect(sent.reasoningEffort).toBe(effort);expect(sent.maxTokens).toBe(8192)
      const root=await readStorageRoot(config.storageRoot)
      if(root===undefined)throw new Error('The baseline lost its actual database')
      const db=new DatabaseSync(sessionPaths(root,handle.agent.id).databasePath,{readOnly:true})
      let stored:string|null,start:ReturnType<typeof activityId>
      try{
        const baseline=db.prepare("SELECT controlOverridesJson FROM local_measurements WHERE activityId=?").get(overview.quality.baseline!.activityId)!
        stored=baseline.controlOverridesJson===null?null:JSON.parse(String(baseline.controlOverridesJson))
        start=activityId(Number(db.prepare('SELECT startActivityId FROM foreground_requests').get()!.startActivityId))
      }finally{db.close()}
      const logged={loggedHeader:handle.agent.session.requestHeader(),loggedToolHistory:handle.agent.session.toolHistory()}
      expect(logged.loggedHeader?.adapterDefaults).toEqual({reasoningEffort:true,maxTokens:true})
      const ordinary=restoreRequestControls(logged,stored)
      expect(ordinary.system).toBeUndefined();expect(ordinary.reasoningEffort).toBe(effort)
      expect(ordinary).toEqual(historicalRequestControls(logged));expect(ordinary.maxTokens).toBe(8192)
      const details=await f.ctx.shutter.readCallDetails(handle.agent.id,{kind:'call',startActivityId:start})
      expect(details.calls[0]!.local!.activityId).not.toBe(overview.quality.baseline!.activityId)
      const {messages,signal:_signal,sessionId:_id,...actualSource}=sent
      const actualControls=captureRequestControls(fixRequestControlSource(actualSource))
      expect(ordinary).toEqual(actualControls)
      const operation=meter.inspect({inputs:[{id:'ordinary',context:{messages,...nativeRequestControls(ordinary)},blocks:[]},
        {id:'actual',context:{messages,...nativeRequestControls(actualControls)},blocks:[]}],comparisons:[]})
      const inspection=await operation;await operation.actual
      expect(inspection.inputs[0]!.inputHash).toBe(inspection.inputs[1]!.inputHash)
      expect(overview.quality.baseline!.inputTokens).toBe(inspection.inputs[0]!.inputTokens)
      expect(details.calls[0]!.local!.inputTokens).toBe(inspection.inputs[1]!.inputTokens)
      await writeFile(join(directory,'ordinary-actual-control-proof.json'),JSON.stringify({overview,details,inspection,ordinary,actualControls,logged,request:actualSource},null,2))
    }finally{metadata.mockRestore();await meter.dispose();await handle.dispose();await f.dispose()}
  })

  it('keeps the first input enrollment intent while an older empty hot-attach probe completes',async()=>{
    const {f,directory,notices,adapter,config}=await entryFixture('probe-enrollment-race')
    const entry=[...f.ctx.loader.entries()].find(entry=>entry.options.id==='shutter')!
    await entry.update({disabled:true});await f.ctx.loader.await()
    const sessionId=SessionId('actual-m1-probe-enrollment-race'),handle=await f.ctx.agents.create({sessionId,agentOptions:route})
    const probeEntered=Promise.withResolvers<void>(),probeRelease=Promise.withResolvers<void>(),enrollEntered=Promise.withResolvers<void>(),enrollRelease=Promise.withResolvers<void>(),stepRelease=Promise.withResolvers<void>()
    // A legal earlier pre-step consumer can itself wait. It must not be required to repair
    // an admission status already fixed synchronously by the real first inbox notification.
    const stopStep=f.ctx.on('agent/pre-step',async({agent},next)=>{if(agent.id===sessionId)await stepRelease.promise;return next()},{prepend:true})
    let enabling:Promise<void>|undefined,reads=0,closes=0
    const open=f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    try{
      vi.spyOn(f.ctx.sessionPersistence,'open').mockImplementation(async(...args)=>{
        const resource=await open(...args)
        if(args[0]===sessionId&&args[1]==='read'){
          const read=resource.read.bind(resource),close=resource.close.bind(resource),ordinal=++reads
          resource.read=async(...parameters)=>{
            const result=await read(...parameters)
            if(ordinal===1){probeEntered.resolve();await probeRelease.promise}
            if(ordinal===2){enrollEntered.resolve();await enrollRelease.promise}
            return result
          }
          resource.close=async()=>{await close();closes++}
        }
        return resource
      })
      enabling=(async()=>{await entry.update({disabled:false});await f.ctx.loader.await()})()
      await Promise.race([probeEntered.promise,enabling.then(()=>{throw new Error('Hot attachment did not enter its genuine empty probe')})])
      const original=createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual first input arrives inside the old empty probe read'}]})
      handle.agent.followup(original)
      expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual({kind:'enrolling'})
      probeRelease.resolve()
      void enabling.then(undefined,enrollEntered.reject)
      await enrollEntered.promise
      const status=f.ctx.shutter.readAdmissionStatus(handle.agent.session)
      await writeFile(join(directory,'enrollment-gate.json'),JSON.stringify({status,reads,closes,events:f.events,requests:adapter.requests.length},null,2))
      expect(status).toEqual({kind:'enrolling'})
      expect(()=>f.ctx.shutter.setAdmissionEnabled(handle.agent.session,false)).toThrow('Only an empty pending occurrence')
      expect(reads).toBe(2);expect(closes).toBe(1);expect(adapter.requests).toEqual([])
      expect(notices.filter(change=>change.kind==='published')).toEqual([])
      enrollRelease.resolve();stepRelease.resolve();await enabling;await handle.agent.whenIdle()
      const overview=await f.settleForeground(handle.agent)
      expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual({kind:'managed'})
      expect(reads).toBe(2);expect(closes).toBe(2);expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]!.tools?.map(tool=>tool.name)).toEqual(expect.arrayContaining(['fetch_block','search_block']))
      expect(adapter.requests[0]!.messages.filter(message=>message.role==='system').flatMap(message=>message.content.flatMap(block=>block.type==='text'?[block.text]:[]))).toContain(shutterSystemPrompt.trim())
      expect(overview.counts).toContainEqual(expect.objectContaining({purpose:'foreground',calls:1,openCalls:0}))
      const root=await readStorageRoot(config.storageRoot)
      if(root===undefined)throw new Error('One actual enrollment lost its managed root')
      const db=new DatabaseSync(sessionPaths(root,sessionId).databasePath,{readOnly:true})
      try{expect(db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n).toBe(1)}finally{db.close()}
      await writeFile(join(directory,'enrollment-completed.json'),JSON.stringify({overview,reads,closes,events:f.events},null,2))
    }finally{
      probeRelease.resolve();enrollRelease.resolve();stepRelease.resolve()
      if(enabling!==undefined)await Promise.allSettled([enabling])
      await handle.agent.whenIdle();await stopStep();vi.restoreAllMocks();await handle.dispose();await f.dispose()
    }
  })

  it.each([false, true])('keeps the actual request boundary owned through cancellation before the next real step (late failure=%s)', async fails => {
    const { f, directory, adapter } = await entryFixture('request-boundary-cancel')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-request-boundary-cancel'), agentOptions: route })
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    const A = new Error('Actual issued boundary Native result failed after cancellation')
    let admissions = 0, requests = 0, configurations = 0, exited = false
    let requestActual: Promise<unknown> | undefined, generation: Promise<void> | undefined
    let stopStep: (() => void) | undefined, stopRequest: (() => void) | undefined, stopConfig: (() => void) | undefined
    const startup = f.ctx.shutter
    const executionStatus: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(startup, 'readExecutionStatus')
    try {
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual first foreground leaves a nonempty open block' }] }))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      const meters = f.nativeOwners.filter(event => event.kind === 'meter')
      expect(meters).toHaveLength(1)
      const meter = meters[0]!.owner, count = meter.countRange
      let paused = false
      vi.spyOn(meter, 'countRange').mockImplementation(function (this: ContextMeter, ...input: Parameters<typeof count>) {
        const native = Reflect.apply(count, this, input)
        if (paused) return native
        paused = true
        const result = native.then(async value => { entered.resolve(); await permit.promise; if (fails) throw A; return value })
        return Object.assign(result, { actual: native.actual }) // Original issued Native actual is unchanged.
      })
      stopStep = f.ctx.on('agent/pre-step', ({ agent }, next) => {
        if (agent === handle.agent) admissions++
        return next()
      }, { prepend: true })
      stopRequest = f.ctx.on('agent/request', ({ agent }, next) => {
        const actual = next()
        if (agent === handle.agent && ++requests === 1) {
          requestActual = actual
          void actual.then(() => { exited = true }, () => { exited = true })
        }
        return actual // The genuine public request pipeline, not Runtime's private boundary Promise.
      }, { prepend: true })
      stopConfig = f.ctx.on('agent/request', ({ agent }, next) => {
        if (agent === handle.agent) configurations++
        return next()
      })
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Cancel this real request while its issued boundary result is pending' }] }))
      generation = handle.agent.whenIdle()
      await Promise.race([entered.promise, generation.then(() => { throw new Error('Actual request did not reach its boundary Native result') })])
      expect(requestActual).toBeDefined(); expect(exited).toBe(false)
      const ends = f.events.filter(event => event.type === 'step/end').length
      handle.agent.cancel({ kind: 'user' })
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'A new real foreground cannot overtake that issued boundary' }] }))
      await nextTurn()
      await f.ctx.shutter.readOverview(handle.agent.id) // The actual ordinary raw/SQL queue is free; no held Ordered ticket is awaited here.
      await nextTurn()
      await writeFile(join(directory, 'boundary-cancel-held.json'), JSON.stringify({ fails, admissions, pipelineRequests: requests, configurations, exited, ends,
        currentEnds: f.events.filter(event => event.type === 'step/end').length, requests: adapter.requests.length, events: f.events }, null, 2))
      expect(exited).toBe(false); expect(admissions).toBe(1); expect(requests).toBe(1); expect(configurations).toBe(0)
      expect(f.events.filter(event => event.type === 'step/end')).toHaveLength(ends)
      expect(adapter.requests).toHaveLength(1)
      permit.resolve(); await generation; await handle.agent.whenIdle()
      if (fails) {
        expect(Reflect.apply(executionStatus, startup, [handle.agent.session])?.failure?.cause).toBe(A)
        expect(adapter.requests).toHaveLength(1)
      } else {
        expect(exited).toBe(true); expect(admissions).toBe(2); expect(requests).toBe(2)
        expect(adapter.requests).toHaveLength(2)
        expect(Reflect.apply(executionStatus, startup, [handle.agent.session])?.failure).toBeNull()
        await f.ctx.shutter.readOverview(handle.agent.id)
      }
      await writeFile(join(directory, 'boundary-cancel-settled.json'), JSON.stringify({ fails, admissions, requests, configurations, exited,
        originalFailure: Reflect.apply(executionStatus, startup, [handle.agent.session])?.failure?.cause === A, events: f.events }, null, 2))
    } finally {
      permit.resolve(); if (generation !== undefined) await generation
      await handle.agent.whenIdle(); await handle.dispose(); await f.dispose()
      stopStep?.(); stopRequest?.(); stopConfig?.(); vi.restoreAllMocks()
    }
  }, 40_000)

  it.each([6_000, 6_001])('checks the %s-token original at the next standard SDK same-step retry without an empty retry block', async originalTokens => {
    let attempts = 0
    const { f, directory, notices, adapter } = await entryFixture('standard-same-step-retry', undefined, async request => {
      if (request.purpose === 'compaction') throw new Error('A short standard-retry fixture must not need background preparation')
      const attempt = ++attempts
      const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 5 + attempt, outputTokens: 1 + attempt, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      return attempt < 3 ? [usage, { type: 'finish', reason: { kind: 'error', failure: { code: 'network', message: `Actual SDK retry ${attempt}` } } }]
        : [{ type: 'block-end', index: 0, block: { type: 'text', text: 'Final response after two real failed attempts' } }, usage, { type: 'finish', reason: { kind: 'stop' } }]
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-standard-same-step-retry'), agentOptions: route })
    const meter = new ContextMeter(nativeArtifacts.meter)
    const retries: { turn: number; step: number }[] = [], steps: { turn: number; step: number }[] = []
    const stopRetry = f.ctx.on('agent/request-finish', async ({ agent, turn, step, reason }, next) => {
      if (reason.kind !== 'error' || agent !== handle.agent) return next()
      retries.push({ turn, step }); return { kind: 'retry' }
    })
    const stopStep = f.ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
      if (agent === handle.agent) steps.push({ turn, step })
      return next()
    })
    let original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'x '.repeat(originalTokens) }] })
    const requestCuts: { readonly rawEnd: number; readonly originalPresent: boolean }[] = []
    const stopRequest = f.ctx.on('agent/request', ({ agent }, next) => {
      if (agent === handle.agent) requestCuts.push({ rawEnd: agent.session.seq,
        originalPresent: f.events.some(event => event.type === 'user/message' && event.data.id === original.id) })
      return next()
    }, { prepend: true })
    try {
      const initial = meter.countRange([original]), initialTokens = await initial; await initial.actual
      if (initialTokens !== originalTokens) original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'x '.repeat(2 * originalTokens - initialTokens) }] })
      const measured = meter.countRange([original]), rangeTokens = await measured; await measured.actual
      expect(rangeTokens).toBe(originalTokens) // The real pinned encoder, not character length, fixes the boundary.
      handle.agent.followup(original); await handle.agent.whenIdle()
      const overview = await f.settleForeground(handle.agent), blocks = await f.ctx.shutter.readBlocks(handle.agent.id, { afterNumber: null, limit: 10 })
      const ids = notices.flatMap(notice => notice.kind === 'committed' && notice.change.kind === 'foreground-request-start' ? [notice.change.activityId] : [])
      const details = await Promise.all(ids.map(startActivityId => f.ctx.shutter.readCallDetails(handle.agent.id, { kind: 'call', startActivityId })))
      await writeFile(join(directory, 'standard-retry.json'), JSON.stringify({ rangeTokens, overview, blocks, retries, steps, requestCuts, events: f.events, details,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request) }, null, 2))
      expect(attempts).toBe(3); expect(steps).toHaveLength(1); expect(retries).toEqual([steps[0], steps[0]])
      expect(requestCuts).toHaveLength(3)
      expect(f.events.filter(event => event.type === 'step/start')).toHaveLength(1)
      expect(f.events.filter(event => event.type === 'user/message' && event.data.id === original.id)).toHaveLength(1)
      expect(details).toHaveLength(3)
      // All three source/IO settlements committed; the first two model failures remain
      // their real assistant/attempt raw, not an invented abandoned or rejected write.
      expect(details.map(detail => detail.calls[0]!.end!.kind)).toEqual(['committed', 'committed', 'committed'])
      expect(details.map(detail => detail.calls[0]!.end!.raw!.eventType)).toEqual(['assistant/attempt', 'assistant/attempt', 'assistant/message'])
      expect(details.map(detail => detail.calls[0]!.provider!.quantities)).toEqual([6, 7, 8].map((uncachedInput, index) => ({ uncachedInput, output: 2 + index, cacheRead: 0, cacheWrite: 0 })))
      const ends = f.events.filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-end')
      const failed = f.events.filter(event => event.type === 'assistant/attempt')
      expect(failed).toHaveLength(2)
      expect(overview.statistics.sealedBlocks).toBe(originalTokens > 6_000 ? 1 : 0)
      expect(blocks.blocks).toHaveLength(originalTokens > 6_000 ? 2 : 1)
      if (originalTokens === 6_000) {
        expect(ends).toEqual([]); expect(blocks.blocks[0]!.endTagSeq).toBeNull()
      } else {
        const first = blocks.blocks[0]!, next = blocks.blocks[1]!
        expect(first.endTagSeq).not.toBeNull(); expect(first.sealActivityId).not.toBeNull()
        // The boundary's token reading decides sealing but is not a persisted block sample.
        expect(next.endTagSeq).toBeNull(); expect(next.sealActivityId).toBeNull()
        expect(ends).toHaveLength(1)
        const eligible = requestCuts.findIndex(cut => cut.originalPresent)
        expect(eligible).toBeGreaterThanOrEqual(0)
        expect(ends[0]!.seq).toBeGreaterThanOrEqual(requestCuts[eligible]!.rawEnd)
        expect(ends[0]!.seq).toBeLessThan(details[eligible]!.calls[0]!.end!.raw!.seq)
        expect(first.sealActivityId!).toBeLessThan(ids[eligible]!)
      }
    } finally { await stopRequest(); await stopRetry(); await stopStep(); await meter.dispose(); await handle.dispose(); await f.dispose() }
  }, 40_000)

  it.each(['matching end', 'mismatched end', 'detach while open'] as const)('accepts a real metadata step captured while initialization was reading without inventing a call (%s)', async mode => {
    const { f, directory, adapter, config, notices } = await entryFixture('bootstrap-open-step')
    const startup = f.ctx.shutter
    const executionStatus: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(startup, 'readExecutionStatus')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-bootstrap-open-step'), agentOptions: route })
    const readEntered = Promise.withResolvers<void>(), metadataAdded = Promise.withResolvers<void>(), published = Promise.withResolvers<void>()
    const requestEntered = Promise.withResolvers<void>(), requestRelease = Promise.withResolvers<void>()
    void published.promise.catch(() => undefined)
    void published.promise.then(undefined, requestEntered.reject)
    let reads = 0, closes = 0, start: import('@deepseek-ai/dsh-session').SessionEvent<'step/start'> | undefined
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    const reading = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...input) => {
      const resource = await open(...input)
      if (input[0] === handle.agent.id && input[1] === 'read' && ++reads === 1) {
        const read = resource.read.bind(resource), close = resource.close.bind(resource)
        resource.read = async (...range) => { const result = await read(...range); readEntered.resolve(); await metadataAdded.promise; return result }
        resource.close = async () => { await close(); closes++ }
      }
      return resource
    })
    const stopStep = f.ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (agent !== handle.agent || start !== undefined) return next()
      await readEntered.promise
      return { kind: 'enter', messages: [createUserMessage({ source: { kind: 'user' }, content: [] })] }
    }, { prepend: true })
    const stopMetadata = f.ctx.on('session/event', (session, event) => {
      if (session !== handle.agent.session || event.type !== 'step/start' || start !== undefined) return
      start = event
      // Append only after the SDK's real start notification returns, never reentrantly.
      void Promise.resolve().then(() => {
        session.append('system/message', { turn: event.data.turn, step: event.data.step,
          message: createSystemMessage('Actual initialization-time metadata before the first sent input') }, { surfaceOp: 'append' })
        metadataAdded.resolve()
      }).catch(cause => { metadataAdded.resolve(); published.reject(cause) })
    })
    const stopPublished = f.ctx.on('shutter/runtime-read-change', notice => {
      if (notice.sessionId === handle.agent.id && notice.kind === 'published') published.resolve()
    })
    const stopFailed = f.ctx.on('shutter/maintenance-state-changed', session => {
      const failure = Reflect.apply(executionStatus, startup, [session])?.failure
      if (session === handle.agent.session && failure !== null && failure !== undefined) published.reject(failure.cause)
    })
    const stopRequest = f.ctx.on('agent/request', async ({ agent, signal }, next) => {
      if (agent !== handle.agent || adapter.requests.length !== 0) return next()
      await waitForExecution(published.promise, signal)
      requestEntered.resolve(); await requestRelease.promise
      agent.cancel({ kind: 'user' })
      signal.throwIfAborted()
      throw new Error('Actual request did not stop after its real Agent.cancel')
    }, { prepend: true })
    try {
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Enroll while a legal earlier pre-step consumer is still active' }] }))
      await requestEntered.promise
      if (mode === 'mismatched end') {
        if (start === undefined) throw new Error('Actual initialization did not capture a real start')
        // Event-local negative input after the genuine start: this does not claim that
        // AgentLoop emits an end with the wrong pair, or permit it to settle an IO owner.
        const bad = handle.agent.session.append('step/end', { turn: start.data.turn, step: start.data.step + 1 })
        const failure = Reflect.apply(executionStatus, startup, [handle.agent.session])?.failure
        expect(failure?.cause).toMatchObject({ message: 'Actual step end has no matching source start' })
        requestRelease.resolve(); await handle.agent.whenIdle()
        expect(adapter.requests).toEqual([])
        await writeFile(join(directory, 'bootstrap-metadata-mismatched.json'), JSON.stringify({ bad, events: f.events }, null, 2))
        return
      }
      if (mode === 'detach while open') {
        const owner = findStorageOwnerForAgent(handle.agent)
        if (owner === undefined) throw new Error('Actual metadata step lost its current Owner')
        const withdrawn = Promise.withResolvers<NonNullable<typeof owner.bindingDrain>>()
        const stopWithdrawn = f.ctx.on('shutter/runtime-read-change', notice => {
          if (notice.sessionId !== handle.agent.id || notice.kind !== 'withdrawn') return
          const actual = owner.bindingDrain
          if (actual === undefined) withdrawn.reject(new Error('Withdrawal has no original Binding drain'))
          else withdrawn.resolve(actual)
        })
        const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
        await entry.update({ disabled: true }); await f.ctx.loader.await()
        expect(await withdrawn.promise).toEqual({ release: 'released', errors: [] }); await stopWithdrawn()
        expect(f.events.filter(event => event.type === 'step/end')).toEqual([])
        expect(adapter.requests).toEqual([])
        requestRelease.resolve(); await handle.agent.whenIdle()
        expect(f.events.filter(event => event.type === 'step/end')).toHaveLength(1)
        await writeFile(join(directory, 'bootstrap-metadata-detached.json'), JSON.stringify({ reads, closes, events: f.events }, null, 2))
        return
      }
      requestRelease.resolve()
      await handle.agent.whenIdle()
      const failure = Reflect.apply(executionStatus, startup, [handle.agent.session])?.failure
      await writeFile(join(directory, 'bootstrap-step-ended.json'), JSON.stringify({ failure: failure?.cause instanceof Error ? failure.cause.stack : failure,
        reads, closes, events: f.events, notices: notices.map(({ readers: _readers, ...notice }) => notice) }, null, 2))
      expect(failure).toBeNull()
      expect(adapter.requests).toEqual([]); expect(reads).toBe(1); expect(closes).toBe(1)
      const overview = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(overview.counts).toEqual([]); expect(overview.quality.baseline).toBeNull()
      const end = f.events.find(event => event.type === 'step/end')
      expect(start).toBeDefined(); expect(end?.data).toEqual(start!.data)
      const endedCut = handle.agent.session.seq
      await readCommittedView(f.ctx, handle.agent.id, () => f.ctx.shutter.readOverview(handle.agent.id),
        view => view.acceptedRawEnd >= endedCut)
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Actual metadata-step enrollment lost its root')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT eventType FROM raw_events WHERE seq=?').get(end!.seq)!.eventType).toBe('step/end')
        expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0)
      } finally { db.close() }
      await stopRequest(); await stopStep(); await stopMetadata()
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'The next real step starts an independent first managed call' }] }))
      await handle.agent.whenIdle()
      const completed = await f.settleForeground(handle.agent)
      expect(adapter.requests).toHaveLength(1)
      expect(completed.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
    } finally {
      metadataAdded.resolve(); requestRelease.resolve(); await handle.agent.whenIdle()
      await stopRequest(); await stopStep(); await stopMetadata(); await stopPublished(); await stopFailed(); reading.mockRestore()
      await handle.dispose(); await f.dispose()
    }
  }, 40_000)

})

// These complete multi-request Native/SQL/SDK chains share two full-suite workers.
// The unchanged dual-failure body completed in 49.373s alone and 65.853s in the full
// run; its former 40s wrapper returned while its actual body was still executing.
// This local 90s chain budget does not change M1 or the ordinary global 40s limit.
describe('actual Runtime M2 preparation entry', () => {
  it('automatically runs real Summary and economic Decision then adopts before and replaces through checkpoint receipt and last after', async (test) => {
    const summary = Promise.withResolvers<void>()
    let preparations = 0, decisions = 0
    const { f, config, directory, adapter } = await entryFixture('M2-automatic-decision', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const texts = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text))
      const preparation = texts.findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (preparation !== undefined) {
        preparations++
        const records = readPreparationHints(preparation).flatMap(target => summaryRecords(target.id, target.hash, 'The actual original evidence remains retrievable.', 'Original evidence.', 0, target.source_units))
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
          { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      const instruction = texts.findLast(text => text.includes('Targets (locate each block by its number and hash):\n'))
      if (instruction === undefined) throw new Error('Actual decision request lost its target grammar')
      decisions++
      const targets: { id: number; hash: string; representation: 'raw' | 'reduced' | 'minimal' }[] = JSON.parse(instruction.split('Targets (locate each block by its number and hash):\n')[1]!)
      return decisionJsonChunks(targets.map(target => ({ id: target.id, hash: target.hash,
        representation: target.representation === 'raw' ? 'reduced' as const : target.representation === 'reduced' ? 'minimal' as const : 'hidden' as const,
        ...(target.representation === 'minimal' ? {} : { rating: { retentionLevel: target.representation === 'raw' ? 2 as const : 3 as const } }) })),
      { inputTokens: 19, outputTokens: 13 })
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-automatic-decision'), agentOptions: route })
    const stop = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (operation.session === handle.agent.session && operation.reference.kind === 'summary' && success) summary.resolve()
    })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('Prepare that genuine sealed original block.'))
      await summary.promise; await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      for (const text of ['Install the accepted complete same-input four-tier candidate.', 'Accrue real original-price foreground waiting.', 'Continue normal work after automatic economic authorization.']) {
        handle.agent.followup(user(text)); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      }
      const overview = await f.settleForeground(handle.agent), blocks = await f.ctx.shutter.readBlocks(handle.agent.id, { afterNumber: null, limit: 10 })
      expect(preparations).toBe(1); expect(decisions).toBe(1)
      expect(blocks.blocks[0]!.representation).toBe('reduced'); expect(blocks.blocks[0]!.rating!.retentionLevel).toBe(2)
      expect(overview.statistics.completedCompressions).toBe(1)
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'decision', calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Actual management root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        const d = db.prepare('SELECT activityId,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions').get()!
        expect(Number(d.activityId)).toBeLessThan(Number(d.beforeMeasurementActivityId))
        expect(Number(d.beforeMeasurementActivityId)).toBeLessThan(Number(d.beforeAdoptionActivityId))
        const receipt = db.prepare('SELECT activityId FROM replacement_receipts').get()!
        expect(receipt.activityId).toBeGreaterThan(Number(d.beforeAdoptionActivityId))
        expect(db.prepare('SELECT afterMeasurementActivityId FROM compression_completions').get()!.afterMeasurementActivityId).toBeGreaterThan(Number(receipt.activityId))
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
      await writeFile(join(directory, 'M2-automatic-authorization.json'), JSON.stringify({ preparations, decisions, overview, blocks,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request), events: f.events }, null, 2))
    } finally { await stop(); await handle.dispose(); await f.dispose() }
  }, 90_000)

  it.for([[1, false, false], [3, false, false], [3, true, false], [3, false, true]] as const)('retries a real foreground Decision failure within its existing lane and holds the same error gate through replacement (%i attempts, silence %s, cancel %s)', { timeout: 90_000 }, async ([failures, silenced, cancelled], test) => {
    const summary = Promise.withResolvers<void>(), retryEntered = Promise.withResolvers<void>(), retryPermit = Promise.withResolvers<void>()
    let decisions = 0, errors = 0
    const { f, config, directory, adapter } = await entryFixture('M2-foreground-retry', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const texts = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
      const preparation = texts.findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (preparation !== undefined) {
        const records = readPreparationHints(preparation).flatMap(target => summaryRecords(target.id, target.hash, 'Actual preserved evidence.', 'Evidence.', 0, target.source_units))
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      const instruction = texts.findLast(text => text.includes('Targets (locate each block by its number and hash):\n'))
      if (instruction === undefined) throw new Error('Real foreground retry lost its decision targets')
      if (++decisions <= failures) throw new LlmError('Actual foreground decision AUTH', 'AUTH')
      retryEntered.resolve(); await retryPermit.promise
      const targets: { id: number; hash: string }[] = JSON.parse(instruction.split('Targets (locate each block by its number and hash):\n')[1]!)
      return decisionJsonChunks(targets.map(target => ({ ...target, representation: 'reduced' as const, rating: { retentionLevel: 2 as const } })),
        { inputTokens: 19, outputTokens: 13 })
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-foreground-retry'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      retryPermit.resolve()
      for (const close of [
        () => pending,
        () => disposal,
        stopSummary,
        stopError,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stopSummary = f.ctx.on('shutter/maintenance-settled', (operation, success) => { if (operation.reference.kind === 'summary' && success) summary.resolve() })
    const stopError = f.ctx.on('shutter/maintenance-error', async request => {
      expect(request.reference?.kind).toBe('decision'); errors++
      if ((silenced || cancelled) && errors === failures) { retryEntered.resolve(); await retryPermit.promise; return silenced ? 'silence' as const : 'retry' as const }
      return 'retry' as const
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let pending: Promise<void> | undefined
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('Start the real background preparation.'))
      await waitForExecution(summary.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      for (const text of ['Accept same-input complete tiers.', 'Accrue original-price waiting.']) {
        handle.agent.followup(user(text))
        const idle = handle.agent.whenIdle()
        // The real economics may admit D on either request. Observe that actual adapter
        // entry before waiting for idle, which is precisely the gate this test withholds.
        await Promise.race([idle, retryEntered.promise])
        if (decisions !== 0) pending = idle
        else await f.ctx.shutter.readOverview(handle.agent.id)
      }
      handle.agent.followup(user('This current request retries its foreground decision within the same admitted lane.'))
      pending ??= handle.agent.whenIdle(); await waitForExecution(retryEntered.promise, test.signal)
      const foregroundBefore = adapter.requests.filter(request => request.purpose !== 'compaction').length
      if (!cancelled) handle.agent.followup(user('Queued ordinary input must not pass the ongoing foreground retry.'))
      await f.ctx.shutter.readOverview(handle.agent.id)
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(foregroundBefore)
      const statusReader: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(statusReader, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      // This public factor cancels the genuine SDK actor at its already-paid third error
      // panel. Exact cancellation AFTER source actual/at() retirement, plus active=0/peak=1,
      // lives in runtime-maintenance-execution's owned real Coordinator source factors.
      // UI readiness itself is never evidence that an SSI source has exited.
      if (cancelled) handle.agent.cancel({ kind: 'user' })
      retryPermit.resolve(); await pending; await handle.agent.whenIdle()
      const overview = await f.settleForeground(handle.agent)
      expect(errors).toBe(failures); expect(decisions).toBe(silenced || cancelled ? failures : failures + 1); expect(overview.statistics.completedCompressions).toBe(silenced || cancelled ? 0 : 1)
      expect(overview.maintenance.mode).toBe(silenced ? 'silenced' : 'normal')
      expect(Reflect.apply(statusReader, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Foreground retry lost its original root')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(silenced || cancelled ? failures : failures + 1)
        expect(db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(silenced || cancelled ? 0 : 1)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      } finally { db.close() }
      await writeFile(join(directory, 'foreground-retry.json'), JSON.stringify({ errors, decisions, overview, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  })

  it.for([false, true])('retires an exited foreground model failure without a UI owner and admits a later real request (actor cancelled=%s)', { timeout: 90_000 }, async (cancelled, test) => {
    const summary = Promise.withResolvers<void>(), failed = Promise.withResolvers<void>(), logged = Promise.withResolvers<void>()
    const A = new LlmError('Original unhandled Decision AUTH remains a model error', 'AUTH')
    let decisions = 0, cancel: (() => void) | undefined, originalThrown = false
    let taskStart: ReturnType<typeof activityId> | undefined, failure: unknown
    const { f, directory, adapter } = await entryFixture('M2-retired-unhandled-error', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const texts = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
      const preparation = texts.findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (preparation !== undefined) {
        const records = readPreparationHints(preparation).flatMap(target => summaryRecords(target.id, target.hash, 'Preserved original evidence.', 'Evidence.', 0, target.source_units))
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      const instruction = texts.findLast(text => text.includes('Targets (locate each block by its number and hash):\n'))
      if (instruction === undefined) throw new Error('Unhandled actual Decision lost its targets')
      const targets: { id: number; hash: string }[] = JSON.parse(instruction.split('Targets (locate each block by its number and hash):\n')[1]!)
      return decisionJsonChunks(targets.map(target => ({ ...target, representation: 'reduced' as const, rating: { retentionLevel: 2 as const } })))
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-retired-unhandled-error'), agentOptions: route })
    // The existing public Cordis exporter receives the actual TF object only after its
    // original Binding/check or BG actual rejected. This does not interpose any method.
    const stopLogs = f.ctx.logger.exporter({ export(message) {
      for (const value of message.args as unknown[]) {
        if (value !== null && typeof value === 'object' && Reflect.get(value, 'cause') === A) {
          failure = value; logged.resolve()
        }
      }
    } })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      for (const close of [
        () => disposal,
        stopLogs,
        stopFailure,
        stop,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    cancel = () => handle.agent.cancel({ kind: 'user' })
    const stopFailure = f.ctx.on('llm/stream', (request, next) => {
      const decision = request.purpose === 'compaction' && request.messages.some(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('Targets (locate each block by its number and hash):\n')))
      if (decision && ++decisions === 1) return (async function* () {
        // A genuine lower middleware failure is observed as the exact original next error.
        // Adapter throws are instead normalized by the SDK into public error chunks.
        if (cancelled) { if (cancel === undefined) throw new Error('Decision occurred before its actual Agent existed'); cancel() }
        originalThrown = true
        throw A
      })()
      return next()
    })
    // This is an observation, never a UI choice or a source/outer-actual exit claim.
    // It addresses the failed task only after its Runner and genuine call billing exited.
    const stop = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (operation.session !== handle.agent.session) return
      if (operation.reference.kind === 'summary' && success) summary.resolve()
      if (operation.reference.kind === 'decision' && !success && taskStart === undefined) {
        taskStart = operation.reference.taskStartActivityId
        failed.resolve()
      }
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('Prepare one real source before the unhandled failure.'))
      await waitForExecution(summary.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      for (let attempt = 0; attempt < 4 && decisions === 0; attempt++) {
        handle.agent.followup(user('Accrue actual original-price waiting before the first Decision.'))
        await Promise.race([handle.agent.whenIdle(), failed.promise])
        if (decisions === 0) await f.ctx.shutter.readOverview(handle.agent.id)
      }
      await waitForExecution(failed.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      await waitForExecution(logged.promise, test.signal)
      expect(originalThrown).toBe(true)
      if (failure === null || typeof failure !== 'object') throw new Error('The actual TF export disappeared')
      expect(Reflect.get(failure, 'cause')).toBe(A)
      expect(Reflect.get(failure, 'taskStartActivityId')).toBe(taskStart)
      if (taskStart === undefined) throw new Error('The failed Decision lost its observed real task address')
      const details = await f.ctx.shutter.readCallDetails(handle.agent.id, { kind: 'decision-task', taskStartActivityId: taskStart })
      expect(details.decision).toBeNull(); expect(details.calls[0]!.end!.kind).toBe('error')
      expect(details.calls[0]!.response!.streamOutcome.error).toMatchObject({ code: 'AUTH' })
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      expect((await f.ctx.shutter.readOverview(handle.agent.id)).maintenance.mode).toBe('normal')
      const foreground = adapter.requests.filter(request => request.purpose !== 'compaction').length
      handle.agent.followup(user('A new user request after the failed actual has fully exited.'))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(foreground + 1)
      expect(Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      await writeFile(join(directory, 'retired-unhandled-error.json'), JSON.stringify({ cancelled, decisions, originalThrown, sameCause: Reflect.get(failure, 'cause') === A, taskStart, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  })

  it('retires an exited background model failure without a UI owner before the next real foreground request', async (test) => {
    const failed = Promise.withResolvers<void>(), logged = Promise.withResolvers<void>(), A = new LlmError('Original unhandled Summary AUTH remains a model error', 'AUTH')
    let attempts = 0, originalThrown = false
    let taskStart: ReturnType<typeof activityId> | undefined, failure: unknown
    const { f, directory, adapter } = await entryFixture('M2-retired-unhandled-background', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const instruction = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
        .findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (instruction === undefined) throw new Error('Background continuation lost its real summary targets')
      const records = readPreparationHints(instruction).flatMap(target => summaryRecords(target.id, target.hash, 'Preserved original evidence.', 'Evidence.', 0, target.source_units))
      return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } }, { type: 'finish', reason: { kind: 'stop' } }]
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-retired-unhandled-background'), agentOptions: route })
    // The existing public Cordis exporter receives the actual TF object only after its
    // original Binding/check or BG actual rejected. This does not interpose any method.
    const stopLogs = f.ctx.logger.exporter({ export(message) {
      for (const value of message.args as unknown[]) {
        if (value !== null && typeof value === 'object' && Reflect.get(value, 'cause') === A) {
          failure = value; logged.resolve()
        }
      }
    } })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      for (const close of [
        () => disposal,
        stopLogs,
        stopFailure,
        stopSettled,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stopFailure = f.ctx.on('llm/stream', (request, next) => {
      if (request.purpose === 'compaction' && ++attempts === 1) return (async function* () { originalThrown = true; throw A })()
      return next()
    })
    const stopSettled = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (operation.session === handle.agent.session && operation.reference.kind === 'summary'
        && !success && taskStart === undefined) {
        taskStart = operation.reference.taskStartActivityId
        failed.resolve()
      }
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('The real background preparation fails without a UI listener.'))
      await waitForExecution(failed.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      await waitForExecution(logged.promise, test.signal)
      expect(originalThrown).toBe(true)
      if (failure === null || typeof failure !== 'object') throw new Error('The actual TF export disappeared')
      expect(Reflect.get(failure, 'cause')).toBe(A)
      expect(Reflect.get(failure, 'taskStartActivityId')).toBe(taskStart)
      if (taskStart === undefined) throw new Error('The failed Summary lost its observed real task address')
      const detail = await f.ctx.shutter.readCallDetails(handle.agent.id, { kind: 'summary-task', taskStartActivityId: taskStart })
      expect(detail.calls[0]!.end!.kind).toBe('error'); expect(detail.calls[0]!.response!.streamOutcome.error).toMatchObject({ code: 'AUTH' })
      expect(detail.summaryResults).toEqual([])
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      expect((await f.ctx.shutter.readOverview(handle.agent.id)).maintenance.mode).toBe('normal')
      const foreground = adapter.requests.filter(request => request.purpose !== 'compaction').length
      handle.agent.followup(user('A new foreground request follows the already exited background failure.'))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(foreground + 1)
      expect(Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      await writeFile(join(directory, 'retired-background-error.json'), JSON.stringify({ attempts, originalThrown, sameCause: Reflect.get(failure, 'cause') === A, taskStart, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('rejects a delayed background UI retry after the admitted foreground adopts its real hard limit', async (test) => {
    const provider = Promise.withResolvers<void>(), failProvider = Promise.withResolvers<void>(), errorUI = Promise.withResolvers<void>()
    const choice = Promise.withResolvers<'retry'>(), boundary = Promise.withResolvers<void>(), boundaryPermit = Promise.withResolvers<void>()
    const context = Promise.withResolvers<void>(), contextPermit = Promise.withResolvers<void>(), actorStopped = Promise.withResolvers<void>()
    const A = new LlmError('Original background AUTH before the admitted foreground hard limit', 'AUTH'), trace: string[] = []
    const { f, directory, adapter, notices } = await entryFixture('M2-hardstop-queued-background-retry', async () => {}, async request => {
      if (request.purpose !== 'compaction') return undefined
      provider.resolve(); await failProvider.promise; throw A
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-hardstop-queued-background-retry'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      failProvider.resolve(); boundaryPermit.resolve(); contextPermit.resolve(); choice.resolve('retry')
      for (const close of [
        () => disposal,
        stopError,
        () => f.dispose(),
        () => rangeObservation?.mockRestore(),
        () => contextObservation?.mockRestore(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const large = '^~`|'.repeat(225_000), user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let actor: AbortSignal | undefined
    let observedRange = false, observedContext = false, reading = 0
    let rangeObservation: { mockRestore(): void } | undefined
    let contextObservation: { mockRestore(): void } | undefined
    const stopError = f.ctx.on('shutter/maintenance-error', async request => {
      expect(request.reference?.kind).toBe('summary'); actor = request.signal
      request.signal.addEventListener('abort', () => actorStopped.resolve(), { once: true })
      trace.push('error-ui-entered'); errorUI.resolve()
      return waitForExecution(choice.promise, request.signal)
    })
    try {
      handle.agent.followup(user('^~`|'.repeat(18_000))); await handle.agent.whenIdle()
      handle.agent.followup(user('Keep the real automatic background invocation running.'))
      await waitForExecution(provider.promise, test.signal); await handle.agent.whenIdle()
      handle.agent.followup(user(large)); await handle.agent.whenIdle()
      const meters = f.nativeOwners.filter(value => value.kind === 'meter')
      expect(meters).toHaveLength(1)
      const meter = meters[0]!.owner, range = meter.countRange.bind(meter), count = meter.countRequest.bind(meter)
      rangeObservation = vi.spyOn(meter, 'countRange').mockImplementation((messages, signal) => {
        const operation = range(messages, signal)
        if (observedRange || !messages.some(message => message.content.some(part => part.type === 'text' && part.text === large))) return operation
        observedRange = true
        return Object.assign(operation.then(async value => { trace.push('boundary-native-held'); boundary.resolve(); await boundaryPermit.promise; return value }), { actual: operation.actual })
      })
      contextObservation = vi.spyOn(meter, 'countRequest').mockImplementation((input, signal) => {
        const operation = count(input, signal)
        if (observedContext || !input.messages.some(message => message.content.some(part => part.type === 'text' && part.text === large))) return operation
        observedContext = true
        return Object.assign(operation.then(async value => { reading = value; trace.push('context-native-held'); context.resolve(); await contextPermit.promise; return value }), { actual: operation.actual })
      })
      handle.agent.followup(user('Adopt the actual hard-limit input in this already admitted foreground step.'))
      await waitForExecution(boundary.promise, test.signal) // Boundary Native result is real; this admitted step has not reached precheck yet.
      failProvider.resolve(); await waitForExecution(errorUI.promise, test.signal) // Real end and both calculator obligations have already settled.
      boundaryPermit.resolve(); await waitForExecution(context.promise, test.signal)
      expect(reading).toBeGreaterThanOrEqual(896_000)
      const tasks = () => notices.filter(value => value.kind === 'committed' && value.change.kind === 'summary-batch-start')
      expect(tasks()).toHaveLength(1); expect(actor!.aborted).toBe(false)
      // Native is outside Ordered, so an earlier retry would legitimately run before
      // the hard limit was known. Hold the real UI answer until that actual adoption.
      expect(actor!.aborted).toBe(false); expect(tasks()).toHaveLength(1)
      await writeFile(join(directory, 'queued-retry-before-hard-adoption.json'), JSON.stringify({ trace, reading, notices, events: f.events }, null, 2))
      trace.push('context-native-delivered'); contextPermit.resolve()
      await waitForExecution(actorStopped.promise, test.signal)
      choice.resolve('retry')
      await handle.agent.whenIdle()
      expect(actor!.aborted).toBe(true); expect(tasks()).toHaveLength(1)
      expect(adapter.requests.filter(request => request.purpose === 'compaction')).toHaveLength(1)
      const overview = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(overview.quality.firstExhaustion!.inputTokens).toBe(reading)
      const original = tasks()[0]!
      if (original.kind !== 'committed' || original.change.kind !== 'summary-batch-start') throw new Error('Original real summary task disappeared')
      const details = await f.ctx.shutter.readCallDetails(handle.agent.id, { kind: 'summary-task', taskStartActivityId: original.change.activityId })
      expect(details.calls).toHaveLength(1); expect(details.calls[0]!.end!.kind).toBe('error')
      expect(details.calls[0]!.local).not.toBeNull()
      expect(details.calls[0]!.provider!.quantities).toEqual({ uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2 })
      expect(details.calls[0]!.pendingCalculations).toEqual([]); expect(details.summaryResults).toEqual([])
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure).toBeNull()
      await writeFile(join(directory, 'queued-retry-after-hard-adoption.json'), JSON.stringify({ trace, reading, overview, details, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('commits one session-wide silence for concurrent actual foreground and background failures and retires both error requests', async (test) => {
    const summary = Promise.withResolvers<void>(), both = Promise.withResolvers<void>(), canceled = Promise.withResolvers<void>()
    const requests = new Map<string, { choose: (value: 'silence') => void; signal: AbortSignal }>()
    let preparations = 0, decisions = 0
    const { f, config, directory, adapter } = await entryFixture('M2-dual-failure-silence', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const texts = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
      const preparation = texts.findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (preparation !== undefined) {
        if (++preparations !== 1) throw new LlmError('Actual concurrent background AUTH', 'AUTH')
        const records = readPreparationHints(preparation).flatMap(target => summaryRecords(target.id, target.hash, 'First actual completed evidence.', 'Evidence.', 0, target.source_units))
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
          { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      decisions++; throw new LlmError('Actual concurrent foreground AUTH', 'AUTH')
    }, { upper: 100, lower: 0.9 })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-dual-failure-silence'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      for (const request of requests.values()) request.choose('silence')
      for (const close of [
        () => pending,
        () => disposal,
        () => writeFile(join(directory, 'actual-errors.json'), JSON.stringify(actualErrors, (_key, value) => value instanceof Error
            ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause, ...('errors' in value ? { errors: value.errors } : {}) } : value, 2)),
        stopActualError,
        stopSummary,
        stopError,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stopSummary = f.ctx.on('shutter/maintenance-settled', (operation, success) => { if (operation.reference.kind === 'summary' && success) summary.resolve() })
    const stopError = f.ctx.on('shutter/maintenance-error', request => {
      if (request.reference === null) throw new Error('Concurrent actual tasks require real references')
      const answer = Promise.withResolvers<'silence'>(), kind = request.reference.kind
      requests.set(kind, { choose: answer.resolve, signal: request.signal })
      request.signal.addEventListener('abort', () => { if (kind === 'summary') canceled.resolve() }, { once: true })
      if (requests.size === 2) both.resolve()
      // Same boundary as the real UI: this panel owns only its answer waiter. The task
      // owner retains Source/Native/SQL actual, and the explicit signal withdraws the panel.
      return waitForExecution(answer.promise, request.signal)
    })
    const actualErrors: unknown[] = []
    const stopActualError = f.ctx.on('agent/error', ({ agent, error }) => { if (agent === handle.agent) actualErrors.push(error) })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let pending: Promise<void> | undefined
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('Prepare the first completed original source.'))
      await waitForExecution(summary.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('A second real large block is still unprepared. '.repeat(10_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      for (let request = 0; request < 3 && requests.size !== 2; request++) {
        handle.agent.followup(user('Seal enough new volume while the first block independently qualifies for a decision.'))
        pending = handle.agent.whenIdle()
        await Promise.race([both.promise, pending])
        if (requests.size !== 2) await f.ctx.shutter.readOverview(handle.agent.id)
      }
      expect(requests.size).toBe(2)
      expect([...requests.keys()].sort()).toEqual(['decision', 'summary'])
      const before = adapter.requests.filter(request => request.purpose !== 'compaction').length
      requests.get('decision')!.choose('silence')
      await waitForExecution(canceled.promise, test.signal); await pending
      const silenced = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(silenced.maintenance.mode).toBe('silenced'); expect(preparations).toBe(2); expect(decisions).toBe(1)
      expect(requests.get('summary')!.signal.aborted).toBe(true)
      handle.agent.followup(user('One explicit silence releases ordinary work without a second panel choice.'))
      await handle.agent.whenIdle()
      const after = await f.settleForeground(handle.agent)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(before + 2)
      expect(preparations).toBe(2); expect(decisions).toBe(1)
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Committed silence lost its original root')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM maintenance_instructions').get()!.n).toBe(1)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM maintenance_calls WHERE endActivityId IS NULL').get()!.n).toBe(0)
      } finally { db.close() }
      await writeFile(join(directory, 'dual-failure-silence.json'), JSON.stringify({ preparations, decisions, silenced, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('uses committed background silence after real Decision settlement to retain its unissued authorization', async (test) => {
    const summary = Promise.withResolvers<void>(), decisionSettled = Promise.withResolvers<void>(), settlementPermit = Promise.withResolvers<void>()
    const errorEntered = Promise.withResolvers<void>(), choice = Promise.withResolvers<'silence'>(), silence = Promise.withResolvers<void>()
    let preparations = 0, decisions = 0
    const { f, config, directory, adapter } = await entryFixture('M2-authorized-silence', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      const texts = request.messages.filter(message => message.role === 'user').flatMap(message => message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
      const preparation = texts.findLast(text => text.includes('The following JSON array lists the target blocks'))
      if (preparation !== undefined) {
        if (++preparations !== 1) throw new LlmError('Actual background failure concurrent with authorized Decision', 'AUTH')
        const records = readPreparationHints(preparation).flatMap(target => summaryRecords(target.id, target.hash, 'Preserved actual evidence.', 'Evidence.', 0, target.source_units))
        return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
          { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
      }
      const instruction = texts.findLast(text => text.includes('Targets (locate each block by its number and hash):\n'))
      if (instruction === undefined) throw new Error('Authorized actual Decision lost its targets')
      decisions++
      // Stabilize the real reference set before final Decision evidence is measured.
      // Holding the later UI answer still puts actual silence after authorization.
      await errorEntered.promise
      const targets: { id: number; hash: string }[] = JSON.parse(instruction.split('Targets (locate each block by its number and hash):\n')[1]!)
      return decisionJsonChunks(targets.map(target => ({ ...target, representation: 'reduced' as const, rating: { retentionLevel: 2 as const } })),
        { inputTokens: 19, outputTokens: 13 })
    }, { upper: 100, lower: 0.9 })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-authorized-silence'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      choice.resolve('silence'); errorEntered.resolve(); settlementPermit.resolve()
      for (const close of [
        () => pending,
        () => disposal,
        () => writeFile(join(directory, 'actual-errors.json'), JSON.stringify(actualErrors, (_key, value) => value instanceof Error
            ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause, ...('errors' in value ? { errors: value.errors } : {}) } : value, 2)),
        stopActualError,
        stopSummary,
        stopError,
        stopCommit,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stopSummary = f.ctx.on('shutter/maintenance-settled', async (operation, success) => {
      if (operation.session !== handle.agent.session || !success) return
      if (operation.reference.kind === 'summary') summary.resolve()
      if (operation.reference.kind === 'decision') {
        // This public notification follows real d/authorization and both call bills. It
        // precedes the observer's return to Driver, rather than impersonating Driver.run.
        // The owned Coordinator/Driver case separately protects that exact actor wiring.
        decisionSettled.resolve(); await settlementPermit.promise
      }
    })
    const stopError = f.ctx.on('shutter/maintenance-error', request => {
      expect(request.reference?.kind).toBe('summary'); errorEntered.resolve(); return waitForExecution(choice.promise, request.signal)
    })
    const stopCommit = f.ctx.on('shutter/runtime-read-change', change => {
      if (change.kind === 'committed' && change.sessionId === handle.agent.id && change.change.kind === 'maintenance-instruction') silence.resolve()
    })
    const actualErrors: unknown[] = []
    const stopActualError = f.ctx.on('agent/error', ({ agent, error }) => { if (agent === handle.agent) actualErrors.push(error) })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let pending: Promise<void> | undefined
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('Prepare the first actual source.'))
      await waitForExecution(summary.promise, test.signal); await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('A second real large block remains pending preparation. '.repeat(8_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      for (let request = 0; request < 3 && decisions === 0; request++) {
        handle.agent.followup(user('Seal the second batch and decide on the first block in this request.'))
        pending = handle.agent.whenIdle()
        await Promise.race([decisionSettled.promise, pending])
        if (decisions === 0) await f.ctx.shutter.readOverview(handle.agent.id)
      }
      await Promise.race([Promise.all([errorEntered.promise, decisionSettled.promise]), pending!.then(() => { throw new Error('Authorized Decision settlement was not reached', { cause: actualErrors[0] }) })])
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Authorized silence lost its real root')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBeGreaterThan(0)
        const initial = db.prepare("SELECT inputTokens FROM local_measurements WHERE kind='context' AND activityId<(SELECT MIN(startActivityId) FROM summary_batches) ORDER BY activityId DESC LIMIT 1").get()!
        expect(Number(initial.inputTokens)).toBeGreaterThanOrEqual(64_000)
        expect(db.prepare('SELECT sealActivityId FROM blocks WHERE number=2').get()!.sealActivityId).not.toBeNull()
        const original = db.prepare('SELECT rawContextTokens-hiddenContextTokens AS volume FROM block_measurements WHERE blockNumber=2 AND ratingActivityId IS NULL ORDER BY activityId LIMIT 1').get()!
        expect(Number(original.volume)).toBeGreaterThanOrEqual(64_000)
      } finally { db.close() }
      choice.resolve('silence'); await waitForExecution(silence.promise, test.signal)
      expect((await f.ctx.shutter.readOverview(handle.agent.id)).maintenance.mode).toBe('silenced')
      const before = f.events.length
      settlementPermit.resolve(); await pending
      await f.settleForeground(handle.agent)
      const sql = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(sql.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0)
        expect(sql.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions').get())
          .toEqual({ beforeMeasurementActivityId: null, beforeAdoptionActivityId: null })
        expect(sql.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBeGreaterThan(0)
        expect(sql.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      } finally { sql.close() }
      expect(f.events.slice(before).filter(event => event.surfaceOp !== undefined && event.surfaceOp !== 'append')).toEqual([])
      expect(preparations).toBe(2); expect(decisions).toBe(1)
      handle.agent.followup(user('Ordinary work remains usable after silence without spending its pending authorization.'))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      expect(decisions).toBe(1); expect(preparations).toBe(2)
      await writeFile(join(directory, 'authorized-silence.json'), JSON.stringify({ preparations, decisions, events: f.events, requests: adapter.requests.length }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it.for([false, true])('rechecks a newly raised background error after a next step was already queued on the prior SSI lane (early scope close=%s)', { timeout: 90_000 }, async (earlyClose, test) => {
    const providerEntered = Promise.withResolvers<void>(), providerPermit = Promise.withResolvers<void>(), foregroundEntered = Promise.withResolvers<void>()
    const failedObserver = Promise.withResolvers<void>(), observerPermit = Promise.withResolvers<void>()
    const endEntered = Promise.withResolvers<void>(), endPermit = Promise.withResolvers<void>(), endCommitted = Promise.withResolvers<void>()
    const queuedStep = Promise.withResolvers<void>(), errorEntered = Promise.withResolvers<void>(), choice = Promise.withResolvers<'silence'>()
    let foreground = 0, captures = 0, measuring = false, heldEnd: number | undefined
    const { f, config, adapter, directory } = await entryFixture('M2-queued-step-error', earlyClose ? async () => {} : undefined, async request => {
      if (request.purpose === 'compaction') {
        if (earlyClose) {
          providerEntered.resolve(); await providerPermit.promise
          expect(request.signal?.aborted).toBe(true)
          return [] // Actual closing stops this issued call; finally still supplies its late usage.
        }
        throw new LlmError('Actual background AUTH before queued admission', 'AUTH')
      }
      if (++foreground === 2) { foregroundEntered.resolve(); await failedObserver.promise }
      return undefined
    }, undefined, 'actual-m2-queued-step-error')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-queued-step-error'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    let stopStep: (() => void) | undefined, stopSql: (() => void) | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      failedObserver.resolve(); providerPermit.resolve() // Both gates can hold an already issued adapter before its observer exists.
      observerPermit.resolve(); endPermit.resolve(); choice.resolve('silence')
      for (const close of [
        () => pending,
        () => disposal,
        stopCommit,
        stopError,
        stopSettled,
        () => f.dispose(),
        () => stopStep?.(),
        () => stopSql?.(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    let failureObserved = false
    const stopSettled = f.ctx.on('shutter/maintenance-settled', async (operation, success) => {
      if (operation.session === handle.agent.session && !success) { failureObserved = true; failedObserver.resolve(); await observerPermit.promise }
    })
    const stopError = f.ctx.on('shutter/maintenance-error', async request => {
      if (request.session !== handle.agent.session) throw new Error('Wrong actual model-error session')
      errorEntered.resolve(); return choice.promise
    })
    const stopCommit = f.ctx.on('shutter/runtime-read-change', change => {
      if (change.kind !== 'committed' || change.sessionId !== handle.agent.id || change.change.kind !== 'raw-event' || heldEnd === undefined) return
      const raw = f.events.find(event => event.seq === heldEnd)
      if (raw?.type === 'step/end' && raw.data.turn === 2) endCommitted.resolve()
    })
    let worker: Worker | undefined, installedPost: PropertyDescriptor | undefined
    let pending: Promise<void> | undefined
    let admissions = 0, queuedReturned = false
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      // The third real SDK pre-step has entered its original pipeline. Returning the
      // unmodified next Promise does not infer that its internal lane has been granted.
      stopStep = f.ctx.on('agent/pre-step', ({ agent }, next) => {
        const actual = next()
        if (agent === handle.agent && ++admissions === 2) {
          void actual.then(() => { queuedReturned = true }, () => { queuedReturned = true })
          queuedStep.resolve()
        }
        return actual
      }, { prepend: true })
      stopSql = f.sql.watch({ beforeSend(command, actualWorker) {
        if (worker === undefined) {
          worker = actualWorker
          installedPost = Object.getOwnPropertyDescriptor(worker, 'postMessage')
        } else if (worker !== actualWorker) throw new Error('Queued-step scope acquired more than one actual writer')
        if (measuring && command.kind === 'capture-context') captures++
        if (command.kind === 'accept-raw') {
          // Only select this test's real envelope. The unchanged Store ingress remains
          // responsible for authenticating the complete unknown event and accepting it.
          const event = command.input.event
          if (event !== null && typeof event === 'object' && 'type' in event && event.type === 'step/end'
            && 'data' in event && event.data !== null && typeof event.data === 'object'
            && 'turn' in event.data && event.data.turn === 2 && 'seq' in event && typeof event.seq === 'number') {
            heldEnd = event.seq; endEntered.resolve()
            return endPermit.promise
          }
        }
      } })
      handle.agent.followup(user('The current foreground finishes while the real failure observer is pending.'))
      if (earlyClose) {
        await waitForExecution(Promise.all([foregroundEntered.promise, providerEntered.promise]), test.signal)
        expect(failureObserved).toBe(false)
        expect(adapter.requests.filter(request => request.purpose === 'compaction')).toHaveLength(1)
        expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(2)
        expect(worker).toBeDefined()
        expect(installedPost).toMatchObject({ value: expect.any(Function) })
        expect(Object.getOwnPropertyDescriptor(worker!, 'postMessage')).toEqual(installedPost)
        const sent = adapter.requests.length, root = await readStorageRoot(config.storageRoot)
        if (root === undefined) throw new Error('Early scope cleanup lost its actual root')
        const closing = cleanup()
        expect(cleanup()).toBe(closing)
        await closing
        expect(worker!.threadId).toBe(-1)
        expect(Object.getOwnPropertyDescriptor(worker!, 'postMessage')).toBeUndefined()
        expect(() => handle.agent.followup(user('A closed test cannot enqueue another model call.'))).toThrow('Runtime test scope is closing')
        expect(adapter.requests).toHaveLength(sent)
        const paths = sessionPaths(root, handle.agent.id), guard = await tryAcquireTargetGuard(paths, true)
        if (guard === undefined) throw new Error('Actually closed queued-step scope retained its target guard')
        await guard.release()
        const db = new DatabaseSync(paths.databasePath, { readOnly: true })
        try {
          expect(db.prepare('SELECT COUNT(*) n FROM maintenance_instructions').get()!.n).toBe(0)
          expect(db.prepare('SELECT COUNT(*) n FROM maintenance_calls WHERE endActivityId IS NULL').get()!.n).toBe(0)
          expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests WHERE endActivityId IS NULL').get()!.n).toBe(0)
          const call = db.prepare('SELECT startActivityId,endActivityId,endKind,endPullObserved FROM maintenance_calls').get()!
          // The original SDK reports its non-Error disposal reason as UNKNOWN. It is
          // a real public error; later caller cancellation cannot relabel it ABORTED.
          expect(call).toMatchObject({ endKind: 'error', endPullObserved: 1 })
          expect(db.prepare("SELECT json_extract(streamOutcomeJson,'$.error.code') code FROM maintenance_responses WHERE endActivityId=?").get(call.endActivityId!)!.code).toBe('UNKNOWN')
          expect(db.prepare('SELECT COUNT(*) n FROM maintenance_input_parts WHERE callStartActivityId=?').get(call.startActivityId!)!.n).toBeGreaterThan(0)
          expect(db.prepare('SELECT referenceStatus,referenceInputHash,sharedPrefixTokens FROM call_cache_inputs WHERE callStartActivityId=?').get(call.startActivityId!))
            .toMatchObject({ referenceStatus: 'observed', referenceInputHash: expect.any(String), sharedPrefixTokens: expect.any(Number) })
          // Binding closing prohibits a new local Native operation. Its exact pending
          // calculator remains recoverable; late independent provider evidence is accepted now.
          expect(db.prepare('SELECT callStartActivityId,calculator FROM pending_call_calculations').all())
            .toEqual([{ callStartActivityId: call.startActivityId, calculator: 'local' }])
          const price = db.prepare('SELECT activityId FROM price_adoptions').get()!
          const bills = db.prepare('SELECT dependsOnActivityId,priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements ORDER BY activityId').all()
          expect(bills).toHaveLength(3)
          const known = bills.filter(bill => bill.uncachedInput !== null)
          expect(known).toHaveLength(2)
          for (const bill of known) expect(bill).toMatchObject({ priceActivityId: price.activityId, tierOrdinal: 0,
            uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2 })
          expect(bills.filter(bill => bill.uncachedInput === null)).toEqual([expect.objectContaining({
            priceActivityId: price.activityId, tierOrdinal: null,
            uncachedInput: null, cacheRead: null, cacheWrite: null, output: null,
          })])
          expect(bills).toContainEqual(expect.objectContaining({ dependsOnActivityId: call.endActivityId }))
          expect(db.prepare('SELECT COUNT(*) n FROM summary_batches WHERE endActivityId IS NOT NULL').get()!.n).toBe(0)
        } finally { db.close() }
        await writeFile(join(directory, 'early-scope-actual-closed.json'), JSON.stringify({ sent, requestsAfterExit: adapter.requests.length,
          failureObservedBeforeClose: false, failureObservedAfterExit: failureObserved, events: f.events }, null, 2))
        return
      }
      await waitForExecution(endEntered.promise, test.signal); await handle.agent.whenIdle()
      await writeFile(join(directory, 'M2-lane-observer-identity.json'), JSON.stringify({ admissions, heldEnd }, null, 2))
      expect(admissions).toBe(1)
      handle.agent.followup(user('This pre-step queues on the real previous SSI terminal acceptance.'))
      pending = handle.agent.whenIdle()
      await waitForExecution(queuedStep.promise, test.signal)
      expect(queuedReturned).toBe(false)
      observerPermit.resolve(); await waitForExecution(errorEntered.promise, test.signal)
      measuring = true; endPermit.resolve()
      await waitForExecution(endCommitted.promise, test.signal)
      // A real worker commit and the following event-loop turn settle all its Promise
      // continuations. Passing the lane would already issue prepareBoundary's first SQL IO;
      // its later Native/network timing cannot hide that admission.
      await nextTurn()
      await f.ctx.shutter.readOverview(handle.agent.id) // Flush genuine preceding ordinary intake tickets too.
      await writeFile(join(directory, 'M2-queued-lane-gate.json'), JSON.stringify({ captures, foreground, heldEnd, requests: adapter.requests.length }, null, 2))
      expect(captures).toBe(0)
      expect(queuedReturned).toBe(false)
      expect(foreground).toBe(2)
      choice.resolve('silence'); await pending
      expect(foreground).toBe(3)
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  })

  it('keeps the failed task recovery gate through the real retry call, complete Summary and lexical source consumer exit', async (test) => {
    const retryEntered = Promise.withResolvers<void>(), retryPermit = Promise.withResolvers<void>()
    const committed = Promise.withResolvers<void>(), consumerPermit = Promise.withResolvers<void>()
    let attempts = 0, errors = 0
    const { f, config, directory, adapter } = await entryFixture('M2-summary-retry', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      if (++attempts === 1) throw new LlmError('Actual first preparation failed', 'AUTH')
      retryEntered.resolve(); await retryPermit.promise
      const instruction = request.messages.findLast(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks')))
      if (instruction === undefined) throw new Error('Retry lost the original preparation source index')
      const records = readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join(''))
        .flatMap(target => summaryRecords(target.id, target.hash, 'Actually accepted retry detail', 'Actually accepted retry memory', 0, target.source_units))
      return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
        { type: 'usage', usage: { inputTokens: 23, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-summary-retry'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      retryPermit.resolve(); consumerPermit.resolve()
      for (const close of [
        () => queued,
        () => disposal,
        stopError,
        stopSettled,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stopError = f.ctx.on('shutter/maintenance-error', async request => {
      expect(request.reference?.kind).toBe('summary'); errors++
      return 'retry' as const
    })
    const stopSettled = f.ctx.on('shutter/maintenance-settled', async (operation, success) => {
      if (operation.session === handle.agent.session && success) { committed.resolve(); await consumerPermit.promise }
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let queued: Promise<void> | undefined
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('This admitted foreground continues independently from the retry.'))
      await waitForExecution(retryEntered.promise, test.signal); await handle.agent.whenIdle()
      handle.agent.followup(user('The next foreground must wait for the entire real retry actual.'))
      queued = handle.agent.whenIdle()
      let entered = false; void queued.then(() => { entered = true })
      await f.ctx.shutter.readOverview(handle.agent.id)
      expect(entered).toBe(false); expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(2)
      retryPermit.resolve(); await waitForExecution(committed.promise, test.signal)
      const accepted = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(accepted.statistics.summarizedBlocks).toBe(1)
      // C is committed, but the real observeMaintenance consumer is still executing inside
      // withApplicationSource. Neither C nor its UI event substitutes for that actual exit.
      expect(entered).toBe(false); expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(2)
      consumerPermit.resolve(); await queued
      // SDK idle does not imply raw/end and independent calculations have committed.
      const finished = await f.settleForeground(handle.agent)
      expect(finished.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 3, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(3)
      expect(attempts).toBe(2); expect(errors).toBe(1)
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Real managed root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        const tasks = db.prepare('SELECT sourceEndActivityId,basisActivityId,instructionPayloadId,endActivityId FROM summary_batches ORDER BY startActivityId').all()
        expect(tasks).toHaveLength(2)
        expect(tasks[0]!.endActivityId).toBeNull(); expect(tasks[1]!.endActivityId).not.toBeNull()
        expect(tasks[1]).toMatchObject({ sourceEndActivityId: tasks[0]!.sourceEndActivityId, basisActivityId: tasks[0]!.basisActivityId,
          instructionPayloadId: tasks[0]!.instructionPayloadId })
        expect(db.prepare('SELECT COUNT(*) n FROM maintenance_instructions').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      } finally { db.close() }
      await writeFile(join(directory, 'M2-retry-actual-gate.json'), JSON.stringify({ attempts, errors, accepted, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('does not retire the precheck ticket or Binding when hot unload cancels before cold data-ready', async (test) => {
    const { f, config, directory, notices, adapter } = await entryFixture('M2-cold-cancel')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-cold-cancel'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      permit.resolve()
      for (const close of [
        () => unload,
        () => disposal,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), withdrawn = Promise.withResolvers<void>()
    let unload: Promise<void> | undefined
    try {
      handle.agent.followup(user('Original source retained until the selected public read really returns. '.repeat(12_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      const owner = findStorageOwnerForAgent(handle.agent), root = await readStorageRoot(config.storageRoot)
      if (owner === undefined || root === undefined) throw new Error('Real managed source lost its Owner/root')
      const paths = sessionPaths(root, handle.agent.id), originalOpen = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const reader = await originalOpen(...args)
        if (args[1] === 'read') {
          const read = reader.read.bind(reader)
          vi.spyOn(reader, 'read').mockImplementation(async (...readArgs) => {
            const value = await read(...readArgs)
            entered.resolve(); await permit.promise
            return value
          })
        }
        return reader
      })
      const stop = f.ctx.on('shutter/runtime-read-change', change => {
        if (change.kind === 'withdrawn' && change.sessionId === handle.agent.id) withdrawn.resolve()
      })
      handle.agent.followup(user('This precheck is canceled while its selected real public read is still pending.'))
      await waitForExecution(entered.promise, test.signal)
      const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')!
      unload = (async () => { await entry.update({ disabled: true }); await f.ctx.loader.await() })()
      await waitForExecution(withdrawn.promise, test.signal)
      const draining = owner.bindingDrain
      if (draining === undefined) throw new Error('Actual unload did not begin its Binding drain')
      let released = false, unloaded = false
      void draining.then(() => { released = true }); void unload.then(() => { unloaded = true })
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(released).toBe(false); expect(unloaded).toBe(false)
      expect(open).toHaveBeenCalledTimes(1); expect(adapter.requests).toHaveLength(1)
      permit.resolve(); await unload; await handle.agent.whenIdle(); await stop()
      const closure = await draining
      expect(closure.release).toBe('released')
      open.mockRestore()
      // The first raw sample now needs the cold read before generation. Unloading
      // here cancels the precheck, so no second response can be attributed to it.
      expect(adapter.requests).toHaveLength(1)
      expect(f.events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
      // Produce the unassociated settlement explicitly while Shutter is unloaded.
      handle.agent.followup(user('Continue with the host while Shutter is unloaded.'))
      await handle.agent.whenIdle()
      expect(adapter.requests).toHaveLength(2)
      await entry.update({ disabled: false }); await f.ctx.loader.await()
      const reopened = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(reopened.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, unassociatedSettlements: 1 }))
      expect(notices.filter(change => change.kind === 'published')).toHaveLength(2)
      await writeFile(join(directory, 'M2-cold-cancel.json'), JSON.stringify({ release: closure.release, errorCount: closure.errors.length, reopened, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('joins both precheck sides when the selected cold public-open throws synchronously', async (test) => {
    const { f, config, adapter, directory } = await entryFixture('M2-cold-open-failure')
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-cold-open-failure'), agentOptions: route })
    const failure = new Error('Actual selected cold public-open failed'), errors: unknown[] = []
    const stop = f.ctx.on('agent/error', ({ agent, error }) => { if (agent === handle.agent) errors.push(error) })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    try {
      handle.agent.followup(user('Immutable original input for an interrupted selected cold reading. '.repeat(12_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      const owner = findStorageOwnerForAgent(handle.agent)
      if (owner === undefined) throw new Error('Public managed entry lost its actual Owner')
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(() => { throw failure })
      handle.agent.followup(user('The selected precheck must fail before another model call.'))
      await handle.agent.whenIdle()
      const closure = await owner.bindingDrain
      expect(closure?.release).toBe('released') // No public handle was acquired in this failure.
      expect(open).toHaveBeenCalledTimes(1); expect(adapter.requests).toHaveLength(1)
      expect(errors).toContain(failure)
      await expect(f.ctx.shutter.readOverview(handle.agent.id)).rejects.toBeDefined()
      open.mockRestore()
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Real managed root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM summary_batches').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM block_measurements').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1)
      } finally { db.close() }
      await writeFile(join(directory, 'M2-cold-open-failure.json'), JSON.stringify({ release: closure?.release, errorCount: errors.length, eventCount: f.events.length }))
    } finally { vi.restoreAllMocks(); await stop(); await handle.dispose(); await f.dispose() }
  }, 90_000)

  it('reports a real background model failure immediately, waits before the next foreground lane and commits silence before allowing it', async (test) => {
    const model = new LlmError('Actual background authentication failure', 'AUTH')
    const failed = Promise.withResolvers<void>(), choice = Promise.withResolvers<'silence'>()
    const { f, config, directory, adapter } = await entryFixture('M2-summary-silence', undefined, async request => {
      if (request.purpose === 'compaction') throw model
      return undefined
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-summary-silence'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      choice.resolve('silence')
      for (const close of [
        () => queued,
        () => disposal,
        stop,
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    let errorTask: ReturnType<typeof activityId> | undefined, errorCount = 0
    let observed: { readonly cause: unknown; readonly session: Session; readonly reference: unknown } | undefined
    const stop = f.ctx.on('shutter/maintenance-error', async request => {
      observed = request
      await writeFile(join(directory, 'M2-error-entered.json'), JSON.stringify({ reference: request.reference,
        name: request.cause instanceof Error ? request.cause.name : null, message: String(request.cause), sameObject: request.cause === model }, null, 2))
      errorTask = request.reference!.taskStartActivityId; errorCount++; failed.resolve()
      return choice.promise
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    let queued: Promise<void> | undefined
    try {
      handle.agent.followup(user('Actual immutable source before a real model failure. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      handle.agent.followup(user('This already admitted foreground may finish while the background error is displayed.'))
      await waitForExecution(failed.promise, test.signal)
      expect(observed?.session).toBe(handle.agent.session)
      // SDK's ordinary public error chunk is a serialized provider failure. Sender's sole
      // reader restores its LlmError; this is not a thrown-next identity/cleanup-B test.
      expect(observed?.cause).toBeInstanceOf(LlmError)
      expect(observed?.cause).toMatchObject({ message: model.message, failure: model.failure })
      await writeFile(join(directory, 'M2-error-waiting-foreground.json'), JSON.stringify({ foreground: adapter.requests.filter(request => request.purpose !== 'compaction').length }))
      await handle.agent.whenIdle()
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(2)
      const published = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(published.maintenance.mode).toBe('normal')
      handle.agent.followup(user('Queued after the visible error must wait before entering the foreground lane.'))
      queued = handle.agent.whenIdle()
      let settled = false; void queued.then(() => { settled = true })
      await f.ctx.shutter.readOverview(handle.agent.id)
      expect(settled).toBe(false)
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(2)
      choice.resolve('silence'); await queued
      const after = await f.settleForeground(handle.agent)
      expect(after.maintenance).toMatchObject({ mode: 'silenced', instruction: { kind: 'silence', referenceTaskStartActivityId: errorTask } })
      expect(errorCount).toBe(1)
      expect(adapter.requests.filter(request => request.purpose !== 'compaction')).toHaveLength(3)
      expect(adapter.requests.filter(request => request.purpose === 'compaction')).toHaveLength(1)
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Real managed root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM maintenance_instructions').get()!.n).toBe(1)
        expect(db.prepare('SELECT COUNT(*) n FROM summary_batches WHERE endActivityId IS NOT NULL').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
      await writeFile(join(directory, 'M2-summary-silence.json'), JSON.stringify({ errorTask, published, after, events: f.events }, null, 2))
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)

  it('shares the first raw sample source with the initial Summary while foreground continues', async (test) => {
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), completed = Promise.withResolvers<void>()
    const { f, directory, adapter, config } = await entryFixture('M2-first-summary', undefined, async request => {
      if (request.purpose !== 'compaction') return undefined
      entered.resolve(); await permit.promise
      const instruction = request.messages.findLast(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks')))
      if (instruction === undefined) throw new Error('Real preparation request lost its protocol source index')
      const hints = readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join(''))
      const records = hints.flatMap(target => summaryRecords(target.id, target.hash, `Accepted identical summary ${target.id}`,
        `Accepted identical summary ${target.id}`, 0, target.source_units))
      return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
        { type: 'usage', usage: { inputTokens: 21, outputTokens: 13, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
    })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-m2-first-summary'), agentOptions: route })
    // This case owns its actual cleanup once; both finally and Vitest's timeout hook join it.
    let stopping = false, cleanupActual: Promise<void> | undefined, primary: { readonly cause: unknown } | undefined
    let stopReadScope: (() => void) | undefined
    const cleanup = (): Promise<void> => cleanupActual ??= (async () => {
      stopping = true
      const errors = new Set<unknown>()
      const disposal = handle.dispose()
      void disposal.catch(() => undefined) // Observe the original actual until its explicit join below.
      permit.resolve()
      for (const close of [
        () => disposal,
        stop,
        () => stopReadScope?.(),
        () => f.dispose(),
      ]) {
        try { await close() } catch (cause: unknown) { errors.add(cause) }
      }
      // A rejected resource close is not an exit proof; keep its original failure and spies.
      if (errors.size === 0) vi.restoreAllMocks()
      if (errors.size !== 0) {
        if (primary !== undefined) errors.add(primary.cause)
        if (errors.size === 1) throw [...errors][0]
        throw new AggregateError([...errors], 'Runtime case and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
      }
    })()
    test.onTestFinished(cleanup, 90_000)
    const stop = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (operation.session === handle.agent.session && success) completed.resolve()
    })
    const user = (text: string) => {
      test.signal.throwIfAborted()
      if (stopping) throw new Error('Runtime test scope is closing')
      return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    }
    try {
      handle.agent.followup(user('Immutable original evidence for context maintenance. '.repeat(9_000)))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      const meter = f.nativeOwners.find(owner => owner.kind === 'meter')
      if (meter?.kind !== 'meter') throw new Error('Actual Summary source lost its Native owner')
      const inspect = vi.spyOn(meter.owner, 'inspect')
      let summarySelected = false
      const sourceReads: boolean[] = []
      stopReadScope = f.ctx.on('shutter/runtime-read-change', notice => {
        if (notice.kind === 'committed' && notice.sessionId === handle.agent.id
          && notice.change.kind === 'summary-batch-start') summarySelected = true
      })
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation((...args) => {
        if (args[1] === 'read') sourceReads.push(summarySelected)
        return open(...args)
      })
      const nextInput = 'Foreground is allowed while that original sealed block is prepared.'
      handle.agent.followup(user(nextInput))
      // Agent idle is only the foreground boundary. The independently owned background
      // may still be rebuilding/encoding its real source before the lower adapter starts.
      await waitForExecution(entered.promise, test.signal); await handle.agent.whenIdle()
      // Join only this real foreground's facts; the Summary's public adapter gate
      // remains held and its open call must stay observable through the same reader.
      const during = await f.settleForeground(handle.agent)
      expect(during.statistics.sealedBlocks).toBe(1); expect(during.statistics.summarizedBlocks).toBe(0)
      expect(during.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
      expect(during.counts).toContainEqual(expect.objectContaining({ purpose: 'summary', calls: 1, openCalls: 1 }))
      // The precheck and Summary share exactly one source read. Actual foreground
      // comparison may repeat if the live Summary becomes a new cache/hot reference.
      const foregroundInputs = inspect.mock.calls.flatMap(([request]) => request.inputs.flatMap(input => {
        if (input.id !== 'I') return []
        if (input.context === undefined) throw new Error('Actual call I lost its original Native context')
        return JSON.stringify(input.context.messages).includes(nextInput) ? [input.context] : []
      }))
      expect(foregroundInputs.length).toBeGreaterThan(0)
      expect(sourceReads.filter(selected => !selected)).toHaveLength(1)
      expect(sourceReads.filter(selected => selected)).toHaveLength(foregroundInputs.length)
      const sent = adapter.requests.filter(request => request.purpose !== 'compaction')[1]!
      for (const input of foregroundInputs) expect(input.messages).toEqual(sent.messages)
      await writeFile(join(directory, 'M2-source-read-budget.json'), JSON.stringify({
        precheckSourceReads: sourceReads.filter(selected => !selected).length,
        callReferenceReads: sourceReads.filter(selected => selected).length,
        foregroundComparisons: foregroundInputs.length,
      }, null, 2))
      const root = await readStorageRoot(config.storageRoot)
      if (root === undefined) throw new Error('Real managed root disappeared')
      const db = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, { readOnly: true })
      let firstSample
      try {
        const first = db.prepare('SELECT volumeMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=1').get()!
        firstSample = first.volumeMeasurementActivityId
        expect(firstSample).toEqual(expect.any(Number))
        expect(first.unpreparedMeasurementActivityId).toBeNull()
        expect(during.statistics.unpreparedWaitingTokens).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM summary_batches').get()!.n).toBe(1)
        expect(db.prepare('SELECT COUNT(*) n FROM summary_targets').get()!.n).toBe(1)
      } finally { db.close() }
      permit.resolve(); await waitForExecution(completed.promise, test.signal)
      const after = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(after.statistics.summarizedBlocks).toBe(1)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'summary', calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      const blocks = await f.ctx.shutter.readBlocks(handle.agent.id, { afterNumber: null, limit: 10 })
      expect(blocks.blocks[0]!.representation).toBe('raw')
      expect(blocks.blocks[0]!.rating?.retentionLevel).toBe(0)
      expect(blocks.blocks[0]!.volumeMeasurementActivityId).toBeNull()
      expect(blocks.blocks[0]!.sample).toMatchObject({activityId:firstSample, reducedContextTokens:null, minimalContextTokens:null})
      expect(blocks.blocks[0]!.summary!.reducedPayloadId).toBe(blocks.blocks[0]!.summary!.minimalPayloadId)
      handle.agent.followup(user('Measure the actually accepted identical reduced/minimal texts on this next input.'))
      await handle.agent.whenIdle()
      const sampled = await f.settleForeground(handle.agent)
      expect(sampled.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 3, openCalls: 0 }))
      const measured = await f.ctx.shutter.readBlocks(handle.agent.id, { afterNumber: null, limit: 10 })
      expect(measured.blocks[0]!.sample!.ratingActivityId).toBe(measured.blocks[0]!.summary!.completionActivityId)
      expect(measured.blocks[0]!.sample!.reducedContextTokens).not.toBeNull()
      expect(measured.blocks[0]!.sample!.minimalContextTokens).not.toBeNull()
      await writeFile(join(directory, 'M2-background-summary.json'), JSON.stringify({ during, after, blocks,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request), events: f.events }, null, 2))
      const requestsAtExit = adapter.requests.length, firstCleanup = cleanup()
      expect(cleanup()).toBe(firstCleanup)
      await firstCleanup
      expect(() => handle.agent.followup(user('A retired test cannot issue another real request.'))).toThrow('Runtime test scope is closing')
      expect(adapter.requests).toHaveLength(requestsAtExit)
      const released = await tryAcquireTargetGuard(sessionPaths(root, handle.agent.id), true)
      if (released === undefined) throw new Error('Actual cleanup lost its existing target guard')
      await released.release()
    } catch (cause: unknown) { primary = { cause }; throw cause }
    finally { await cleanup() }
  }, 90_000)
})
