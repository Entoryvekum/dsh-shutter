import { fixtureDirectory } from './fixture-directory.js'
import { DatabaseSync } from 'node:sqlite'
import { appendFileSync } from 'node:fs'
import fsp, { copyFile, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import workerThreads from 'node:worker_threads'
import type { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createSystemMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ShutterStartup } from '../src/runtime/startup.js'
import type { Binding } from '../src/storage/core/owner.js'
import type { SessionStore as SessionStoreType } from '../src/storage/session-store.js'
import { CONTEXT_METER_SIGNATURE } from '../src/measurement/context-meter.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../src/storage/core/fault-retention.js'
import type { FileResource } from '../src/storage/core/file-resource.js'
import { rawCut } from '../src/storage/primitives.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import type { CallReferenceCapture } from '../src/storage/accounting/call-types.js'
import type { StoreResponse } from "../src/storage/core/command-protocol.js"
import { waitForExecution } from '../src/runtime/execution.js'
import { createStartupTestContext } from './startup-context.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'
import { summaryRecords } from './preparation-record-fixture.js'
import { readPreparationHints } from './preparation-hints.js'
import { observeRealConstructor, hookInstanceMethod } from './storage/fixtures/real-resource-hooks.mjs'
import type { NativeInstanceHook } from './storage/fixtures/real-resource-hooks.mjs'
import { ownConstructionWire } from './storage/fixtures/construction-process-ownership.js'
import type { SessionPaths } from '../src/storage/core/store-types.js'

// The actual worker is a built sibling of this production factory; source transformation
// cannot synthesize its worker.js URL. Use the same built layout as the real Loader.
const { openTargetConstruction, prepareTargetConstruction } = await import(new URL('../dist/storage/target-construction.js', import.meta.url).href) as typeof import('../src/storage/target-construction.js')
const { syncConstructedSessionTarget } = await import(new URL('../dist/storage/core/files.js', import.meta.url).href) as typeof import('../src/storage/core/files.js')
const { claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')

const route = { provider: 'actual-m3', model: 'fixed' }
// Resolve the real Loader's live Native binding before its first bootstrap in this file.
// Only the one timing-sensitive fixture below installs an instance observation.
let observeNative: ((event: NativeOwnerConstruction) => void) | undefined
const nativeObservation = observeLoaderNativeOwners(event => observeNative?.(event))
afterAll(() => nativeObservation.restore())
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports() })
class ForkAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
  }
  readonly requests: GenerateOptions[] = []
  constructor(private readonly response?: (request: GenerateOptions) => Promise<readonly StreamChunk[] | undefined>) { super() }
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    if (this.response !== undefined) {
      const scripted = await this.response(request)
      if (scripted !== undefined) { for (const chunk of scripted) yield chunk; return }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'actual fork answer' } }
    yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
async function fixture(name: string, response?: (request: GenerateOptions) => Promise<readonly StreamChunk[] | undefined>, preEnrollmentSystem = false,
  onParentSqlWorker?: (worker: Worker) => void) {
  const directory = await mkdtemp(join(fixtureDirectory, name + '-'))
  const config = { storageRoot: join(directory, 'shutter'), persistenceRoot: join(directory, 'sessions'), ui: false,
    rolloverPrices: { models: { fixed: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } },
      ...(preEnrollmentSystem ? { providers: { 'actual-child-provider': { fixed: { fixedCost: 5,
        tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.4, missPrice: 0.5, outputPrice: 0.6 }] } } } } : {}) } }
  await writeFile(join(directory, 'configuration.json'), JSON.stringify({ config, node: process.version, execPath: process.execPath, route }, null, 2))
  const f = await createStartupTestContext(true, config), adapter = new ForkAdapter(response)
  f.ctx.llm.registerAdapter(preEnrollmentSystem ? [route.provider, 'actual-child-provider'] : [route.provider], adapter)
  const caller = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
  await caller.await()
  const parentId = SessionId('parent-' + name), checkpoints: number[] = [], flush = f.ctx.sessions.flush
  vi.spyOn(f.ctx.sessions, 'flush').mockImplementation(async function (this: typeof f.ctx.sessions, session) {
    const participated = await Reflect.apply(flush, this, [session])
    if (participated && session.id === parentId) checkpoints.push(Number(session.seq))
    return participated
  })
  const observedWorkers: Worker[] = []
  const failedWires: { wire: ReturnType<typeof ownConstructionWire>; actual: ReturnType<ReturnType<typeof ownConstructionWire>['close']>; paths: SessionPaths; primary: unknown }[] = []
  if (onParentSqlWorker !== undefined) {
    const Actual = workerThreads.Worker, exits: Promise<void>[] = [], dispose = f.dispose.bind(f)
    const observed = observeRealConstructor(Actual, (worker, [url, options]) => {
      observedWorkers.push(worker) // Own every actual instance before installing any local method hook.
      exits.push(new Promise(resolve => worker.once('exit', () => resolve())))
      if (String(url) === new URL('../dist/storage/worker.js', import.meta.url).href && options?.workerData?.role === 'read-write'
        && options.workerData.paths.canonicalRoot === config.storageRoot && options.workerData.paths.sessionId === 'parent-' + name) {
        try { onParentSqlWorker(worker) }
        catch (primary) {
          // The original constructor expression has not returned to SessionReader. This
          // existing wire owner alone must send close and join its genuine ACK + exit.
          const wire = ownConstructionWire(worker), actual = wire.close()
          failedWires.push({ wire, actual, paths: options.workerData.paths, primary }); void actual.catch(() => undefined)
          throw primary
        }
      }
    })
    workerThreads.Worker = observed; syncBuiltinESMExports()
    // Only this isolated spec's existing fixture owns this temporary constructor export.
    // Actual host disposal and every acquired thread exit precede restoring the binding.
    let disposing: Promise<void> | undefined
    f.dispose = () => disposing ??= (async () => {
      let failure: { cause: unknown } | undefined
      try { await dispose() } catch (cause) { failure = { cause } }
      const cleanup: unknown[] = []
      for (const failed of failedWires) {
        let proof: Awaited<typeof failed.actual> | undefined
        try { proof = await failed.actual; cleanup.push(...proof.errors.filter(cause => !Object.is(cause, failed.primary))) }
        catch (cause) { cleanup.push(cause) }
        if (proof?.released !== true) {
          if (proof !== undefined) cleanup.push(new Error('Unreturned parent Worker release was not proven'))
          getStorageFaultRetention().retain({ identity: failed.wire, paths: failed.paths,
            source: 'file-operation', outcome: 'unproven', resources: [failed.wire, failed.wire.worker, failed.actual], errors: [failed.primary, ...cleanup] })
        }
      }
      await Promise.all(exits)
      if (workerThreads.Worker !== observed) {
        const cleanup = new Error('Another fixture owns the actual fork Worker constructor')
        throw failure === undefined ? cleanup : new AggregateError([failure.cause, cleanup], 'Fork fixture cleanup failed', { cause: failure.cause })
      }
      workerThreads.Worker = Actual; syncBuiltinESMExports()
      if (cleanup.length !== 0) throw new AggregateError([...(failure === undefined ? [] : [failure.cause]), ...cleanup], 'Actual parent Worker cleanup failed', { cause: failure === undefined ? cleanup[0] : failure.cause })
      if (failure !== undefined) throw failure.cause
    })()
  }
  let parent: Awaited<ReturnType<typeof f.ctx.agents.create>>
  try { parent = await f.ctx.agents.create({ sessionId: parentId, agentOptions: route }) }
  catch (cause) {
    try { await f.dispose() }
    catch (cleanup) { throw new AggregateError([cause, cleanup], 'Actual parent creation and host cleanup failed', { cause }) }
    throw cause
  }
  try {
    const trace = (value: unknown) => { if (preEnrollmentSystem) appendFileSync(join(directory, 'pre-enrollment-flow.jsonl'), JSON.stringify(value) + '\n') }
    let earlyMessage: SessionEvent | undefined
    const readEntered = Promise.withResolvers<void>(), metadataAdded = Promise.withResolvers<void>()
    const originalOpen = f.ctx.sessionPersistence.open
    let paused = false
    const reading = preEnrollmentSystem ? vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async function (this: typeof f.ctx.sessionPersistence, ...input) {
      const handle = await Reflect.apply(originalOpen, this, input)
      if (input[0] === parentId && input[1] === 'read' && !paused) {
        paused = true
        const read = handle.read.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); trace({ kind: 'read-held', count: result.events.length }); readEntered.resolve(); await metadataAdded.promise; trace({ kind: 'read-returned' }); return result }
      }
      return handle
    }) : undefined
    const published = Promise.withResolvers<void>()
    void published.promise.catch(() => undefined)
    const stopPublished = preEnrollmentSystem ? f.ctx.on('shutter/runtime-read-change', notice => {
      trace({ kind: 'notice', sessionId: notice.sessionId, notice: notice.kind })
      if (notice.sessionId === parentId && notice.kind === 'published') published.resolve()
    }) : undefined
    const stopFailed = preEnrollmentSystem ? f.ctx.on('shutter/maintenance-state-changed', session => {
      if (session === parent.agent.session) {
        const status = (f.ctx.get('shutter') as ShutterStartup).readExecutionStatus(session)
        if (status?.failure !== undefined && status.failure !== null) published.reject(status.failure.cause)
      }
    }) : undefined
    const stopStep = preEnrollmentSystem ? f.ctx.on('agent/pre-step', async ({ agent }, next) => {
      trace({ kind: 'pre-step', id: agent.id, sameAgent: agent === parent.agent })
      if (agent === parent.agent && earlyMessage === undefined) {
        await readEntered.promise
        // A legal first-step consumer supplies an empty model input. Actual step/start
        // remains the SDK's action; no synthetic turn/step/LOOP marker is introduced.
        return { kind: 'enter', messages: [createUserMessage({ source: { kind: 'user' }, content: [] })] }
      }
      return next()
    }, { prepend: true }) : undefined
    const stopMetadata = preEnrollmentSystem ? f.ctx.on('session/event', (session, event) => {
      trace({ kind: 'event', id: session.id, type: event.type, seq: event.seq, sameSession: session === parent.agent.session })
      if (session === parent.agent.session && event.type === 'step/start' && earlyMessage === undefined) {
        // The Session rejects reentrant append during publication. A microtask runs
        // after that real append returns, while the request waiter keeps this step open.
        void Promise.resolve().then(() => {
          earlyMessage = session.append('system/message', { turn: event.data.turn, step: event.data.step,
            message: createSystemMessage('Actual public system metadata before this parent first managed input') }, { surfaceOp: 'append' })
          // T includes local activities before the next excluded raw. A second genuine
          // message makes the selected first message's exclusion boundary precede e/p.
          session.append('system/message', { turn: event.data.turn, step: event.data.step,
            message: createSystemMessage('Actual next system metadata outside the earlier selected child prefix') }, { surfaceOp: 'append' })
          metadataAdded.resolve()
        }).catch(cause => { trace({ kind: 'metadata-failed', error: cause instanceof Error ? cause.stack : String(cause) }); metadataAdded.resolve(); published.reject(cause) })
      }
    }) : undefined
    const stopRequest = preEnrollmentSystem ? f.ctx.on('agent/request', async ({ agent, signal }, next) => {
      trace({ kind: 'request', id: agent.id, sameAgent: agent === parent.agent })
      if (agent !== parent.agent) return next()
      await waitForExecution(published.promise, signal)
      agent.cancel({ kind: 'user' }) // Real cancellation ends the still-unissued first request.
      signal.throwIfAborted()
      throw new Error('Real SDK request actor did not stop after its Agent.cancel')
    }, { prepend: true }) : undefined
    let message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual parent prefix ' + name }] })
    try {
      parent.agent.followup(message); await parent.agent.whenIdle()
      if (preEnrollmentSystem) expect(adapter.requests).toEqual([])
    } finally {
      metadataAdded.resolve()
      await stopRequest?.(); await stopMetadata?.(); await stopStep?.(); await stopPublished?.(); await stopFailed?.()
      reading?.mockRestore()
    }
    if (preEnrollmentSystem) {
      message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual first sent parent input ' + name }] })
      parent.agent.followup(message); await parent.agent.whenIdle()
    }
    await f.ctx.shutter.readOverview(parent.agent.id) // Preserve the precise failed-publication diagnostic.
    await f.settleForeground(parent.agent)
    const selected = f.events.find(event => event.type === 'user/message' && event.data.id === message.id)
    if (selected === undefined) throw new Error('Real parent lost its selected public message')
    const root = await readStorageRoot(config.storageRoot)
    if (root === undefined) throw new Error('Real parent failed to initialize management files')
    return { f, adapter, parent, selected, root, directory, config, caller, checkpoints, earlyMessage, observedWorkers }
  } catch (cause) {
    const actual = f.ctx.get('shutter') as ShutterStartup | undefined, status = actual?.readExecutionStatus(parent.agent.session)
    const errors: unknown[] = []
    // Startup contains initialization failure for this still-live Agent. Check the
    // original A's exact identity while preserving the actual public not-ready error.
    const installation = failedWires[0]
    if (installation !== undefined && !Object.is(status?.failure?.cause, installation.primary)) errors.push(new Error('Startup lost the exact observer installation failure'))
    try {
      await writeFile(join(directory, 'parent-setup-failed.json'), JSON.stringify({ events: f.events,
        failure: status?.failure?.cause instanceof Error ? status.failure.cause.stack : String(status?.failure?.cause),
        admission: actual?.readAdmissionStatus(parent.agent.session), original: cause instanceof Error ? cause.stack : String(cause) }, null, 2))
    } catch (diagnostic) { errors.push(diagnostic) }
    const cleanup = await Promise.allSettled([parent.dispose()])
    cleanup.push(...await Promise.allSettled([f.dispose()]))
    for (const result of cleanup) if (result.status === 'rejected' && !Object.is(result.reason, cause)) errors.push(result.reason)
    if (errors.length !== 0) throw new AggregateError([cause, ...errors], 'Actual parent fixture setup and cleanup failed', { cause })
    throw cause
  }
}

describe('actual controlled fork source, constructor, SDK ownership and Runtime publication', () => {
  it('creates from one fixed parent prefix, holds publication through real announcement and survives Shutter-only detach', async () => {
    const { f, adapter, parent, selected, root, directory, caller, checkpoints } = await fixture('create')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-m3-child')
    const announced = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let factory: Promise<Agent> | undefined, child: Agent | undefined
    let readBeforeAgent: ReturnType<typeof f.ctx.shutter.readOverview> | undefined
    const order: string[] = []
    const stopSession = f.ctx.on('session/created', session => {
      if (session.id !== targetId) return
      order.push('SDK Session created')
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      readBeforeAgent = f.ctx.shutter.readOverview(targetId)
      void readBeforeAgent.catch(() => undefined)
    })
    const stop = f.ctx.on('agent/created', async ({ agent }) => {
      if (agent.id !== targetId) return
      announced.resolve(); await permit.promise
    })
    try {
      // An opportunistic append may already be physically visible. The true durability
      // contract is the public checkpoint: no completed checkpoint yet covers this user.
      // Observe actual flushes from before parent creation, without issuing a test flush.
      const checkpointBefore = checkpoints.at(-1)
      expect(checkpointBefore).toBeDefined()
      expect(checkpointBefore).toBeLessThanOrEqual(Number(selected.seq))
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const paths = sessionPaths(root, targetId), open = fsp.open.bind(fsp)
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args), sync = handle.sync.bind(handle)
        if (args[0] === paths.databasePath || args[0] === root) handle.sync = async () => {
          await sync(); order.push(args[0] === paths.databasePath ? 'target file synced' : 'target directory synced')
        }
        return handle
      }); syncBuiltinESMExports()
      // Distinct Cordis caller proxies are legitimate: public symbols.original identifies
      // the same actual registry, and SDK ownership belongs to this external caller Scope.
      expect(scope.ctx.agents).not.toBe(f.ctx.agents)
      factory = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })
      await Promise.race([announced.promise, factory.then(() => { throw new Error('Factory escaped the held actual announcement') })])
      expect(readBeforeAgent).toBeDefined()
      await expect(readBeforeAgent!).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      await expect(f.ctx.shutter.readOverview(targetId)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      expect(order).toEqual(['target file synced', 'target directory synced', 'SDK Session created'])
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n).toBe(1)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toHaveLength(1)
      expect(reads.mock.calls.filter(([id, access]) => id === targetId && access === 'read')).toHaveLength(1)
      expect(checkpoints.at(-1)).toBeGreaterThan(Number(selected.seq))
      // Parent Pin is already returned; its actual later facts cannot enter this child.
      const later = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual S-later parent input' }] })
      parent.agent.followup(later); await parent.agent.whenIdle(); await f.settleForeground(parent.agent)
      permit.resolve(); child = await factory
      expect(child.session.inheritedEventCount).toBe(Number(selected.seq) + 1)
      expect(child.session.header).toMatchObject({ parentSession: parent.agent.id, isSeeded: true })
      const before = await f.ctx.shutter.readOverview(child.id)
      child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual first child call' }] }))
      await child.whenIdle()
      const after = await f.settleForeground(child)
      expect(adapter.requests.filter(request => request.sessionId === child!.id)).toHaveLength(1)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 }))
      const borrowedScope = createScope(caller.ctx, {})
      try {
        const borrowed = await f.ctx.shutter.forkAgent(borrowedScope.ctx, parent.agent.id, selected.seq, { sessionId: targetId })
        expect(borrowed).toBe(child)
      } finally { await borrowedScope.dispose() }
      expect(f.ctx.agents.get(child.id)).toBe(child)
      const owner = findStorageOwnerForAgent(child)!
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
      await entry.update({ disabled: true }); await f.ctx.loader.await()
      expect(f.ctx.agents.get(child.id)).toBe(child)
      expect(owner.signal.aborted).toBe(false)
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      await scope.dispose()
      expect(f.ctx.agents.get(child.id)).toBeUndefined()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: child.id })).toEqual([])
      const acquired = await tryAcquireTargetGuard(paths, true)
      if (acquired === undefined) throw new Error('Actual target guard disappeared')
      await acquired.release()
      expect(f.ctx.agents.get(parent.agent.id)).toBe(parent.agent)
      await writeFile(join(directory, 'accepted.json'), JSON.stringify({ before, after, order, checkpointBefore, checkpoints, events: f.events,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request) }, null, 2))
    } finally {
      permit.resolve()
      if (factory !== undefined) await Promise.allSettled([factory])
      await stop(); await stopSession(); await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  }, 40_000)

  it('preserves a complete target after actual SDK create failure and retries its original seed without selecting a new parent S', async () => {
    const { f, parent, selected, root, directory, caller } = await fixture('retry')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-m3-retry'), A = new Error('Actual SDK persistence create rejected')
    const originalCreate = f.ctx.sessionPersistence.create
    const create = vi.spyOn(f.ctx.sessionPersistence, 'create').mockImplementation(function (this: typeof f.ctx.sessionPersistence, header, options) {
      if (header.id === targetId) return Promise.reject(A)
      return Reflect.apply(originalCreate, this, [header, options])
    })
    try {
      await expect(f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })).rejects.toBe(A)
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      const paths = sessionPaths(root, targetId), db = new DatabaseSync(paths.databasePath, { readOnly: true })
      let first: Record<string, unknown>
      try {
        first = { enrollment: db.prepare('SELECT * FROM enrollments').all(), prices: db.prepare('SELECT * FROM price_adoptions').all(),
          raw: db.prepare('SELECT * FROM raw_events ORDER BY seq').all() }
      } finally { db.close() }
      const acquired = await tryAcquireTargetGuard(paths, true)
      if (acquired === undefined) throw new Error('Complete failed target lost its guard namespace')
      await acquired.release(); create.mockRestore()
      parent.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent facts accepted after the first failed creation' }] }))
      await parent.agent.whenIdle(); await f.ctx.shutter.readOverview(parent.agent.id)
      await parent.dispose()
      expect(f.ctx.agents.get(parent.agent.id)).toBeUndefined()
      expect(f.ctx.sessions.get(parent.agent.id)).toBeUndefined()
      const sourcePaths = sessionPaths(root, parent.agent.id), busy = await tryAcquireTargetGuard(sourcePaths, true)
      if (busy === undefined) throw new Error('Original parent lost its existing guard namespace')
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      try {
        await expect(f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
          { sessionId: targetId, agentOptions: route })).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
        expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      } finally { await busy.release() }
      const originalRetry = f.ctx.sessionPersistence.create
      const retry = vi.spyOn(f.ctx.sessionPersistence, 'create').mockImplementation(async function (this: typeof f.ctx.sessionPersistence, header, options) {
        if (header.id === targetId) {
          // Parent protection must retire before the actual child SDK acquisition.
          const returned = await tryAcquireTargetGuard(sourcePaths, true)
          if (returned === undefined) throw new Error('Original seed returned no existing source guard')
          await returned.release()
        }
        return Reflect.apply(originalRetry, this, [header, options])
      })
      const child = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })
      expect(retry.mock.calls.filter(([header]) => header.id === targetId)).toHaveLength(1)
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toHaveLength(1)
      const afterDb = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(afterDb.prepare('SELECT * FROM enrollments').all()).toEqual(first.enrollment)
        expect(afterDb.prepare('SELECT * FROM price_adoptions').all()).toEqual(first.prices)
        expect(afterDb.prepare('SELECT * FROM raw_events WHERE seq<? ORDER BY seq').all(Number(selected.seq) + 1)).toEqual(first.raw)
      } finally { afterDb.close() }
      expect(child.session.inheritedEventCount).toBe(Number(selected.seq) + 1)
      expect(await f.ctx.shutter.readOverview(child.id)).toBeDefined()
      await writeFile(join(directory, 'retry.json'), JSON.stringify({ first, events: f.events }, null, 2))
    } finally { create.mockRestore(); await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('rejects a real live pending source without a published Binding instead of reading its log offline', async () => {
    const { f, parent, root, caller } = await fixture('unready-source')
    const source = await f.ctx.agents.create({ sessionId: SessionId('actual-unpublished-source'), agentOptions: route })
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-unpublished-target')
    try {
      expect(findStorageOwnerForAgent(source.agent)).toBeUndefined()
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      await expect(f.ctx.shutter.forkAgent(scope.ctx, source.agent.id, 0,
        { sessionId: targetId, agentOptions: route })).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      expect(reads.mock.calls.filter(([id, access]) => id === source.agent.id && access === 'read')).toEqual([])
      await expect(readFile(sessionPaths(root, targetId).databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      expect(f.ctx.agents.get(source.agent.id)).toBe(source.agent)
      expect(findStorageOwnerForAgent(source.agent)).toBeUndefined()
    } finally { await scope.dispose(); await source.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('requires the selected inclusive event to be an actual message before target SQL or SDK acquisition', async () => {
    const { f, parent, root, caller } = await fixture('message-cut')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-non-message-cut')
    try {
      const selected = f.events.find(event => event.type === 'step/start')
      if (selected === undefined) throw new Error('Actual parent call lost its public step/start')
      await expect(f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route })).rejects.toThrow('not an actual message')
      await expect(readFile(sessionPaths(root, targetId).databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      const returned = await tryAcquireTargetGuard(sessionPaths(root, targetId), true)
      if (returned === undefined) throw new Error('Invalid message cut lost its existing target guard')
      await returned.release()
    } finally { await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('does not deliver a borrowed old Agent when its real owner closes during the guarded source read', async () => {
    const { f, parent, selected, root, caller } = await fixture('closing-borrow')
    const scope = createScope(caller.ctx, {}), borrower = createScope(caller.ctx, {})
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), readCancelled = Promise.withResolvers<void>()
    let sourceSignal: AbortSignal | undefined
    let borrow: Promise<Agent> | undefined, closing: Promise<void> | undefined
    try {
      const child = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: 'actual-m3-closing-borrow', agentOptions: route })
      const owner = findStorageOwnerForAgent(child)!, paths = sessionPaths(root, child.id)
      const maintenance = child.runMaintenance.bind(child)
      vi.spyOn(child, 'runMaintenance').mockImplementation(task => maintenance(signal => {
        sourceSignal = signal
        if (signal.aborted) readCancelled.resolve()
        else signal.addEventListener('abort', () => readCancelled.resolve(), { once: true })
        return task(signal)
      }))
      const originalOpen = f.ctx.sessionPersistence.open
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async function (this: typeof f.ctx.sessionPersistence, ...args) {
        const handle = await Reflect.apply(originalOpen, this, args)
        if (args[0] === child.id && args[1] === 'read') {
          const read = handle.read.bind(handle)
          handle.read = async (...input) => { const result = await read(...input); entered.resolve(); await permit.promise; return result }
        }
        return handle
      })
      borrow = f.ctx.shutter.forkAgent(borrower.ctx, parent.agent.id, selected.seq, { sessionId: child.id })
      void borrow.catch(() => undefined)
      await Promise.race([entered.promise, borrow.then(() => { throw new Error('Borrow escaped its actual read gate') })])
      closing = scope.dispose(); await readCancelled.promise
      let closed = false; void closing.then(() => { closed = true })
      expect(closed).toBe(false)
      expect(owner.signal.aborted).toBe(false) // SDK must first drain this public runMaintenance activity.
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      permit.resolve()
      await expect(borrow).rejects.toBe(sourceSignal!.reason)
      await closing
      expect(f.ctx.agents.get(child.id)).toBeUndefined()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: child.id })).toEqual([])
      expect(f.ctx.agents.get(parent.agent.id)).toBe(parent.agent)
    } finally {
      permit.resolve()
      await Promise.allSettled([...(borrow === undefined ? [] : [borrow]), ...(closing === undefined ? [] : [closing])])
      await borrower.dispose(); await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  }, 40_000)

  it('resumes the same complete target through real SDK setup without re-reading or selecting the parent', async () => {
    const { f, parent, selected, caller } = await fixture('resume')
    const firstScope = createScope(caller.ctx, {}), nextScope = createScope(caller.ctx, {})
    try {
      const first = await f.ctx.shutter.forkAgent(firstScope.ctx, parent.agent.id, selected.seq,
        { sessionId: 'actual-m3-resume', agentOptions: route })
      first.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Real call before controlled resume' }] }))
      await first.whenIdle()
      const before = await f.settleForeground(first), oldOwner = findStorageOwnerForAgent(first)!
      await firstScope.dispose(); await oldOwner.closed
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const next = await f.ctx.shutter.forkAgent(nextScope.ctx, parent.agent.id, selected.seq,
        { sessionId: first.id, agentOptions: route })
      expect(next).not.toBe(first)
      expect(next.session.inheritedEventCount).toBe(first.session.inheritedEventCount)
      expect(open.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      expect(open.mock.calls.filter(([id, access]) => id === next.id && access === 'read')).toHaveLength(1)
      const resumed = await f.ctx.shutter.readOverview(next.id)
      expect(resumed.counts).toEqual(before.counts)
      expect(resumed.local).toEqual(before.local); expect(resumed.provider).toEqual(before.provider)
      next.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Real call after controlled resume' }] }))
      await next.whenIdle()
      const after = await f.settleForeground(next)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
    } finally { await nextScope.dispose(); await firstScope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('rejects a format-valid changed inherited message before ordinary recovery can replace the original complete fork facts', async () => {
    const { f, parent, selected, caller, root, directory } = await fixture('inherited-conflict')
    const firstScope = createScope(caller.ctx, {}), nextScope = createScope(caller.ctx, {})
    try {
      const first = await f.ctx.shutter.forkAgent(firstScope.ctx, parent.agent.id, selected.seq,
        { sessionId: 'actual-m3-inherited-conflict', agentOptions: route })
      const oldOwner = findStorageOwnerForAgent(first)!
      await firstScope.dispose(); await oldOwner.closed
      const paths = sessionPaths(root, first.id), originalTarget = await readFile(paths.databasePath)
      const stored = await f.ctx.sessionPersistence.stat(first.id)
      if (stored?.location?.kind !== 'jsonl') throw new Error('Formal corruption injection requires the actual configured JSONL artifact')
      // Deliberate external corruption of this closed, test-owned artifact. Production seed
      // IO still uses SessionHandle.read; location is not a production read/write capability.
      const lines = (await readFile(stored.location.path, 'utf8')).trimEnd().split('\n')
      let altered = false
      const changed = lines.map(line => {
        const event = JSON.parse(line)
        if (event.seq === selected.seq && event.type === 'user/message') {
          event.data.content = [{ type: 'text', text: 'A different valid inherited user body' }]
          altered = true; return JSON.stringify(event)
        }
        return line
      })
      expect(altered).toBe(true)
      await writeFile(stored.location.path, changed.join('\n') + '\n')
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      await expect(f.ctx.shutter.forkAgent(nextScope.ctx, parent.agent.id, selected.seq,
        { sessionId: first.id, agentOptions: route })).rejects.toThrow('inherited prefix conflicts')
      expect(open.mock.calls.filter(([id, access]) => id === first.id && access === 'read')).toHaveLength(1)
      expect(open.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      expect(await readFile(paths.databasePath)).toEqual(originalTarget)
      await expect(readFile(paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(f.ctx.agents.get(first.id)).toBeUndefined()
      const acquired = await tryAcquireTargetGuard(paths, true)
      if (acquired === undefined) throw new Error('Failed immutable-prefix check lost its guard namespace')
      await acquired.release()
      await writeFile(join(directory, 'immutable-prefix-rejected.json'), JSON.stringify({ selected: selected.seq, targetBytesUnchanged: true, events: f.events }, null, 2))
    } finally { await nextScope.dispose(); await firstScope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it.each(['delivered', 'scope-removal-failed'] as const)('attaches a compatible existing ordinary live Agent through its original B body: %s', async mode => {
    const { f, parent, root, caller } = await fixture('live-attach')
    const source = f.ctx.get('shutter') as ShutterStartup
    const selected = f.events.find(event => event.type === 'system/message')
    if (selected === undefined) throw new Error('Real parent request has no model-visible system message')
    const C = rawCut(Number(selected.seq) + 1), targetId = SessionId('actual-existing-live-target')
    const originalScope = createScope(caller.ctx, {}), borrowingScope = createScope(caller.ctx, {})
    let handle: Awaited<ReturnType<typeof f.ctx.agents.create>> | undefined
    try {
      const collected = await source.collectForkSource(parent.agent.id, C)
      handle = await originalScope.ctx.agents.createFromData(await f.ctx.sessionData.create(targetId,
        { parentSession: parent.agent.id, isSeeded: true }, { inheritedEventCount: SessionLogOffset(C),
        seed: buildForkSeed(collected.input.rawPrefix as readonly SessionEvent[], SessionSeq(selected.seq)) }), { agentOptions: route })
      expect(source.readAdmissionStatus(handle.agent.session)).toEqual({ kind: 'ordinary' })
      expect(findStorageOwnerForAgent(handle.agent)).toBeUndefined()
      const paths = sessionPaths(root, targetId), guard = await tryAcquireTargetGuard(paths, false)
      if (guard === undefined) throw new Error('Explicit complete target has no actual guard')
      // Actual unique producer/result/closed, with the real collected input. No target
      // bytes or ready proof are fabricated to bypass the ordinary record.
      let unproven: object | undefined
      let work: { cause: unknown } | undefined
      async function consume<T>(resource: FileResource<T>): Promise<T> {
        unproven = resource // Precise acquired resource survives any unexpected close rejection.
        const outcome = await resource.result.then(value => ({ value }), cause => ({ cause }))
        let closure
        try { closure = await resource.close() }
        catch (cause) {
          if ('cause' in outcome && !Object.is(cause, outcome.cause)) throw new AggregateError([outcome.cause, cause], 'Actual target fixture work and close failed', { cause: outcome.cause })
          throw cause
        }
        if (closure.release === 'released') unproven = undefined
        const errors = [...('cause' in outcome ? [outcome.cause] : []), ...closure.errors.filter(cause => !('cause' in outcome) || !Object.is(cause, outcome.cause))]
        if (errors.length !== 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Actual target fixture failed', { cause: errors[0] })
        if (unproven !== undefined) throw new Error('Actual target fixture resource exit unproven')
        return 'value' in outcome ? outcome.value : (() => { throw new Error('Actual target fixture lost its result') })()
      }
      try {
        const options = { guard, meterSignature: CONTEXT_METER_SIGNATURE }, prepared = prepareTargetConstruction(options, collected.input)
        unproven = guard // A synchronous factory failure has not delivered a release owner.
        const target = await consume(openTargetConstruction(options, prepared))
        unproven = guard
        await consume(syncConstructedSessionTarget({ guard, meterSignature: CONTEXT_METER_SIGNATURE }, target))
      } catch (cause) { work = { cause }; throw cause }
      finally {
        if (unproven === undefined) {
          try { await guard.release() }
          catch (cause) {
            if (work !== undefined && !Object.is(cause, work.cause)) throw new AggregateError([work.cause, cause], 'Actual target fixture and guard release failed', { cause: work.cause })
            throw cause
          }
        }
        else getStorageFaultRetention().retain({ identity: unproven, paths, source: 'file-operation', outcome: 'unproven', resources: [guard, unproven], errors: work === undefined ? [] : [work.cause] })
      }
      const original = handle.agent, reads = vi.spyOn(f.ctx.sessionPersistence, 'open'), creates = vi.spyOn(f.ctx.sessionPersistence, 'create')
      if (mode === 'delivered') {
        // Callers compiled against 0.2 must not silently lose their ownership constraint.
        const legacyOptions = { sessionId: targetId, parentAgent: parent.agent }
        const before = await readFile(paths.databasePath)
        expect(() => f.ctx.shutter.forkAgent(borrowingScope.ctx, parent.agent.id, selected.seq, legacyOptions))
          .toThrow('lifecycle ownership')
        expect(findStorageOwnerForAgent(original)).toBeUndefined()
        expect(source.readAdmissionStatus(original.session)).toEqual({ kind: 'ordinary' })
        expect(f.ctx.agents.get(targetId)).toBe(original)
        expect(reads.mock.calls.filter(([id]) => id === targetId || id === parent.agent.id)).toEqual([])
        expect(creates.mock.calls).toEqual([])
        expect(await readFile(paths.databasePath)).toEqual(before)
      }
      if (mode === 'scope-removal-failed') {
        const B = new Error('Actual factory scope removal failed after live target initialization'), effect = borrowingScope.ctx.effect
        let initialized: Binding<SessionStoreType> | undefined
        const initialize = source.initializeExistingTarget.bind(source)
        vi.spyOn(source, 'initializeExistingTarget').mockImplementation(async (...input) => {
          const binding = await initialize(...input); initialized = binding; return binding
        })
        vi.spyOn(borrowingScope.ctx, 'effect').mockImplementationOnce(function (this: typeof borrowingScope.ctx, ...input) {
          const detach = Reflect.apply(effect, this, input)
          return new Proxy(detach, { async apply(target, receiver, parameters) {
            await Reflect.apply(target, receiver, parameters); throw B
          } })
        })
        await expect(f.ctx.shutter.forkAgent(borrowingScope.ctx, parent.agent.id, selected.seq, { sessionId: targetId })).rejects.toBe(B)
        expect(initialized).toBeDefined()
        expect(await initialized!.draining).toEqual({ release: 'released', errors: [] })
        expect(initialized!.coordinator.readRuntime()).toBeUndefined()
        expect(f.ctx.agents.get(targetId)).toBe(original)
        await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
        const replacement = claimStorageBinding(initialized!.coordinator, held => SessionStore.open({ guard: held, meterSignature: CONTEXT_METER_SIGNATURE }))
        let work: { cause: unknown } | undefined
        try {
          await replacement.prepareResources()
          await borrowingScope.dispose()
          replacement.assertCurrent()
          expect((await replacement.run(() => replacement.store.readIdentity())).sessionId).toBe(targetId)
          expect(f.ctx.agents.get(targetId)).toBe(original)
        } catch (cause) { work = { cause }; throw cause }
        finally {
          const closure = await replacement.drain()
          const errors = closure.errors.filter(cause => !Object.is(cause, work?.cause))
          if (errors.length !== 0) throw work === undefined ? errors[0] : new AggregateError([work.cause, ...errors], 'Replacement fixture and cleanup failed', { cause: work.cause })
          if (work === undefined) expect(closure.release).toBe('released')
        }
        return
      }
      const result = await f.ctx.shutter.forkAgent(borrowingScope.ctx, parent.agent.id, selected.seq, { sessionId: targetId })
      expect(result).toBe(original)
      expect(reads.mock.calls.filter(([id, access]) => id === targetId && access === 'read')).toHaveLength(1)
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      expect(creates.mock.calls).toEqual([])
      expect(source.readAdmissionStatus(original.session)).toEqual({ kind: 'managed' })
      await f.ctx.shutter.readOverview(original.id)
      await borrowingScope.dispose()
      expect(f.ctx.agents.get(original.id)).toBe(original)
      original.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Real call after compatible live target attachment' }] }))
      await original.whenIdle()
      await f.settleForeground(original)
      expect((await f.ctx.shutter.readOverview(original.id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
    } finally { await borrowingScope.dispose(); await originalScope.dispose(); await handle?.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it.each(['complete', 'empty'] as const)('uses recovery authority over a %s formal product before actual resume and publication', async product => {
    const { f, parent, selected, root, caller } = await fixture('recovery-' + product)
    const originalScope = createScope(caller.ctx, {}), nextScope = createScope(caller.ctx, {})
    try {
      const child = await f.ctx.shutter.forkAgent(originalScope.ctx, parent.agent.id, selected.seq,
        { sessionId: 'actual-recovery-' + product, agentOptions: route })
      child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original call committed before recovery authority' }] }))
      await child.whenIdle()
      const before = await f.settleForeground(child), owner = findStorageOwnerForAgent(child)!
      await originalScope.dispose(); expect((await owner.closed).release).toBe('released')
      const paths = sessionPaths(root, child.id), guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Recovery target lost its managed guard namespace')
      try {
        await rename(paths.databasePath, paths.recoveryPath)
        if (product === 'complete') await copyFile(paths.recoveryPath, paths.databasePath)
        else await writeFile(paths.databasePath, '')
      } finally { await guard.release() }
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const resumed = await f.ctx.shutter.forkAgent(nextScope.ctx, parent.agent.id, selected.seq,
        { sessionId: child.id, agentOptions: route })
      expect(resumed).not.toBe(child)
      expect(reads.mock.calls.filter(([id, access]) => id === child.id && access === 'read')).toHaveLength(1)
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      const after = await f.ctx.shutter.readOverview(resumed.id)
      expect(after.counts).toEqual(before.counts); expect(after.prices).toEqual(before.prices)
      await expect(readFile(paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      resumed.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual call after authority handoff' }] }))
      await resumed.whenIdle()
      await f.settleForeground(resumed)
      expect((await f.ctx.shutter.readOverview(resumed.id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
    } finally { await nextScope.dispose(); await originalScope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('preserves a complete target after a real late announcement queues input then fails and resumes that same target', async () => {
    const { f, adapter, parent, selected, root, directory, caller } = await fixture('announcement-failed')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-announcement-failed')
    const A = new Error('Actual third-party serial announcement failed after setup')
    const publications: string[] = []
    let failedOwner: ReturnType<typeof findStorageOwnerForAgent>, failedAgent: Agent | undefined
    const stopRead = f.ctx.on('shutter/runtime-read-change', notice => { if (notice.sessionId === targetId) publications.push(notice.kind) })
    const stop = f.ctx.on('agent/created', ({ agent }) => {
      if (agent.id !== targetId) return
      failedOwner = findStorageOwnerForAgent(agent); failedAgent = agent
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Queued by the actual failing announcement' }] }))
      throw A
    })
    try {
      await expect(f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route })).rejects.toBe(A)
      expect(failedOwner).toBeDefined(); expect(failedAgent).toBeDefined()
      expect(await failedOwner!.closed).toEqual({ release: 'released', errors: [] })
      expect(failedOwner!.signal.aborted).toBe(true)
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toEqual([])
      expect(publications).toEqual([])
      const paths = sessionPaths(root, targetId), guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Failed actual announcement lost the complete target guard')
      let original: { enrollment: readonly unknown[]; prices: readonly unknown[]; raw: readonly unknown[] }
      try {
        const db = new DatabaseSync(paths.databasePath, { readOnly: true })
        try { original = { enrollment: db.prepare('SELECT * FROM enrollments').all(), prices: db.prepare('SELECT * FROM price_adoptions').all(),
          raw: db.prepare('SELECT * FROM raw_events WHERE seq<? ORDER BY seq').all(Number(selected.seq) + 1) } }
        finally { db.close() }
      } finally { await guard.release() }
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })).toEqual([])
      await stop()
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const resumed = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route })
      expect(resumed).not.toBe(failedAgent)
      await resumed.whenIdle()
      // SDK setup/resume only composes the Agent. A fresh real public input explicitly
      // drives this recovered occurrence; the failed announcement never sent its model.
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toEqual([])
      resumed.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual call after the failed announcement was resumed' }] }))
      await resumed.whenIdle()
      const overview = await f.settleForeground(resumed)
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT * FROM enrollments').all()).toEqual(original.enrollment)
        expect(db.prepare('SELECT * FROM price_adoptions').all()).toEqual(original.prices)
        expect(db.prepare('SELECT * FROM raw_events WHERE seq<? ORDER BY seq').all(Number(selected.seq) + 1)).toEqual(original.raw)
      } finally { db.close() }
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toEqual([])
      expect(publications.filter(kind => kind === 'published')).toEqual(['published'])
      await writeFile(join(directory, 'late-announcement-retry.json'), JSON.stringify({ original, overview, publications,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request), events: f.events }, null, 2))
      // The explicit wake processes the preserved old queued input and the new input in
      // their two genuine SDK turns. Neither was sent by the failed/idle initialization.
      const calls = adapter.requests.filter(request => request.sessionId === targetId)
      expect(calls).toHaveLength(2)
      expect(JSON.stringify(calls[0]!.messages)).toContain('Queued by the actual failing announcement')
      expect(JSON.stringify(calls[1]!.messages)).toContain('Actual call after the failed announcement was resumed')
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
    } finally { await stop(); await stopRead(); await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('disposes the exact SDK handle delivered after cancelled Shutter cleanup has already exited', async (test) => {
    const { f, parent, selected, root, caller } = await fixture('handle-delivery-cancelled')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-late-handle')
    const controller = new AbortController(), A = new Error('Cancelled after the real SDK final delivery check')
    const ready = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), disposed = Promise.withResolvers<void>()
    const registry = scope.ctx.agents, create = registry.createFromData.bind(registry)
    let sdk: Awaited<ReturnType<typeof create>> | undefined, disposal: ReturnType<typeof vi.spyOn> | undefined
    let owner: ReturnType<typeof findStorageOwnerForAgent>, creating: Promise<unknown> | undefined
    const stop = f.ctx.on('agent/disposed', ({ agent }) => { if (agent.id === targetId) disposed.resolve() })
    const issue = vi.spyOn(registry, 'createFromData').mockImplementation(async (data, options) => {
      const handle = await create(data, options)
      if (data.header.id !== targetId) return handle
      sdk = handle; owner = findStorageOwnerForAgent(handle.agent)
      disposal = vi.spyOn(handle, 'dispose')
      ready.resolve(); await permit.promise
      return handle
    })
    try {
      creating = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route }, controller.signal)
      const outcome = creating.then(value => ({ value }), cause => ({ cause }))
      await waitForExecution(ready.promise, test.signal)
      controller.abort(A)
      expect(await outcome).toEqual({ cause: A })
      expect(await owner!.closed).toEqual({ release: 'released', errors: [] })
      expect(disposal).not.toHaveBeenCalled()
      permit.resolve()
      await waitForExecution(disposed.promise, test.signal)
      expect(disposal).toHaveBeenCalledTimes(1)
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      const guard = await tryAcquireTargetGuard(sessionPaths(root, targetId), true)
      expect(guard).toBeDefined(); await guard!.release()
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })).toEqual([])
    } finally {
      permit.resolve(); await Promise.allSettled([creating]); issue.mockRestore(); disposal?.mockRestore()
      await sdk?.dispose(); await stop(); await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  })

  it('actively drains the undelivered Owner when public handle disposal fails before SDK scope disposal', async (test) => {
    const { f, parent, selected, root, caller } = await fixture('undelivered-disposal-failed')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-undelivered-dispose-failed')
    const A = new Error('Caller effect removal failed after successful target creation')
    const B = new Error('Public handle dispose failed before entering scope disposal')
    const effect = scope.ctx.effect.bind(scope.ctx), registry = scope.ctx.agents, create = registry.createFromData.bind(registry)
    let sdk: Awaited<ReturnType<typeof create>> | undefined, disposal: ReturnType<typeof vi.spyOn> | undefined
    let owner: ReturnType<typeof findStorageOwnerForAgent>, first = true
    const detach = vi.spyOn(scope.ctx, 'effect').mockImplementation((...args) => {
      const remove = Reflect.apply(effect, scope.ctx, args)
      if (!first) return remove
      first = false
      return new Proxy(remove, { async apply(target, receiver, parameters) {
        await Reflect.apply(target, receiver, parameters); throw A
      } })
    })
    const issue = vi.spyOn(registry, 'createFromData').mockImplementation(async (data, options) => {
      const handle = await create(data, options)
      if (data.header.id === targetId) {
        sdk = handle; owner = findStorageOwnerForAgent(handle.agent)
        disposal = vi.spyOn(handle, 'dispose').mockRejectedValue(B)
      }
      return handle
    })
    try {
      const operation = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })
      const outcome = await waitForExecution(operation.then(value => ({ value }), cause => ({ cause })), test.signal)
      expect(outcome).toEqual({ cause: expect.objectContaining({ cause: A, errors: [A, B] }) })
      expect(disposal).toHaveBeenCalledTimes(1)
      expect(await owner!.closed).toEqual({ release: 'released', errors: [] })
      const guard = await tryAcquireTargetGuard(sessionPaths(root, targetId), true)
      expect(guard).toBeDefined(); await guard!.release()
    } finally {
      issue.mockRestore(); detach.mockRestore(); disposal?.mockRestore()
      await sdk?.dispose(); await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  })

  it('completes fork cancellation after its own SQL/guard drain without waiting for an unrelated SDK announcement', async () => {
    const { f, adapter, parent, selected, root, directory, caller } = await fixture('creation-cancelled')
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-creation-cancelled')
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), controller = new AbortController()
    const A = new Error('Actual fork caller stopped waiting during announcement'), publications: string[] = []
    let child: Agent | undefined, owner: ReturnType<typeof findStorageOwnerForAgent>
    let sdkDisposed = false
    const stopDisposed = f.ctx.on('agent/disposed', ({ agent }) => { if (agent.id === targetId) sdkDisposed = true })
    let creating: Promise<Agent> | undefined, closing: Promise<void> | undefined
    const stopRead = f.ctx.on('shutter/runtime-read-change', notice => { if (notice.sessionId === targetId) publications.push(notice.kind) })
    const stop = f.ctx.on('agent/created', async ({ agent }) => {
      if (agent.id !== targetId) return
      child = agent; owner = findStorageOwnerForAgent(agent)
      entered.resolve(); await permit.promise
    })
    try {
      creating = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route }, controller.signal)
      const waited = creating.then(agent => ({ kind: 'returned' as const, agent }), cause => ({ kind: 'rejected' as const, cause }))
      await Promise.race([entered.promise, waited.then(() => { throw new Error('Factory settled before its held actual announcement') })])
      expect(child).toBeDefined(); expect(owner).toBeDefined()
      let scopeExited = false
      controller.abort(A)
      const cancelled = await waited
      expect(cancelled.kind).toBe('rejected')
      if (cancelled.kind === 'rejected') expect(cancelled.cause).toBe(A)
      closing = scope.dispose()
      void closing.then(() => { scopeExited = true }, () => { scopeExited = true })
      // A genuine independent parent call provides actual progress while the controlled
      // listener is still held. No sleeps, completion flags or close-name assumptions.
      parent.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent remains usable while child actual creation is held' }] }))
      await parent.agent.whenIdle()
      await f.settleForeground(parent.agent)
      expect((await f.ctx.shutter.readOverview(parent.agent.id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
      expect(sdkDisposed).toBe(false); expect(scopeExited).toBe(false)
      expect(publications).toEqual([])
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toEqual([])
      const paths = sessionPaths(root, targetId)
      const ownGuard = await tryAcquireTargetGuard(paths, true)
      expect(ownGuard).toBeDefined(); await ownGuard!.release()
      const ownerExit = await owner!.closed
      expect(ownerExit).toEqual({ release: 'released', errors: [] })
      expect(owner!.signal.aborted).toBe(true)
      permit.resolve(); await closing
      expect(sdkDisposed).toBe(true)
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      expect(publications).toEqual([])
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })).toEqual([])
      const guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Actual cancelled creation lost its retained complete target namespace')
      await guard.release()
      await writeFile(join(directory, 'creation-cancellation.json'), JSON.stringify({ sdkDisposed, ownerExit, publications,
        childModelCalls: adapter.requests.filter(request => request.sessionId === targetId).length, events: f.events }, null, 2))
    } finally {
      permit.resolve()
      await Promise.allSettled([...(creating === undefined ? [] : [creating]), ...(closing === undefined ? [] : [closing])])
      await stop(); await stopRead(); await stopDisposed(); await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  }, 40_000)

  it.for(['sdk-create', 'shutter-read'] as const)('cancels only after own issued resources exit at %s and preserves the completed target', async mode => {
    const { f, adapter, parent, selected, root, caller } = await fixture(`cancel-${mode}`)
    const scope = createScope(caller.ctx, {}), targetId = SessionId(`actual-cancel-${mode}`)
    const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>(), sdkClosed = Promise.withResolvers<void>()
    const controller = new AbortController(), A = new Error(`Cancel fork during ${mode}`)
    const create = f.ctx.sessionPersistence.create.bind(f.ctx.sessionPersistence)
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let readClosed = 0, sdkClosingFinished = false, resultSettled = false
    let creating: Promise<Agent> | undefined
    vi.spyOn(f.ctx.sessionPersistence, 'create').mockImplementation(async (...args) => {
      const handle = await create(...args)
      if (args[0].id === targetId) {
        const close = handle.close.bind(handle)
        handle.close = async () => { await close(); sdkClosingFinished = true; sdkClosed.resolve() }
        if (mode === 'sdk-create') { entered.resolve(); await permit.promise }
      }
      return handle
    })
    vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (mode === 'shutter-read' && args[0] === targetId && args[1] === 'read') {
        const read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); entered.resolve(); await permit.promise; return result }
        handle.close = async () => { await close(); readClosed++ }
      }
      return handle
    })
    try {
      creating = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route }, controller.signal)
      const returned = creating.then(agent => ({ agent }), cause => ({ cause: cause as unknown }))
      void returned.then(() => { resultSettled = true })
      await Promise.race([entered.promise, returned.then(() => { throw new Error('Fork escaped its controlled real resource') })])
      const paths = sessionPaths(root, targetId), before = await readFile(paths.databasePath)
      controller.abort(A)
      if (mode === 'shutter-read') {
        await f.ctx.shutter.readOverview(parent.agent.id)
        expect(resultSettled).toBe(false)
        expect(readClosed).toBe(0)
        await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
        permit.resolve()
      }
      const outcome = await returned
      if (!('cause' in outcome)) throw new Error('Cancelled factory returned a real Agent')
      // Original SDK can also report the same operation error through its scope disposer.
      // Require the original identity and every leaf, without discarding that public diagnostic.
      const pending: unknown[] = [outcome.cause], leaves: unknown[] = []
      while (pending.length !== 0) {
        const cause = pending.pop()
        if (cause instanceof AggregateError) pending.push(...cause.errors)
        else leaves.push(cause)
      }
      expect([...new Set(leaves)]).toEqual([A])
      expect(outcome.cause instanceof AggregateError ? outcome.cause.cause : outcome.cause).toBe(A)
      if (mode === 'shutter-read') expect(readClosed).toBe(1)
      else expect(sdkClosingFinished).toBe(false) // No Shutter IO is waiting on this unavailable SDK handle.
      const guard = await tryAcquireTargetGuard(paths, true)
      expect(guard).toBeDefined(); await guard!.release()
      expect(await readFile(paths.databasePath)).toEqual(before)
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })).toEqual([])
      permit.resolve()
      await sdkClosed.promise
      await scope.dispose()
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toEqual([])
      expect(await readFile(paths.databasePath)).toEqual(before)
    } finally {
      permit.resolve()
      await Promise.allSettled(creating === undefined ? [] : [creating])
      await scope.dispose(); await parent.dispose(); await f.dispose()
    }
  })

  it('rejects a concurrent target creator before it can recapture the parent while the original public source read is held', async () => {
    const { f, adapter, parent, selected, root, directory, caller } = await fixture('creation-competition')
    const firstScope = createScope(caller.ctx, {}), secondScope = createScope(caller.ctx, {})
    const targetId = SessionId('actual-competing-target'), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let creating: Promise<Agent> | undefined, held = false
    const originalOpen = f.ctx.sessionPersistence.open
    const reads = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async function (this: typeof f.ctx.sessionPersistence, ...input) {
      const handle = await Reflect.apply(originalOpen, this, input)
      if (input[0] === parent.agent.id && input[1] === 'read' && !held) {
        held = true
        const read = handle.read.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); entered.resolve(); await permit.promise; return result }
      }
      return handle
    })
    try {
      creating = f.ctx.shutter.forkAgent(firstScope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route })
      void creating.catch(() => undefined)
      await Promise.race([entered.promise, creating.then(() => { throw new Error('First creator escaped its held public source read') })])
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      const paths = sessionPaths(root, targetId)
      await expect(readFile(paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(f.ctx.shutter.forkAgent(secondScope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route })).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toHaveLength(1)
      await secondScope.dispose()
      parent.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent S advances during the first creator actual source read' }] }))
      await parent.agent.whenIdle()
      await f.settleForeground(parent.agent)
      expect((await f.ctx.shutter.readOverview(parent.agent.id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
      const readsAfterIndependentParentCall = reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read').length
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      permit.resolve()
      const child = await creating
      expect(child.session.inheritedEventCount).toBe(Number(selected.seq) + 1)
      expect((await f.ctx.shutter.readOverview(child.id)).counts).toEqual([])
      child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Only the winning creator delivers this actual child' }] }))
      await child.whenIdle()
      const overview = await f.settleForeground(child)
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toHaveLength(1)
      expect(reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read')).toHaveLength(readsAfterIndependentParentCall)
      await writeFile(join(directory, 'competing-creators.json'), JSON.stringify({ overview, inheritedEventCount: child.session.inheritedEventCount,
        readsAfterIndependentParentCall, parentReads: reads.mock.calls.filter(([id, access]) => id === parent.agent.id && access === 'read').length, events: f.events }, null, 2))
    } finally {
      permit.resolve()
      if (creating !== undefined) await Promise.allSettled([creating])
      await secondScope.dispose(); await firstScope.dispose(); await parent.dispose(); await f.dispose()
    }
  }, 40_000)

  it('releases its target guard after sole pure preparation rejects without creating a Worker', async () => {
    const parentWorkers: Worker[] = []
    const { f, parent, selected, root, directory, caller, observedWorkers } = await fixture('pure-construction-rejected', undefined, false,
      worker => parentWorkers.push(worker))
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-pure-construction-rejected')
    const source = f.ctx.get('shutter') as ShutterStartup, collect = source.collectForkSource.bind(source)
    const priorWorkers = observedWorkers.length
    vi.spyOn(source, 'collectForkSource').mockImplementation(async (...input) => {
      const actual = await collect(...input)
      // Controlled corruption of only this already detached material. The original
      // published source, real public read and SQL facts remain unchanged and healthy.
      return { ...actual, input: { ...actual.input,
        facts: actual.input.facts.filter(fact => fact.kind !== 'raw-event' || Number(fact.raw.seq) !== Number(selected.seq)) } }
    })
    try {
      expect(parentWorkers).toHaveLength(1) // Positive calibration through the real Loader/SQL graph.
      const outcome = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq,
        { sessionId: targetId, agentOptions: route }).then(agent => ({ kind: 'returned' as const, agent }), cause => ({ kind: 'rejected' as const, cause }))
      expect(outcome.kind).toBe('rejected')
      if (outcome.kind !== 'rejected') throw new Error('Corrupt detached construction material was accepted')
      expect(outcome.cause).toBeInstanceOf(Error)
      expect(outcome.cause).not.toBeInstanceOf(AggregateError)
      const paths = sessionPaths(root, targetId)
      let busy = false
      try {
        const guard = await tryAcquireTargetGuard(paths, true)
        if (guard === undefined) throw new Error('Pure rejected target lost its existing guard namespace')
        await guard.release()
      } catch (cause) {
        if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ERR_SHUTTER_TARGET_BUSY') throw cause
        busy = true
      }
      const faults = getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })
      await writeFile(join(directory, 'pure-preparation.json'), JSON.stringify({ workers: observedWorkers.length - priorWorkers, busy, faults,
        original: { name: outcome.cause.name, message: outcome.cause.message, stack: outcome.cause.stack } }, null, 2))
      expect(observedWorkers.length - priorWorkers).toBe(0)
      expect(busy).toBe(false)
      expect(faults).toEqual([])
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      await expect(readFile(paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await f.ctx.shutter.readOverview(parent.agent.id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
    } finally { await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('closes the real unreturned parent Worker after its instance observer installation throws', async () => {
    const A = new Error('Actual parent Worker observer installation A'), Actual = workerThreads.Worker
    const records: { worker: Worker; acknowledgements: StoreResponse[]; exited: boolean }[] = []
    let rejected: { cause: unknown } | undefined
    try {
      const unexpected = await fixture('observer-install-failed', undefined, false, worker => {
        const record = { worker, acknowledgements: [] as StoreResponse[], exited: false }; records.push(record)
        worker.on('message', (packet: StoreResponse) => { if (packet.kind === 'database-closed') record.acknowledgements.push(packet) })
        worker.once('exit', () => { record.exited = true })
        throw A
      })
      // A missed injection still leaves a live SDK parent holding its SQLite file.
      try { await unexpected.parent.dispose() } finally { await unexpected.f.dispose() }
    } catch (cause) { rejected = { cause } }
    expect(rejected).toMatchObject({ cause: { code: 'SESSION_SOURCE_NOT_READY', message: 'Live Session has no healthy published Shutter reader' } })
    expect(rejected!.cause).not.toBeInstanceOf(AggregateError) // Includes the fixture's exact Runtime.failure.cause === A check.
    expect(records).toHaveLength(1)
    expect(records[0]!.acknowledgements).toEqual([{ kind: 'database-closed', proof: 'closed' }])
    expect(records[0]!.exited).toBe(true)
    expect(workerThreads.Worker).toBe(Actual)
  })

  it('forks a real partial Summary and issued repair while its newer foreground cache reference is outside the selected message', async () => {
    const measurementEntered = Promise.withResolvers<void>(), measurementPermit = Promise.withResolvers<void>()
    let heldMeasurement = false
    const measurementHooks: { mockRestore(): void }[] = []
    observeNative = event => {
      if (event.kind !== 'meter') return
      const inspect = event.owner.inspect.bind(event.owner)
      measurementHooks.push(vi.spyOn(event.owner, 'inspect').mockImplementation((input, signal) => {
        const native = inspect(input, signal)
        if (heldMeasurement || !input.inputs.some(item => item.context?.messages.some(message => message.role === 'user'
          && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks'))))) return native
        heldMeasurement = true
        return Object.assign(native.then(async value => {
          await native.actual; measurementEntered.resolve(); await measurementPermit.promise; return value
        }), { actual: native.actual })
      }))
    }
    const firstEntered = Promise.withResolvers<void>(), firstPermit = Promise.withResolvers<void>()
    const repairEntered = Promise.withResolvers<void>(), repairPermit = Promise.withResolvers<void>(), parentSummaryDone = Promise.withResolvers<void>()
    let parentSummaryCalls = 0, repairReference: CallReferenceCapture | undefined
    const references: CallReferenceCapture[] = []
    const hooks: NativeInstanceHook[] = [], parentWorkers: Worker[] = []
    const observers: { worker: Worker; receive: (response: StoreResponse) => void }[] = []
    const { f, adapter, parent, root, directory, caller } = await fixture('summary-repair', async request => {
      if (request.purpose !== 'compaction') return undefined
      const instruction = request.messages.findLast(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks')))
      if (instruction === undefined) throw new Error('Actual Summary lost its original block index')
      const hints = readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join(''))
      const records = hints.flatMap(target => summaryRecords(target.id, target.hash, `Actual repaired detail ${target.id}`,
        `Actual repaired memory ${target.id}`, 0, target.source_units))
      let emitted = records
      if (request.sessionId === parent.agent.id) {
        if (++parentSummaryCalls === 1) {
          firstEntered.resolve(); await firstPermit.promise
          emitted = records.filter(record => record.kind === 'reduced')
        } else if (parentSummaryCalls === 2) {
          repairReference = references.at(-1)
          repairEntered.resolve(); await repairPermit.promise
          emitted = records.filter(record => record.kind !== 'reduced')
        } else throw new Error('The controlled partial Summary unexpectedly required a third call')
      }
      return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records: emitted }) } },
        { type: 'usage', usage: { inputTokens: 29, outputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        { type: 'finish', reason: { kind: 'stop' } }]
    }, false, worker => {
      parentWorkers.push(worker)
      hooks.push(hookInstanceMethod(worker, 'postMessage', { before([request]) {
        if (request?.kind !== 'capture-call-references') return
        // Observe the actual correlated SQL reply on this exact parent worker. No Store,
        // request data, original result, ACK or exit is substituted by this observer.
        const receive = (response: StoreResponse): void => {
          if ((response.kind === 'result' || response.kind === 'failed') && response.id === request.id) {
            worker.off('message', receive)
            if (response.kind === 'result') references.push(response.value as CallReferenceCapture)
          }
        }
        worker.on('message', receive); observers.push({ worker, receive })
      } }))
    })
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-m3-summary-repair')
    const stop = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (operation.session === parent.agent.session && operation.reference.kind === 'summary' && success) parentSummaryDone.resolve()
    })
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    try {
      expect(parentWorkers).toHaveLength(1)
      parent.agent.followup(user('Actual immutable original evidence for the forked partial Summary. '.repeat(9_000)))
      await parent.agent.whenIdle(); await f.settleForeground(parent.agent)
      parent.agent.followup(user('This foreground starts independent preparation of the previous large block.'))
      // Fix T after the real task but before the real call start. SDK/Native scheduling
      // alone never proved that ordering; hold the actual comparison result outside SQL.
      await measurementEntered.promise; await parent.agent.whenIdle(); await f.settleForeground(parent.agent)
      const selected = f.events.findLast(event => event.type === 'assistant/message')
      if (selected === undefined) throw new Error('Actual foreground has no selectable committed assistant message')
      measurementPermit.resolve(); await firstEntered.promise
      // The later foreground finishes while Summary one is held. Its actual input becomes
      // the repair's observed cache candidate, but its start/body lie strictly after C.
      parent.agent.followup(user('This later real foreground is the repair cache reference and is excluded from the child.'))
      await parent.agent.whenIdle(); await f.settleForeground(parent.agent)
      const previous = new DatabaseSync(sessionPaths(root, parent.agent.id).databasePath, { readOnly: true })
      let excludedStart: number
      try { excludedStart = Number(previous.prepare('SELECT MAX(startActivityId) n FROM foreground_requests').get()!.n) }
      finally { previous.close() }
      firstPermit.resolve(); await repairEntered.promise
      expect(parentSummaryCalls).toBe(2)
      expect(repairReference?.cache).toEqual({ kind: 'call', callStartActivityId: excludedStart, qualification: 'observed' })
      const source = f.ctx.get('shutter') as ShutterStartup
      const material = await source.collectForkSource(parent.agent.id, rawCut(Number(selected.seq) + 1))
      const starts = material.input.facts.filter(fact => fact.kind === 'maintenance-call-start')
      expect(starts).toHaveLength(2)
      const first = starts[0]!, repair = starts[1]!
      expect(first.taskStartActivityId).toBe(repair.taskStartActivityId)
      expect(first.taskStartActivityId).toBeLessThanOrEqual(material.input.boundary.T)
      expect(first.activityId).toBeGreaterThan(material.input.boundary.T)
      expect(repair.activityId).toBeGreaterThan(material.input.boundary.T)
      expect(repair.baseCallStartActivityId).toBe(first.activityId)
      expect(repair.cache.referenceStatus).toBe('observed'); expect(repair.cache.referenceInputHash).not.toBeNull()
      expect(repair.parts.some(part => 'responseEndActivityId' in part)).toBe(true)
      expect(material.input.facts.some(fact => fact.activityId === excludedStart)).toBe(false)
      expect(material.input.facts.find(fact => fact.kind === 'summary-validation')).toMatchObject({ targets: [{ blockNumber: 1, status: 'partial' }] })
      expect(material.input.facts.filter(fact => fact.kind === 'maintenance-call-end')).toHaveLength(1)
      expect(material.input.callPrices.filter(binding => starts.some(start => start.activityId === binding.callStartActivityId))).toHaveLength(2)
      const child = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })
      const before = await f.ctx.shutter.readOverview(child.id)
      expect(before.counts).toContainEqual(expect.objectContaining({ purpose: 'summary', calls: 2, openCalls: 1,
        localIncompleteCalls: 1, providerIncompleteCalls: 1 }))
      expect(before.prices).toEqual([{ activityId: material.input.callPrices.find(binding => binding.callStartActivityId === repair.activityId)!.priceActivityId,
        routeId: 1, fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }])
      expect(before.provider.groups).toContainEqual(expect.objectContaining({ quantities: {
        foreground: { uncachedInput: 21, cacheRead: 0, cacheWrite: 0, output: 9 },
        summary: { uncachedInput: 29, cacheRead: 0, cacheWrite: 0, output: 17 },
        decision: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } }))
      const db = new DatabaseSync(sessionPaths(root, child.id).databasePath, { readOnly: true })
      let inherited: Record<string, unknown>
      try {
        const calls = db.prepare('SELECT * FROM maintenance_calls ORDER BY startActivityId').all()
        expect(calls).toHaveLength(2)
        expect(calls[1]).toMatchObject({ startActivityId: repair.activityId, baseCallStartActivityId: first.activityId, endActivityId: null, endKind: null, endPullObserved: null })
        expect(db.prepare('SELECT * FROM call_cache_inputs WHERE callStartActivityId=?').get(repair.activityId)).toMatchObject({
          referenceStatus: repair.cache.referenceStatus, referenceInputHash: repair.cache.referenceInputHash, sharedPrefixTokens: repair.cache.sharedPrefixTokens })
        expect(db.prepare('SELECT 1 FROM foreground_requests WHERE startActivityId=?').get(excludedStart)).toBeUndefined()
        expect(db.prepare('SELECT status FROM summary_validation_targets').all()).toEqual([{ status: 'partial' }])
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        inherited = { calls, prices: db.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all(),
          local: db.prepare("SELECT * FROM local_measurements WHERE kind='call' ORDER BY activityId").all(),
          provider: db.prepare('SELECT * FROM provider_measurements ORDER BY activityId').all() }
        expect(inherited.local).toHaveLength(4); expect(inherited.provider).toHaveLength(4)
      } finally { db.close() }
      // Parent completion is strictly S-later. Original shared IDs do not fill the child's
      // inherited open call or accepted Summary after target construction/publication.
      repairPermit.resolve(); await parentSummaryDone.promise
      const unchanged = await f.ctx.shutter.readOverview(child.id)
      expect(unchanged.counts).toEqual(before.counts); expect(unchanged.statistics.summarizedBlocks).toBe(0)
      expect(unchanged.local).toEqual(before.local); expect(unchanged.provider).toEqual(before.provider)
      expect((await f.ctx.shutter.readOverview(parent.agent.id)).statistics.summarizedBlocks).toBe(1)
      child.followup(user('A real child request after the independently completed parent Summary.'))
      await child.whenIdle()
      const after = await f.settleForeground(child)
      expect(adapter.requests.filter(request => request.sessionId === child.id && request.purpose !== 'compaction')).toHaveLength(1)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 4, openCalls: 0 }))
      await writeFile(join(directory, 'summary-repair.json'), JSON.stringify({ boundary: material.input.boundary, selected, excludedStart,
        repairReference, starts, inherited, before, unchanged, after, events: f.events,
        requests: adapter.requests.map(({ signal: _signal, ...request }) => request) }, null, 2))
    } finally {
      measurementPermit.resolve(); firstPermit.resolve(); repairPermit.resolve()
      await stop(); await scope.dispose(); await parent.dispose(); await f.dispose()
      for (const { worker, receive } of observers) worker.off('message', receive)
      for (const hook of hooks) { await hook.join(); hook.restore() }
      for (const hook of measurementHooks) hook.mockRestore()
      observeNative = undefined
    }
  }, 60_000)

  it.each(['file', 'directory'] as const)('retains the complete target after %s sync failure and synchronizes that same target before SDK retry', async failureAt => {
    const { f, adapter, parent, selected, root, directory, caller } = await fixture('sync-retry-' + failureAt)
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-sync-retry-' + failureAt)
    const paths = sessionPaths(root, targetId), A = new Error('Injected actual target ' + failureAt + ' sync failure')
    const open = fsp.open.bind(fsp), order: string[] = []
    let armed = true, targetFileSynced = false
    vi.spyOn(fsp, 'open').mockImplementation(async (...input) => {
      const handle = await open(...input)
      if (input[0] === paths.databasePath || input[0] === root) {
        const sync = handle.sync.bind(handle), targetFile = input[0] === paths.databasePath
        handle.sync = async () => {
          if (armed && (failureAt === 'file' && targetFile || failureAt === 'directory' && !targetFile && targetFileSynced)) {
            armed = false
            throw A // Fault at the actual acquired FileHandle; close/exit proof stays real.
          }
          await sync()
          if (targetFile) { targetFileSynced = true; order.push('target file synced') }
          else if (targetFileSynced) order.push('target directory synced')
        }
      }
      return handle
    }); syncBuiltinESMExports()
    const source = f.ctx.get('shutter') as ShutterStartup, collect = vi.spyOn(source, 'collectForkSource')
    const stop = f.ctx.on('session/created', session => { if (session.id === targetId) order.push('SDK Session created') })
    try {
      await expect(f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })).rejects.toBe(A)
      expect(armed).toBe(false)
      expect(await f.ctx.sessionPersistence.stat(targetId)).toBeUndefined()
      expect(f.ctx.agents.get(targetId)).toBeUndefined()
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toEqual([])
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: targetId })).toEqual([])
      const guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Retained complete target lost its guard namespace')
      await guard.release()
      const failed = new DatabaseSync(paths.databasePath, { readOnly: true })
      let original: Record<string, unknown>
      try {
        original = { enrollment: failed.prepare('SELECT * FROM enrollments').all(), prices: failed.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all(),
          raw: failed.prepare('SELECT * FROM raw_events ORDER BY seq').all() }
        expect(original.enrollment).toHaveLength(1)
        expect(failed.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { failed.close() }
      expect(collect).toHaveBeenCalledTimes(1)
      parent.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent S advances after the retained complete target failed synchronization.' }] }))
      await parent.agent.whenIdle(); await f.ctx.shutter.readOverview(parent.agent.id)
      order.length = 0; targetFileSynced = false
      const child = await f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, selected.seq, { sessionId: targetId, agentOptions: route })
      const after = await f.ctx.shutter.readOverview(child.id)
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT * FROM enrollments').all()).toEqual(original.enrollment)
        expect(db.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all()).toEqual(original.prices)
        expect(db.prepare('SELECT * FROM raw_events WHERE seq<? ORDER BY seq').all(Number(selected.seq) + 1)).toEqual(original.raw)
      } finally { db.close() }
      expect(collect).toHaveBeenCalledTimes(1) // Retry uses original target commitments, no new parent S selection.
      await writeFile(join(directory, 'sync-retry.json'), JSON.stringify({ failureAt, order, original, after }, null, 2))
      expect(order).toEqual(['target file synced', 'target directory synced', 'SDK Session created'])
      child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual child request after same-target synchronization retry.' }] }))
      await child.whenIdle()
      expect(adapter.requests.filter(request => request.sessionId === targetId)).toHaveLength(1)
    } finally { await stop(); await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)

  it('adopts the actual new child route price for a real T-before-enrollment message and preserves live future options getters', async () => {
    const { f, adapter, parent, earlyMessage, root, directory, caller } = await fixture('early-root', undefined, true)
    const scope = createScope(caller.ctx, {}), targetId = SessionId('actual-early-child-root')
    try {
      if (earlyMessage === undefined) throw new Error('Actual early root has no original pre-enrollment message')
      const source = f.ctx.get('shutter') as ShutterStartup, C = rawCut(Number(earlyMessage.seq) + 1)
      const material = await source.collectForkSource(parent.agent.id, C)
      expect(material.input.boundary.T).toBeLessThan(material.input.boundary.source.enrollmentActivityId)
      const originalPrice = material.input.initializationRoot.price
      expect(material.input.initializationRoot.zeroGroups).toEqual([{ activityId: originalPrice.activityId,
        priceActivityId: originalPrice.activityId, routeId: originalPrice.rule.routeId, tierOrdinal: 0,
        compressibleTokens: 0, unpreparedWaitingTokens: 0, compressibleTokenCalls: 0, unpreparedTokenCalls: 0 }])
      expect(material.input.rawPrefix).toHaveLength(C)
      expect(material.input.rawPrefix[earlyMessage.seq]).toEqual(earlyMessage)
      const originalEvents = material.input.rawPrefix as readonly SessionEvent[] // Actual collector validated the public envelopes.
      let provider = 'actual-child-provider'
      const future = { get provider() { return provider }, model: 'fixed' }
      const creating = f.ctx.shutter.forkAgent(scope.ctx, parent.agent.id, earlyMessage.seq, { sessionId: targetId, agentOptions: future })
      provider = route.provider // Future SDK options stay live; the new root was fixed before any await.
      const child = await creating
      const before = await f.ctx.shutter.readOverview(child.id)
      expect(before.enrollmentActivityId).toBeGreaterThan(material.input.boundary.S)
      expect(before.enrollmentActivityId).not.toBe(material.input.initializationRoot.enrollment.activityId)
      expect(before.routes).toEqual([{ routeId: 1, provider: 'actual-child-provider', model: 'fixed' }])
      expect(before.prices).toHaveLength(1)
      expect(before.prices[0]!.activityId).toBeGreaterThan(material.input.boundary.S)
      expect(before.prices[0]!.activityId).not.toBe(originalPrice.activityId)
      expect(before.prices[0]).toMatchObject({ fixedCost: 5, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.4, missPrice: 0.5, outputPrice: 0.6 }] })
      expect(before.counts).toEqual([])
      expect((await f.ctx.shutter.readOverview(parent.agent.id)).prices[0]!.fixedCost).toBe(0)
      expect(child.session.inheritedEventCount).toBe(C)
      const db = new DatabaseSync(sessionPaths(root, child.id).databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT activityId FROM activities WHERE activityId IN (?,?)').all(
          material.input.initializationRoot.enrollment.activityId, originalPrice.activityId)).toEqual([])
        expect(db.prepare('SELECT seq,eventType,eventHash FROM raw_events WHERE seq<? ORDER BY seq').all(C)).toEqual(
          originalEvents.map(event => ({ seq: event.seq, eventType: event.type, eventHash: canonicalJsonHash(event).hash })))
        const raw = db.prepare('SELECT seq,eventHash FROM raw_events WHERE seq=?').get(earlyMessage.seq)!
        expect(raw.seq).toBe(earlyMessage.seq)
        expect(raw.eventHash).toBe(canonicalJsonHash(earlyMessage).hash)
        expect(db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n).toBe(1)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally { db.close() }
      child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Real first call uses the still-live SDK route getter' }] }))
      await child.whenIdle()
      expect(adapter.requests.filter(request => request.sessionId === child.id)).toHaveLength(1)
      expect(adapter.requests.find(request => request.sessionId === child.id)!.provider).toBe(route.provider)
      const after = await f.settleForeground(child)
      expect(after.prices[0]).toEqual(before.prices[0])
      expect(after.routes).toContainEqual({ routeId: 2, provider: route.provider, model: route.model })
      const newPrice = after.prices[1]!
      expect(newPrice).toMatchObject({ routeId: 2, fixedCost: 0,
        tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] })
      expect(newPrice.activityId).toBeGreaterThan(before.prices[0]!.activityId)
      expect(after.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
      const billing = new DatabaseSync(sessionPaths(root, child.id).databasePath, { readOnly: true })
      try {
        expect(billing.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').all()).toEqual([
          { priceActivityId: newPrice.activityId, tierOrdinal: 0, uncachedInput: 7, cacheRead: 0, cacheWrite: 0, output: 3 }])
        expect(billing.prepare("SELECT priceActivityId,tierOrdinal FROM local_measurements WHERE kind='call'").all()).toEqual([
          { priceActivityId: newPrice.activityId, tierOrdinal: 0 }])
      } finally { billing.close() }
      const owner = findStorageOwnerForAgent(child)!
      await scope.dispose()
      const closure = await owner.closed
      expect(closure).toEqual({ release: 'released', errors: [] })
      expect(getStorageFaultRetention().read({ canonicalRoot: root, sessionId: child.id })).toEqual([])
      await writeFile(join(directory, 'early-root.json'), JSON.stringify({ boundary: material.input.boundary,
        initializationRoot: material.input.initializationRoot, before, after, earlyMessage, closure, events: f.events }, null, 2))
    } finally { await scope.dispose(); await parent.dispose(); await f.dispose() }
  }, 40_000)
})
