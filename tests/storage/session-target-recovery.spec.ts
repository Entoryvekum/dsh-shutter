import { testSession } from '../test-session.js'
import { fixtureDirectory } from '../fixture-directory.js'
import fsp from 'node:fs/promises'
import { createWriteStream, appendFileSync } from 'node:fs'
import { fork } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { backup, DatabaseSync } from 'node:sqlite'
import type { Worker, WorkerOptions } from 'node:worker_threads'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OwnerCoordinator } from '../../src/storage/core/owner.js'
import { rawCut } from '../../src/storage/primitives.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { adoptBefore } from '../../src/storage/maintenance/applications.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { createStartupTestContext } from '../startup-context.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'
import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'
import type { NativeInstanceHook } from './fixtures/real-resource-hooks.mjs'
import type { StoreRequest } from '../../src/storage/core/command-protocol.js'
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import type { ReconstructionSourceOptions } from '../../src/storage/reconstruction/reconstruction-source.js'

const sourceBoundary = vi.hoisted(() => ({ observe: undefined as ((source: ReconstructionSourceResource, options: ReconstructionSourceOptions) => void) | undefined }))
const sqlBoundary = vi.hoisted(() => ({
  active: new Set<Worker>(), constructions: 0,
  observe: undefined as ((worker: Worker, options: WorkerOptions | undefined) => void) | undefined,
}))
vi.mock('../../dist/storage/reconstruction/reconstruction-source.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/reconstruction/reconstruction-source.js')>()
  return { ...actual, openReconstructionSource(options: ReconstructionSourceOptions) {
    const source = actual.openReconstructionSource(options)
    sourceBoundary.observe?.(source, options)
    return source
  } }
})
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { observeRealConstructor } = await import('./fixtures/real-resource-hooks.mjs')
  return { ...actual, Worker: observeRealConstructor(actual.Worker, (worker, [url, options]) => {
    if (String(url) !== new URL('../../dist/storage/worker.js', import.meta.url).href) return
    sqlBoundary.active.add(worker)
    worker.once('exit', () => sqlBoundary.active.delete(worker))
    if (options?.workerData?.role === 'construct-target') sqlBoundary.constructions++
    sqlBoundary.observe?.(worker, options)
  }) }
})

const { recoverOwnedSessionTarget } = await import(new URL('../../dist/storage/reconstruction/session-target-recovery.js', import.meta.url).href) as typeof import('../../src/storage/reconstruction/session-target-recovery.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { getStorageFaultRetention } = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')
const cleanupErrors: unknown[] = [], unproven: unknown[] = []
afterEach(() => { vi.restoreAllMocks(); expect(cleanupErrors).toEqual([]); expect(unproven).toEqual([]) })

function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

/** An actual factory owns this one restored writer. No followup/model is issued. Its
 * public checkpoint/read, constructor marker and direct append provide this gap source. */
async function appendOwnedGap(ctx: Context, events: readonly SessionEvent[], header: SessionHeader): Promise<SessionEvent[]> {
  const caller = ctx.plugin({ inject: ['agents', 'sessionPersistence', 'sessions'], apply() {} })
  let handle: Awaited<ReturnType<typeof caller.ctx.agents.resume>> | undefined
  let value: SessionEvent[] | undefined, failure: { cause: unknown } | undefined
  const cleanup: unknown[] = []
  try {
    await caller.await()
    handle = await caller.ctx.agents.resume({ resumeSessionId: header.id })
    expect(handle.agent.session.seq).toBe(events.length + 1)
    const appended = handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'actual open gap after the durable end tag' }] }), { surfaceOp: 'append' })
    expect(await caller.ctx.sessions.flush(handle.agent.session)).toBe(true)
    const reader = await caller.ctx.sessionPersistence.open(header.id, 'read')
    let work: { cause: unknown } | undefined
    try {
      const body = await reader.read(0)
      expect({ ...reader.header, delegationDepth: reader.header.delegationDepth ?? 0 }).toEqual({ ...header, delegationDepth: header.delegationDepth ?? 0 })
      expect(reader.inheritedEventCount).toBe(0)
      expect(body.events.slice(0, events.length)).toEqual(events)
      expect(body.events.slice(events.length).map(event => event.type)).toEqual(['session/end-seed', 'user/message'])
      expect(body.events[events.length]).toMatchObject({ seq: events.length, data: {} })
      expect(body.events.at(-1)).toEqual(appended)
      value = [...body.events]
    } catch (cause) { work = { cause }; throw cause }
    finally {
      try { await reader.close() }
      catch (cause) {
        if (work !== undefined) throw new AggregateError([work.cause, cause], 'Actual gap read and close failed', { cause: work.cause })
        throw cause
      }
    }
  } catch (cause) { failure = { cause } }
  finally {
    try { await handle?.dispose() } catch (cause) { cleanup.push(cause) }
    try { await caller.dispose() } catch (cause) { cleanup.push(cause) }
  }
  if (failure !== undefined) {
    if (cleanup.length !== 0) throw new AggregateError([failure.cause, ...cleanup], 'Actual gap writer cleanup failed', { cause: failure.cause })
    throw failure.cause
  }
  if (cleanup.length !== 0) throw new AggregateError(cleanup, 'Actual gap writer cleanup failed', { cause: cleanup[0] })
  expect(ctx.agents.get(header.id)).toBeUndefined(); expect(ctx.sessions.get(header.id)).toBeUndefined()
  return value!
}

/** Actual domain facts, public JSONL create/append/flush, actual resumed DSH owner and
 * actual finite SQL/file workers. Model/token observations are controlled counterparts;
 * this fixture does not publish a runtime or claim final initializer/pending recovery. */
async function fixture(options: { cut?: number; gap?: boolean; preEnrollment?: boolean; diverge?: 'body' | 'last-receipt'; damage?: 'missing-start' | 'missing-end' | 'wrong-hash' | 'wrong-number' | 'bad-content'; damageCarrier?: boolean; recovery?: boolean; product?: 'complete' | 'partial'; receipts?: boolean } = {}) {
  const source = await targetConstructionFixture()
  let lastReceipt: number | undefined
  if (options.receipts) {
    // Hidden system receipts require an actual known lifecycle position in the official
    // format graph. Domain-only fixtures intentionally do not supply a driver position.
    source.ordinary(source.session.append('turn/start', { turn: 1 }))
    source.ordinary(source.session.append('step/start', { turn: 1, step: 1 }))
    // This domain fixture intentionally has no protected system head. Select its real
    // prepared visible carrier instead of claiming an invalid hidden-system history.
    const task = source.task(undefined, undefined, undefined, true)
    const d = source.completeTask(task, task.choices.map(choice => ({ ...choice, targetRepresentation: 'minimal', retentionLevel: 1 }))).d
    adoptBefore(source.db, source.reading(d))
    source.receipt(d); lastReceipt = source.receipt(d).acceptance.raw.seq
  }
  let original = Array.from({ length: source.session.seq }, (_, seq) => source.events.get(seq)!)
  let prefixDatabase: DatabaseSync | undefined, header = source.session.header
  if (options.preEnrollment) {
    const paths = sessionPaths(await materializeStorageRoot(join(source.paths.canonicalRoot, 'pre-enrollment-source')), source.paths.sessionId)
    const session = testSession(SessionId(paths.sessionId)), events: SessionEvent[] = [], clock = vi.spyOn(Date, 'now'), origin = session.header.createdAt
    let tick = 0
    try {
      // Real SDK append, controlled strictly increasing source timestamps. The resume
      // repair uses the last surviving event time, so its closer cannot accidentally
      // equal the original later end merely because all five appends shared one ms.
      clock.mockImplementation(() => origin + ++tick)
      events.push(session.append('turn/start', { turn: 1 }), session.append('step/start', { turn: 1, step: 1 }),
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('actual pre-enrollment prefix') }, { surfaceOp: 'append' }),
        session.append('step/end', { turn: 1, step: 1 }), session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    } finally { clock.mockRestore() }
    prefixDatabase = new DatabaseSync(paths.databasePath, { readBigInts: true, enableForeignKeyConstraints: true })
    initializeSession(prefixDatabase, paths, 'decision-meter', prepareInitialization({ rawEvents: events,
      routes: [{ provider: 'p', model: 'm', price: source.price }] }))
    original = events; header = session.header
  }
  const sourceDatabase = prefixDatabase ?? source.db
  const enrollment = Number(sourceDatabase.prepare('SELECT activityId FROM enrollments').get()!.activityId)
  const priceId = Number(sourceDatabase.prepare('SELECT activityId FROM price_adoptions ORDER BY activityId LIMIT 1').get()!.activityId)
  let events = structuredClone(original.slice(0, options.cut ?? original.length))
  const divergence = options.diverge === 'body'
    ? events.find(event => event.type === 'user/message' && readBlockTag(event.data) === undefined)!.seq
    : options.diverge === 'last-receipt' ? lastReceipt! : undefined
  if (divergence !== undefined) {
    const event = events[divergence]
    if (event?.type === 'user/message') events[divergence] = { ...event, data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'persisted alternate surviving branch' }] }) }
    else if (event?.type === 'system/message') events[divergence] = { ...event, data: { ...event.data, message: createSystemMessage('ordinary system replacement without a Shutter carrier') } }
    else throw new Error('Fixture divergence requires a real message')
  }
  if (options.damage !== undefined) {
    const ending = options.damage === 'missing-end' || options.damage === 'wrong-hash'
    const event = events.find(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === (ending ? 'shutter-block-end' : 'shutter-block-start'))!
    if (event.type !== 'user/message') throw new Error('Expected an actual original management tag')
    const tag = readBlockTag(event.data)!
    const data = options.damage === 'missing-start' || options.damage === 'missing-end'
      ? createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary text replaced a required original tag' }] })
      : options.damage === 'wrong-hash' ? createBlockEnd({ ...tag, kind: 'shutter-block-start', hash: Buffer.alloc(32, 97).toString('base64url') })
      : options.damage === 'wrong-number' ? createBlockStart(9, tag.hash)
      : { ...event.data, content: [{ type: 'text' as const, text: 'corrupt management tag content' }] }
    events[event.seq] = { ...event, data }
  }
  if (options.damageCarrier) {
    const event = events[lastReceipt!]
    if (event?.type !== 'user/message' || event.data.source.kind !== 'shutter-block-representation') throw new Error('Expected an actual visible authorized receipt')
    events[event.seq] = { ...event, data: { ...event.data, source: { ...event.data.source, hash: 'damaged-but-still-shutter' } } }
  }
  const f = await createStartupTestContext(false)
  const writer = { closeStarted: 0, closeFinished: 0 }
  const realOpen = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
  f.ctx.sessionPersistence.open = async (...args) => {
    const opened = await realOpen(...args)
    if (opened.access === 'write') {
      const close = opened.close.bind(opened)
      opened.close = async () => { writer.closeStarted++; await close(); writer.closeFinished++ }
    }
    return opened
  }
  let owner: OwnerCoordinator | undefined, handle: Awaited<ReturnType<typeof f.ctx.agents.resume>> | undefined
  let guard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
  async function close() {
    let released = true
    if (handle !== undefined) {
      try { await handle.dispose() } catch (cause) { cleanupErrors.push(cause) }
      try { if (owner !== undefined && (await owner.closed).release !== 'released') released = false } catch (cause) { released = false; cleanupErrors.push(cause) }
    } else if (guard !== undefined) { try { await guard.release() } catch (cause) { released = false; cleanupErrors.push(cause) } }
    if (prefixDatabase !== undefined) {
      try { prefixDatabase.close(); prefixDatabase = undefined } catch (cause) { released = false; cleanupErrors.push(cause) }
    }
    if (prefixDatabase === undefined) { try { await source.close() } catch (cause) { cleanupErrors.push(cause) } }
    if (!released) unproven.push({ f, source, owner, guard, handle })
    else { try { await f.dispose() } catch (cause) { cleanupErrors.push(cause) } }
  }
  try {
    const persisted = await f.ctx.sessionPersistence.create(header)
    try { await persisted.append(events); await persisted.flush() } finally { await persisted.close() }
    if (options.gap) events = await appendOwnedGap(f.ctx, events, header)
    const root = await materializeStorageRoot(join(f.storageRoot, 'same-session-target')), paths = sessionPaths(root, source.paths.sessionId)
    await backup(sourceDatabase, options.recovery ? paths.recoveryPath : paths.databasePath)
    if (options.product === 'complete') await backup(sourceDatabase, paths.databasePath)
    if (options.product === 'partial') await fsp.writeFile(paths.databasePath, 'unfinished formal product')
    guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Formal recovery failed to acquire its real target guard')
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId(source.paths.sessionId), setup(_scope, agent) {
      owner = installStorageOwner({ agent, canonicalRoot: root, persistenceIdentity: f.ctx.sessionPersistence.identity, guard: guard! })
    } })
    return { ...f, source, original, events, divergence, lastReceipt, enrollment, priceId, root, paths, guard, owner: owner!, handle, close, writer,
      run: (signal?: AbortSignal) => recoverOwnedSessionTarget(owner!, { meterSignature: 'decision-meter' }, signal),
      async open() {
        const binding = claimStorageBinding(owner!, held => SessionStore.open({ guard: held, meterSignature: 'decision-meter' }))
        await binding.prepareResources()
        return binding
      } }
  } catch (cause) { await close(); throw cause }
}

describe('single public-prefix owned target recovery', () => {
  it('returns its file slot after pure construction preparation rejects and can retry the same authority without a false fault', async () => {
    const f = await fixture({ diverge: 'body' }), before = sqlBoundary.constructions
    const sources: ReconstructionSourceResource[] = [], restore: (() => void)[] = []
    try {
      sourceBoundary.observe = (source, options) => {
        if (options.guard.paths.canonicalRoot !== f.root || options.guard.paths.sessionId !== f.paths.sessionId) return
        sources.push(source) // Record the actual returned source before its own negative DTO fault.
        const read = source.readReconstructionSourceBatch.bind(source)
        const corrupt = vi.spyOn(source, 'readReconstructionSourceBatch').mockImplementation(async input => {
          const value = await read(input)
          return value.kind === 'initialization-root' ? { ...value,
            inheritanceOwners: [...value.inheritanceOwners, { ownerSessionId: value.boundary.source.sessionId, rawEnd: value.boundary.C }] } : value
        })
        restore.push(() => corrupt.mockRestore())
      }
      await expect(f.run()).rejects.toThrow('Source cannot inherit its own owner identity')
      expect(sources).toHaveLength(1)
      expect(await sources[0]!.closed).toEqual({ release: 'released', errors: [] })
      expect(sqlBoundary.constructions - before).toBe(0)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
      expect((await fsp.stat(f.paths.recoveryPath)).isFile()).toBe(true)
      sourceBoundary.observe = undefined
      for (const undo of restore) undo()
      const recovered = await f.run()
      expect(recovered.acceptedRawEnd).toBe(f.divergence)
      expect(sqlBoundary.constructions - before).toBe(1)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const next = await f.open()
      expect((await next.drain()).release).toBe('released')
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally {
      await f.close()
      sourceBoundary.observe = undefined
      for (const undo of restore) undo()
    }
  })

  it('returns the one detached D and leaves aligned SQL untouched before a successor Binding claims', async () => {
    const f = await fixture(), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let reads = 0, closes = 0
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...args) => { reads++; return read(...args) }
        handle.close = async () => { closes++; await close() }
        return handle
      })
      const before = await fsp.readFile(f.paths.databasePath), value = await f.run()
      expect({ reads, closes }).toEqual({ reads: 1, closes: 1 })
      expect(value.acceptedRawEnd).toBe(f.original.length)
      expect(value.read.eventState).toBe('detached')
      expect(value.read.events.slice(0, f.original.length)).toEqual(f.original)
      expect(Object.keys(value.read.events[0]!)).toEqual(Object.keys(f.original[0]!))
      expect(await fsp.readFile(f.paths.databasePath)).toEqual(before)
      const next = await f.open()
      try { expect(await next.store.readRawRefs({ fromSeq: 0 as never, toSeq: value.acceptedRawEnd })).toHaveLength(f.original.length) }
      finally { expect((await next.drain()).release).toBe('released') }
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { await f.close() }
  })

  it.each(['drop', 'diverge', 'early-empty'] as const)('reconstructs from the same public D with a real target TX and file handoff (%s)', async kind => {
    const source = await targetConstructionFixture()
    const size = source.session.seq
    await source.close()
    const f = await fixture(kind === 'early-empty' ? { cut: 0 } : kind === 'drop' ? { cut: Math.max(0, size - 2) } : { diverge: 'body' })
    try {
      const result = await f.run()
      const C = kind === 'early-empty' ? 0 : kind === 'drop' ? f.events.length : f.divergence!
      expect(result.acceptedRawEnd).toBe(C)
      expect(result.read.events.slice(0, f.events.length)).toEqual(f.events)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const next = await f.open()
      try {
        const refs = await next.store.readRawRefs({ fromSeq: 0 as never, toSeq: rawCut(C) })
        expect(refs).toHaveLength(C)
        const identity = await next.ready
        expect(identity.sessionId).toBe(f.paths.sessionId); expect(identity.meterSignature).toBe('decision-meter')
      } finally { expect((await next.drain()).release).toBe('released') }
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { await f.close() }
  })

  it.each([1, 2, 3, 4, 6, 7])('allows the real durable cut %s at an open start/body or actual closed end', async cut => {
    const f = await fixture({ cut })
    try {
      const result = await f.run()
      expect(result.acceptedRawEnd).toBe(cut)
      expect(result.read.events.slice(0, cut)).toEqual(f.events)
      const next = await f.open()
      try { expect((await next.ready).enrollmentActivityId).toBe(f.enrollment) }
      finally { expect((await next.drain()).release).toBe('released') }
    } finally { await f.close() }
  })

  it('rejects a real ordinary append after the last surviving end without repairing or replacing valid source facts', async () => {
    const f = await fixture({ cut: 3, gap: true })
    try {
      const original = await fsp.readFile(f.paths.databasePath)
      const constructions = sqlBoundary.constructions
      await expect(f.run()).rejects.toThrow('before its successor start')
      expect(await fsp.readFile(f.paths.databasePath)).toEqual(original)
      expect(sqlBoundary.constructions).toBe(constructions)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
      const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
      try {
        const read = await reader.read(0)
        expect(read.events.slice(0, f.events.length)).toEqual(f.events)
        expect(read.events.filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start')).toHaveLength(1)
      } finally { await reader.close() }
    } finally { await f.close() }
  })

  it.each([0, 3])('preserves the actual original enrollment/price when C=%s precedes the original enrollment', async cut => {
    const f = await fixture({ preEnrollment: true, cut })
    try {
      const value = await f.run()
      expect(value.acceptedRawEnd).toBe(cut)
      expect(value.read.events.slice(0, cut)).toEqual(f.events)
      const next = await f.open()
      try {
        expect((await next.ready).enrollmentActivityId).toBe(f.enrollment)
        const context = await next.store.captureContext({ rawEnd: rawCut(cut), blockNumbers: [] })
        expect(context.firstManagedRawBoundary).toBe(cut)
        expect(context.blocks).toEqual([])
        const root = await next.store.captureReconstructionSource({ rawEnd: rawCut(cut) })
        const material = await next.store.readReconstructionSourceBatch({ kind: 'initialization-root', boundary: root })
        if (material.kind !== 'initialization-root') throw new Error('Expected actual inherited root source')
        expect(material.root.enrollment.activityId).toBe(f.enrollment)
        expect(material.root.price.activityId).toBe(f.priceId)
        expect(material.root.price.rule.tiers).toEqual(f.source.price.tiers)
        expect(material.root.zeroGroups.every(group => group.compressibleTokens === 0 && group.unpreparedWaitingTokens === 0
          && group.compressibleTokenCalls === 0 && group.unpreparedTokenCalls === 0)).toBe(true)
      } finally { expect((await next.drain()).release).toBe('released') }
    } finally { await f.close() }
  })

  it.each(['complete', 'partial'] as const)('treats recovery as authority over a %s formal product and closes source/constructor before deleting it', async product => {
    const f = await fixture({ recovery: true, product })
    try {
      const value = await f.run()
      expect(value.acceptedRawEnd).toBe(f.original.length)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const next = await f.open(); expect(await next.ready).toMatchObject({ sessionId: f.paths.sessionId })
      expect((await next.drain()).release).toBe('released')
    } finally { await f.close() }
  })

  it('holds the single file slot through an already issued public read, while caller cancellation stops later work', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>(), cancel = new AbortController()
    const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let closes = 0
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...args) => { const result = await read(...args); entered.resolve(); await deliver.promise; return result }
        handle.close = async () => { closes++; await close() }
        return handle
      })
      const actual = f.run(cancel.signal), actualState = pending(actual), waiter = waitForExecution(actual, cancel.signal)
      await entered.promise; cancel.abort(new Error('caller stopped its wait'))
      await expect(waiter).rejects.toBe(cancel.signal.reason)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(actualState.settled).toBe(false); expect(closes).toBe(0)
      expect(() => claimStorageBinding(f.owner, held => SessionStore.open({ guard: held, meterSignature: 'decision-meter' }))).toThrow('files are occupied')
      deliver.resolve(); await expect(actual).rejects.toBe(cancel.signal.reason); expect(closes).toBe(1)
      const next = await f.open(); expect((await next.drain()).release).toBe('released')
    } finally { deliver.resolve(); await f.close() }
  })

  it('waiter-only abort leaves the one actual recovery running through public close and handoff', async () => {
    const f = await fixture({ diverge: 'body' }), readEntered = Promise.withResolvers<void>(), deliverRead = Promise.withResolvers<void>()
    const closeEntered = Promise.withResolvers<void>(), deliverClose = Promise.withResolvers<void>(), cancel = new AbortController()
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let actual: Promise<unknown> | undefined
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h), close = h.close.bind(h)
        h.read = async (...args) => { const value = await read(...args); readEntered.resolve(); await deliverRead.promise; return value }
        h.close = async () => { closeEntered.resolve(); await deliverClose.promise; await close() }
        return h
      })
      actual = f.run() // Caller cancellation belongs only to the waiter, never this operation.
      const state = pending(actual), waiter = waitForExecution(actual, cancel.signal)
      await readEntered.promise; cancel.abort(new Error('Stop only the recovery waiter'))
      await expect(waiter).rejects.toBe(cancel.signal.reason)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false)
      deliverRead.resolve(); await closeEntered.promise
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(f.writer.closeStarted).toBe(0)
      expect(() => claimStorageBinding(f.owner, held => SessionStore.open({ guard: held, meterSignature: 'decision-meter' }))).toThrow('files are occupied')
      deliverClose.resolve()
      const result = await actual as Awaited<ReturnType<typeof f.run>>
      expect(result.acceptedRawEnd).toBe(f.divergence)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { deliverRead.resolve(); deliverClose.resolve(); await Promise.allSettled(actual === undefined ? [] : [actual]); await f.close() }
  })

  it('actual DSH closing keeps the exclusive slot and writer open until its already issued read and close retire', async () => {
    const f = await fixture(), readEntered = Promise.withResolvers<void>(), deliverRead = Promise.withResolvers<void>()
    const closeEntered = Promise.withResolvers<void>(), deliverClose = Promise.withResolvers<void>(), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let actual: Promise<unknown> | undefined, closing: Promise<unknown> | undefined
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h), close = h.close.bind(h)
        h.read = async (...args) => { const value = await read(...args); readEntered.resolve(); await deliverRead.promise; return value }
        h.close = async () => { closeEntered.resolve(); await deliverClose.promise; await close() }
        return h
      })
      actual = f.run(); const state = pending(actual)
      void actual.catch(() => undefined)
      await readEntered.promise
      closing = f.handle.dispose(); const stopped = pending(closing)
      await new Promise<void>(resolve=>{if(f.owner.signal.aborted)resolve();else f.owner.signal.addEventListener('abort',()=>resolve(),{once:true})})
      expect(f.owner.signal.aborted).toBe(true)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(stopped.settled).toBe(false); expect(f.writer.closeStarted).toBe(0)
      deliverRead.resolve(); await closeEntered.promise
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(stopped.settled).toBe(false); expect(f.writer.closeStarted).toBe(0)
      deliverClose.resolve(); await expect(actual).rejects.toBe(f.owner.signal.reason)
      await closing
      expect((await f.owner.closed).release).toBe('released')
      expect(f.writer).toEqual({ closeStarted: 1, closeFinished: 1 })
      const acquired = await tryAcquireTargetGuard(f.paths, true); expect(acquired).toBeDefined(); await acquired!.release()
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { deliverRead.resolve(); deliverClose.resolve(); await Promise.allSettled([...(actual === undefined ? [] : [actual]), ...(closing === undefined ? [] : [closing])]); await f.close() }
  })

  it.each(['recovery', 'divergence'] as const)("reuses this operation's full raw comparison for %s without querying [0,R) twice", async mode => {
    const f = await fixture(mode === 'recovery' ? { recovery: true } : { diverge: 'body' }), messages: StoreRequest[] = []
    const hooks: NativeInstanceHook[] = [], sources: Worker[] = []
    try {
      sqlBoundary.observe = (worker, options) => {
        if (options?.workerData?.role !== 'reconstruction-source' || options.workerData.paths.canonicalRoot !== f.root
          || options.workerData.paths.sessionId !== f.paths.sessionId) return
        sources.push(worker)
        hooks.push(hookInstanceMethod(worker, 'postMessage', { before([message]) { messages.push(structuredClone(message)) } }))
      }
      const value = await f.run()
      expect(value.acceptedRawEnd).toBe(mode === 'recovery' ? f.original.length : f.divergence)
      expect(sources).toHaveLength(1)
      expect(sqlBoundary.active.has(sources[0]!)).toBe(false)
      expect(messages.filter(message => message.kind === 'read-raw-refs').map(message => message.input)).toEqual([{ fromSeq: 0, toSeq: f.original.length }])
    } finally {
      await f.close()
      for (const hook of hooks) { await hook.join(); hook.restore() }
      sqlBoundary.observe = undefined
    }
  })

  it.runIf(process.platform !== 'win32').each(['public-close', 'public-read-close', 'source-close', 'constructor-no-ack', 'source-diagnostic', 'waiter-commit'] as const)(
    'joins the actual coordinator %s boundary, retaining only unproven resources through host exit and GC', async mode => {
      const logs = join(fixtureDirectory, `recovery-coordinator-${mode}-${process.versions.node}-${randomUUID()}`)
      await fsp.mkdir(logs, { recursive: true })
      const f = await fixture({ diverge: 'body' }), persistenceRoot = join(logs, 'sessions')
      const paths = sessionPaths(await materializeStorageRoot(join(logs, 'management')), f.paths.sessionId), C = f.divergence!
      try {
        // Close the preparing DSH writer before handing its real durable log to the
        // independent formal process. This is controlled source setup, not a fake resume.
        await f.handle.dispose(); expect((await f.owner.closed).release).toBe('released')
        await fsp.cp(join(dirname(f.storageRoot), 'sessions'), persistenceRoot, { recursive: true })
        await fsp.copyFile(f.paths.databasePath, paths.databasePath)
        const guard = await tryAcquireTargetGuard(paths, false); expect(guard).toBeDefined(); await guard!.release()
      } finally { await f.close() }
      const dataPath = join(logs, 'read-owned-resource.bin'), secondModule = join(logs, 'second-module')
      await fsp.writeFile(dataPath, 'actual recovery read resource')
      await fsp.cp(new URL('../../dist/', import.meta.url), join(secondModule, 'dist'), { recursive: true })
      await fsp.writeFile(join(logs, 'package.json'), '{"type":"module"}')
      // HMR intentionally shares the one real host SDK. This is not a pack/install proof.
      await fsp.symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondModule, 'node_modules'), 'dir')
      const input = { logs, paths, persistenceRoot, dataPath, secondModule, mode, C }, hashes: Record<string, string> = {}
      for (const name of ['core/owner', 'reconstruction/session-target-recovery', 'session-reader', 'core/fault-retention', 'core/target-guard', 'target-construction', 'worker']) {
        hashes[name] = createHash('sha256').update(await fsp.readFile(new URL(`../../dist/storage/${name}.js`, import.meta.url))).digest('hex')
      }
      const childURL = new URL('./fixtures/recovery-coordinator-child.mjs', import.meta.url)
      const preload = new URL('./fixtures/recovery-coordinator-preload.mjs', import.meta.url), execArgv = ['--expose-gc', '--import', preload.href]
      await fsp.writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, cwd: process.cwd(), node: process.version, execPath: process.execPath, platform: process.platform,
        execArgv, child: fileURLToPath(childURL), hashes, preloadHash: createHash('sha256').update(await fsp.readFile(preload)).digest('hex'),
        scope: 'Real JSONL/Guard/Owner/file coordinator/source and constructor workers; native close injection or controlled public read-owned FD, not natural OS close error; no model/Native billing/final runtime publication' }, null, 2))
      const child = fork(childURL, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      const owned = ownConstructionChild(child, createWriteStream(join(logs, 'stdout.log')), createWriteStream(join(logs, 'stderr.log')))
      const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
      child.on('message', message => record('from-child', message))
      const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
      const next = async (kind: string) => { const value = await owned.next(); if (value.kind === 'failed') throw new Error(value.message); expect(value.kind).toBe(kind); return value }
      const unresolved = !['source-diagnostic', 'waiter-commit'].includes(mode)
      const probe = async (busy: boolean) => {
        if (busy) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
        else { const guard = await tryAcquireTargetGuard(paths, true); expect(guard).toBeDefined(); await guard!.release() }
        if (mode.startsWith('public-')) {
          const data = await fsp.open(dataPath, 'r')
          try { if (busy) await expect(tryLockExclusive(data.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) }); else await tryLockExclusive(data.fd) }
          finally { await data.close() }
        }
        record('probe', { guardBusy: busy, ...(mode.startsWith('public-') ? { fdBusy: busy } : {}) })
      }
      let closing: Awaited<ReturnType<typeof owned.close>> | undefined
      try {
        const entered = await next('entered')
        if (mode === 'waiter-commit') expect(entered).toMatchObject({ waiterRejected: true, commits: 1, nativeClosed: 0 })
        await probe(true); send('release')
        const retired = await next('retired')
        expect(retired).toMatchObject({ ownerRelease: unresolved ? 'unproven' : 'released', dshDisposal: 'returned', originalA: true, originalB: true })
        if (mode === 'source-close') expect(retired).toMatchObject({ nativeClosed: -1, workerExits: 1, closeCalls: 1, error: 'Actual recovery source native close B' })
        if (mode === 'constructor-no-ack') expect(retired).toMatchObject({ nativeClosed: 1, workerExits: 1, closeCalls: 1 })
        if (mode === 'public-close') expect(retired.error).toBe('Actual recovery public read close B')
        if (mode === 'public-read-close') expect(retired.error).toBe('Actual recovery public read A')
        if (mode === 'waiter-commit') expect(retired).toMatchObject({ error: null, acceptedRawEnd: C, nativeClosed: 1, workerExits: 1 })
        expect(retired.diagnostic.filter((item: { source: string }) => item.source === 'file-operation')).toHaveLength(unresolved ? 1 : 0)
        await probe(unresolved); send('gc')
        expect(await next('collected')).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: retired.diagnostic })
        await probe(unresolved)
        record('cleanup', { commands: ['release', 'finish'] }); closing = await owned.close()
        expect(closing).toMatchObject({ actual: { code: 0, signal: null }, exit: { code: 0, signal: null }, spawned: true, errors: [] })
        expect(await fsp.readFile(join(logs, 'stderr.log'), 'utf8')).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
        await probe(false)
      } finally {
        closing ??= await owned.close()
        await fsp.writeFile(join(logs, 'actual-exit.json'), JSON.stringify(closing, null, 2))
      }
    })

  it('refuses an old Binding still owning SQL rather than nesting file ownership or closing it implicitly', async () => {
    const f = await fixture()
    try {
      const old = await f.open()
      expect(() => f.run()).toThrow('binding is occupied')
      expect(await old.store.readIdentity()).toEqual(await old.ready)
      expect((await old.drain()).release).toBe('released')
      expect((await f.run()).acceptedRawEnd).toBe(f.original.length)
    } finally { await f.close() }
  })

  it('uses an actual authorized receipt/full carrier hash as the ordinary anchor without scanning earlier raw metadata', async () => {
    const f = await fixture({ receipts: true }), messages: StoreRequest[] = []
    const hooks: NativeInstanceHook[] = [], sources: Worker[] = []
    try {
      sqlBoundary.observe = (worker, options) => {
        if (options?.workerData?.role !== 'reconstruction-source' || options.workerData.paths.canonicalRoot !== f.root
          || options.workerData.paths.sessionId !== f.paths.sessionId) return
        sources.push(worker)
        hooks.push(hookInstanceMethod(worker, 'postMessage', { before([message]) { messages.push(structuredClone(message)) } }))
      }
      const value = await f.run()
      expect(value.acceptedRawEnd).toBe(f.original.length)
      expect(sources).toHaveLength(1)
      expect(sqlBoundary.active.has(sources[0]!)).toBe(false)
      expect(messages.filter(message => message.kind === 'read-recovery-anchor')).toHaveLength(1)
      expect(messages.filter(message => message.kind === 'read-raw-refs')).toEqual([])
      expect(messages.some(message => message.kind === 'read-reconstruction-source-batch')).toBe(false)
      expect(messages.some(message => message.kind === 'read-payloads')).toBe(false)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally {
      await f.close()
      for (const hook of hooks) { await hook.join(); hook.restore() }
      sqlBoundary.observe = undefined
    }
  })

  it('rejects a promised receipt whose equal public hash no longer decodes as the genuine carrier', async () => {
    const f = await fixture({ receipts: true, diverge: 'last-receipt' }), last = f.lastReceipt!
    try {
      const db = new DatabaseSync(f.paths.databasePath)
      try {
        // Explicit foreign corruption bypasses the real immutability trigger, then restores
        // its exact DDL. This is not a supported write/guard operation or a format upgrade.
        const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='raw_events_immutable'").get()!
        db.exec('DROP TRIGGER raw_events_immutable')
        try { db.prepare('UPDATE raw_events SET eventHash=? WHERE seq=?').run(canonicalJsonHash(f.events[last]).hash, last) }
        finally { db.exec(String(trigger.sql)) }
      }
      finally { db.close() }
      await expect(f.run()).rejects.toThrow('not its genuine replacement carrier')
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.close() }
  })

  it('rejects a damaged replacement carrier before changing the authoritative namespace', async () => {
    const f = await fixture({ receipts: true, damageCarrier: true })
    try {
      const before = await fsp.readFile(f.paths.databasePath)
      const outcome = await f.run().then(value => ({ value }), cause => ({ cause }))
      const after = await fsp.readFile(f.paths.databasePath)
      const logs = join(fixtureDirectory, `recovery-damaged-carrier-${randomUUID()}`)
      await fsp.mkdir(logs, { recursive: true })
      await fsp.writeFile(join(logs, 'authority-before.sqlite'), before)
      await fsp.writeFile(join(logs, 'formal-after.sqlite'), after)
      await fsp.writeFile(join(logs, 'observation.json'), JSON.stringify({ node: process.version, paths: f.paths, original: f.original, durable: f.events,
        beforeHash: createHash('sha256').update(before).digest('hex'), afterHash: createHash('sha256').update(after).digest('hex'),
        ...('value' in outcome ? { returned: outcome.value } : { error: { name: outcome.cause.name, message: outcome.cause.message } }) }, null, 2))
      expect('cause' in outcome).toBe(true)
      expect(after).toEqual(before)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.close() }
  })

  it.each(['rename', 'rename-directory-sync', 'target-file-sync', 'recovery-unlink', 'post-unlink-directory-sync'] as const)(
    'keeps exact A and reenters from actual namespaces after %s fails', async mode => {
      const f = await fixture({ diverge: 'body' }), A = new Error('Actual recovery file boundary ' + mode)
      const rename = fsp.rename.bind(fsp), unlink = fsp.unlink.bind(fsp), open = fsp.open.bind(fsp)
      let moved = false, removed = false, injected = false
      try {
        const authority = await fsp.readFile(f.paths.databasePath)
        vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => {
          if (args[0] === f.paths.databasePath && mode === 'rename') { injected = true; throw A }
          await rename(...args); if (args[0] === f.paths.databasePath) moved = true
        })
        vi.spyOn(fsp, 'unlink').mockImplementation(async path => {
          if (path === f.paths.recoveryPath && mode === 'recovery-unlink') { injected = true; throw A }
          await unlink(path); if (path === f.paths.recoveryPath) removed = true
        })
        vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args), sync = handle.sync.bind(handle)
          handle.sync = async () => {
            if (!injected && moved && ((args[0] === f.paths.databasePath && mode === 'target-file-sync')
              || (args[0] === f.paths.canonicalRoot && mode === 'rename-directory-sync')
              || (args[0] === f.paths.canonicalRoot && removed && mode === 'post-unlink-directory-sync'))) { injected = true; throw A }
            await sync()
          }
          return handle
        })
        syncBuiltinESMExports()
        await expect(f.run()).rejects.toBe(A)
        expect(injected).toBe(true)
        if (!moved) expect(await fsp.readFile(f.paths.databasePath)).toEqual(authority)
        else if (!removed) expect(await fsp.readFile(f.paths.recoveryPath)).toEqual(authority)
        else await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
        // Actual IO has exited; a released diagnostic is not an unproven resource.
        expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
        vi.restoreAllMocks(); syncBuiltinESMExports()
        const retried = await f.run()
        expect(retried.acceptedRawEnd).toBe(f.divergence)
        expect(retried.read.events.slice(0, f.events.length)).toEqual(f.events)
        const next = await f.open(); expect((await next.drain()).release).toBe('released')
      } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); await f.close() }
    })

  it('does not hide committed SQL holes behind a different public length', async () => {
    const f = await fixture({ cut: 0 })
    try {
      const db = new DatabaseSync(f.paths.databasePath, { enableForeignKeyConstraints: false })
      try { db.prepare('DELETE FROM raw_events WHERE seq=?').run(1) } finally { db.close() }
      await expect(f.run()).rejects.toThrow('missing accepted seq')
      expect((await fsp.lstat(f.paths.databasePath)).isFile()).toBe(true)
      await expect(fsp.lstat(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.close() }
  })

  it.each(['missing-start', 'missing-end', 'wrong-hash', 'wrong-number', 'bad-content'] as const)(
    'rejects damaged required tags before changing the authoritative namespace (%s)', async damage => {
      const f = await fixture({ damage })
      try {
        const before = await fsp.readFile(f.paths.databasePath)
        const outcome = await f.run().then(value => ({ value }), cause => ({ cause }))
        const after = await fsp.readFile(f.paths.databasePath)
        const recoveryPresent = await fsp.lstat(f.paths.recoveryPath).then(() => true, cause => {
          if (cause.code !== 'ENOENT') throw cause
          return false
        })
        const logs = join(fixtureDirectory, `recovery-required-tag-${damage}-${randomUUID()}`)
        await fsp.mkdir(logs, { recursive: true })
        await fsp.writeFile(join(logs, 'authority-before.sqlite'), before)
        await fsp.writeFile(join(logs, 'formal-after.sqlite'), after)
        await fsp.writeFile(join(logs, 'observation.json'), JSON.stringify({ damage, node: process.version, cwd: process.cwd(), paths: f.paths,
          original: f.original, durable: f.events, recoveryPresent,
          sourceHash: createHash('sha256').update(await fsp.readFile(new URL('../../dist/storage/reconstruction/session-target-recovery.js', import.meta.url))).digest('hex'),
          beforeHash: createHash('sha256').update(before).digest('hex'), afterHash: createHash('sha256').update(after).digest('hex'),
          ...('value' in outcome ? { returned: outcome.value } : { error: { name: outcome.cause.name, message: outcome.cause.message, stack: outcome.cause.stack } }),
        }, null, 2))
        expect('cause' in outcome).toBe(true)
        expect(after).toEqual(before)
        expect(recoveryPresent).toBe(false)
      } finally { await f.close() }
    })
})
