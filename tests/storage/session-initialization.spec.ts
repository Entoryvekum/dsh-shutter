import assert from 'node:assert/strict'
import { fixtureDirectory } from '../fixture-directory.js'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fork } from 'node:child_process'
import type { Worker, WorkerOptions } from 'node:worker_threads'
import { createWriteStream, appendFileSync } from 'node:fs'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'
import { randomUUID } from 'node:crypto'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, createSystemMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStartupTestContext } from '../startup-context.js'
import type { Binding, OwnerCoordinator } from '../../src/storage/core/owner.js'
import type { SessionStore as SessionStoreType } from '../../src/storage/session-store.js'
import type { SessionPaths } from '../../src/storage/core/store-types.js'
import { rawCut } from '../../src/storage/primitives.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'
import type { NativeInstanceHook } from './fixtures/real-resource-hooks.mjs'
import type { SessionFileOptions } from '../../src/storage/core/files.js'

type ClaimedBinding = ReturnType<typeof import('../../src/storage/core/owner.js').claimStorageBinding>
const claimBoundary = vi.hoisted(() => ({ observe: undefined as ((binding: ClaimedBinding, owner: OwnerCoordinator) => void) | undefined }))
const workerBoundary = vi.hoisted(() => ({
  active: new Set<Worker>(), observe: undefined as ((worker: Worker, options: WorkerOptions | undefined) => void) | undefined,
}))
type ClassificationResource = ReturnType<typeof import('../../src/storage/core/files.js').classifySessionFiles>
const classificationBoundary = vi.hoisted(() => ({
  observe: undefined as ((resource: ClassificationResource, options: SessionFileOptions) => void) | undefined,
}))
vi.mock('../../dist/storage/core/files.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/core/files.js')>()
  return { ...actual, classifySessionFiles(options: SessionFileOptions) {
    const resource = actual.classifySessionFiles(options)
    classificationBoundary.observe?.(resource, options)
    return resource
  } }
})
vi.mock('../../dist/storage/core/owner.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/core/owner.js')>()
  return { ...actual, claimStorageBinding(...input: Parameters<typeof actual.claimStorageBinding>) {
    const binding = actual.claimStorageBinding(...input)
    claimBoundary.observe?.(binding, input[0]) // The real claim exists before its own instance hook.
    return binding
  } }
})
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { observeRealConstructor } = await import('./fixtures/real-resource-hooks.mjs')
  return { ...actual, Worker: observeRealConstructor(actual.Worker, (worker, [url, options]) => {
    if (String(url) !== new URL('../../dist/storage/worker.js', import.meta.url).href) return
    workerBoundary.active.add(worker)
    worker.once('exit', () => workerBoundary.active.delete(worker))
    workerBoundary.observe?.(worker, options)
  }) }
})

const { openSessionInitializationRead, initializeSessionStorage } = await import(new URL('../../dist/storage/reconstruction/session-initialization.js', import.meta.url).href) as typeof import('../../src/storage/reconstruction/session-initialization.js')
const { getStorageFaultRetention } = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')
const { findStorageOwner, findStorageOwnerForAgent, claimStorageBinding } = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const routes = [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }]
afterEach(() => vi.restoreAllMocks())
function pending(promise: Promise<unknown>) { const state = { settled: false }; void promise.then(() => { state.settled = true }, () => { state.settled = true }); return state }

/** Real live DSH agent and JSONL. Registration/feed precede public IO. No actual LLM,
 * fabricated publication port or extra read is needed by this initialization fixture. */
async function fixture(seed: 'none' | 'empty' | 'inherited' = 'none') {
  const f = await createStartupTestContext(false), id = SessionId('initialize-' + randomUUID())
  const handle = seed === 'none' ? await f.ctx.agents.create({ sessionId: id })
    : await f.ctx.agents.createFromData(await f.ctx.sessionData.create(id, seed === 'inherited' ? { isSeeded: true } : {}, { seed: [], inheritedEventCount: SessionLogOffset(0) }))
  const agent = handle.agent, registrationRawEnd = rawCut(agent.session.seq), tail: SessionEvent[] = []
  const remove = f.ctx.on('session/event', (session, event) => { if (session === agent.session) tail.push(event) })
  const options = { storageRoot: join(f.storageRoot, 'managed'), meterSignature: 'initialization-meter', registrationRawEnd, freshRoutes: null as typeof routes | null, onCommitted: vi.fn() }
  const read = () => openSessionInitializationRead(agent)
  const entry = (material: Awaited<ReturnType<typeof read>['result']>) => ({ rawEnd: rawCut(agent.session.seq), read: material.read, tail: [...tail] })
  return { ...f, agent, handle, options, tail, read, entry,
    input() { agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'actual held first input' }] })] }) },
    async close() { remove(); await handle.dispose(); await f.dispose() } }
}

describe('fresh session read and actual enrollment handoff', () => {
  it.each(['none', 'empty', 'inherited'] as const)('checkpointed public D includes the actual empty/constructor seed prefix without Shutter IO (%s)', async seed => {
    const f = await fixture(seed), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let reads = 0, closes = 0
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h), close = h.close.bind(h)
        h.read = async (...args) => { reads++; return read(...args) }
        h.close = async () => { closes++; await close() }
        return h
      })
      const resource = f.read(), material = await resource.result
      expect(await resource.close()).toEqual({ release: 'released', errors: [] })
      expect(material.read.events).toHaveLength(f.agent.session.seq)
      expect(material.read.events.filter(event => event.type === 'session/end-seed').map(event => event.data)).toEqual(seed === 'inherited' ? [{ inherited: true }] : [])
      expect(material.sessionHeader.id).toBe(f.agent.id)
      expect({ reads, closes }).toEqual({ reads: 1, closes: 1 })
      expect(await initializeSessionStorage(f.agent, f.options, material, f.entry(material))).toBeUndefined()
      await expect(fsp.lstat(f.options.storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(getStorageFaultRetention().read({ source: 'session-read', sessionId: f.agent.id })).toEqual([])
    } finally { await f.close() }
  })

  it('enrolls only after its real first-input permission, with one D and unpublished actual SQL Binding', async () => {
    const f = await fixture(), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let reads = 0
    try {
      f.input()
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h)
        h.read = async (...args) => { reads++; return read(...args) }; return h
      })
      const material = await f.read().result, entry = f.entry(material)
      const attached = await initializeSessionStorage(f.agent, { ...f.options, freshRoutes: routes }, material, entry)
      assert(attached && attached !== 'previous-schema'); expect(reads).toBe(1)
      const { binding, acceptedRawEnd } = attached
      expect(acceptedRawEnd).toBe(entry.rawEnd); expect(attached.unchangedSource).toBeNull()
      expect(binding.readable).toBe(false)
      const identity = await binding.ready
      expect(identity.enrollmentActivityId).not.toBeNull()
      expect(f.options.onCommitted.mock.calls).toEqual([[{ kind: 'enrollment', activityId: identity.enrollmentActivityId }]])
      const raw = await binding.store.readRawRefs({ fromSeq: 0 as never, toSeq: entry.rawEnd })
      expect(raw.map(item => item.seq)).toEqual(entry.read.events.map(event => event.seq))
      const owner = findStorageOwner({ agent: f.agent, canonicalRoot: binding.store.paths.canonicalRoot, persistenceIdentity: material.persistenceIdentity })!
      expect(owner.readRuntime()).toBeUndefined(); expect(findStorageOwnerForAgent(f.agent)).toBe(owner)
      expect((await binding.drain()).release).toBe('released')
      const attachedAgain = await initializeSessionStorage(f.agent, { ...f.options, freshRoutes: null }, material, entry)
      assert(attachedAgain && attachedAgain !== 'previous-schema'); expect(reads).toBe(1) // Same D enters real recovery, not another read.
      expect(attachedAgain.acceptedRawEnd).toBe(entry.rawEnd)
      expect(attachedAgain.unchangedSource).toMatchObject({ role: 'database', target: { rawEnd: entry.rawEnd } })
      expect(attachedAgain.binding).not.toBe(binding)
      const instruction = await attachedAgain.binding.run(() => attachedAgain.binding.store.acceptSilence({ referenceTaskStartActivityId: null, reason: null }))
      expect(f.options.onCommitted.mock.calls).toEqual([[{ kind: 'enrollment', activityId: identity.enrollmentActivityId }],
        [{ kind: 'maintenance-instruction', activityId: instruction.activityId }]])
      expect((await attachedAgain.binding.drain()).release).toBe('released')
      const otherRoot = join(f.options.storageRoot, 'missing-other-root')
      await expect(initializeSessionStorage(f.agent, { ...f.options, storageRoot: otherRoot }, material, entry)).rejects.toThrow('Existing Session Owner management root')
      await expect(fsp.lstat(otherRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(getStorageFaultRetention().read({ canonicalRoot: owner.canonicalRoot })).toEqual([])
    } finally { await f.close() }
  })

  it('preserves an undefined classification close rejection and retains its actual resource and guard', async () => {
    const f = await fixture()
    // Leave room for SQLite's journal suffix and the hex-encoded session ID on Windows.
    const logs = await fsp.mkdtemp(join(fixtureDirectory, 'classify-'))
    const observed: { resource: ClassificationResource; options: SessionFileOptions }[] = []
    let actual: Promise<unknown> | undefined
    try {
      f.input()
      const material = await f.read().result, root = await materializeStorageRoot(join(logs, 'management'))
      const paths = sessionPaths(root, f.agent.id), guard = (await tryAcquireTargetGuard(paths, false))!
      const store = SessionStore.initialize({ guard, meterSignature: f.options.meterSignature }, { routes, rawEvents: material.read.events })
      const [ready] = await Promise.allSettled([store.ready])
      const proof = await store.close()
      if (proof.release === 'released') await guard.release()
      else getStorageFaultRetention().retain({
        identity: store, paths, source: 'file-operation', outcome: 'unproven',
        resources: [store, guard], errors: proof.errors,
      })
      if (ready.status === 'rejected') throw ready.reason
      expect(proof).toEqual({ release: 'released', errors: [] })
      classificationBoundary.observe = (resource, options) => {
        observed.push({ resource, options }) // The real classification exists before its own close fault.
        const close = resource.close.bind(resource)
        vi.spyOn(resource, 'close').mockImplementation(async () => {
          await close() // Genuine inspection/native close/exit completes; the caller still only observes this rejection.
          throw undefined
        })
      }
      actual = initializeSessionStorage(f.agent, { ...f.options, storageRoot: root }, material, f.entry(material))
      const result = await actual.then(value => ({ kind: 'fulfilled', value }), cause => ({ kind: 'rejected', cause }))
      expect(result).toEqual({ kind: 'rejected', cause: undefined })
      expect(observed).toHaveLength(1)
      expect(observed[0]!.options.guard.paths).toEqual(paths)
      expect(await observed[0]!.resource.closed).toEqual({ release: 'released', errors: [] }) // Injection ordering only, never caller release proof.
      expect(getStorageFaultRetention().read({ canonicalRoot: root })).toEqual([{ paths, source: 'file-operation', outcome: 'unproven', errors: [{ kind: 'value', value: 'undefined' }] }])
      expect(findStorageOwnerForAgent(f.agent)).toBeUndefined()
      await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    } finally {
      await actual?.then(() => undefined, () => undefined)
      classificationBoundary.observe = undefined
      await f.close(); vi.restoreAllMocks()
      // This fault root is deliberately outside the host's temporary directory. No
      // retry/release/unlink erases its real retained guard before this test process exits.
    }
  })

  it.each(['success', 'success-drain-error', 'work-error', 'work-undefined', 'unmanaged'] as const)('the actual initializer retires its undelivered Binding after %s scope failure', async mode => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), closeEntered = Promise.withResolvers<void>(), closePermit = Promise.withResolvers<void>()
    const workFailure = mode === 'work-error' || mode === 'work-undefined'
    const A = mode === 'work-undefined' ? undefined : new Error('Actual committed enrollment notification A'), B = new Error('Actual initializer scope removal B'), C = new Error('Actual undelivered Binding listener cleanup C')
    let outcome: Promise<{ value: unknown } | { cause: unknown }> | undefined
    let retired: ClaimedBinding | undefined
    let replacement: Binding<SessionStoreType> | undefined, pauseClose = false, oldRemove: (() => Promise<void>) | undefined
    const claims: { binding: ClaimedBinding; owner: OwnerCoordinator }[] = [], hooks: NativeInstanceHook[] = []
    const workers: { worker: Worker; closed: number; exited: boolean }[] = []
    try {
      f.input()
      const material = await f.read().result, entry = f.entry(material)
      if (mode === 'success' || mode === 'success-drain-error') {
        const first = await initializeSessionStorage(f.agent, { ...f.options, freshRoutes: routes }, material, entry)
        assert(first && first !== 'previous-schema')
        expect((await first.binding.drain()).release).toBe('released')
        workerBoundary.observe = (worker, options) => {
          if (options?.workerData?.role !== 'read-write' || options.workerData.paths.sessionId !== f.agent.id
            || options.workerData.paths.canonicalRoot !== f.options.storageRoot) return
          const record = { worker, closed: 0, exited: false }; workers.push(record)
          worker.on('message', packet => { if (packet.kind === 'database-closed') record.closed++ })
          worker.once('exit', () => { record.exited = true })
          hooks.push(hookInstanceMethod(worker, 'postMessage', { workerMessages: { beforeSend(packet) {
            if (!pauseClose || packet.kind !== 'close') return
            pauseClose = false
            closeEntered.resolve()
            return closePermit.promise // Only this actual send waits; its real ACK and exit remain separate.
          } } }))
        }
        claimBoundary.observe = (binding, owner) => {
          if (retired !== undefined || owner.agent !== f.agent || owner.canonicalRoot !== f.options.storageRoot) return
          claims.push({ binding, owner })
          const drain = binding.drain.bind(binding)
          vi.spyOn(binding, 'drain').mockImplementation((...args) => {
            if (retired === undefined) {
              retired = binding
              if (mode === 'success-drain-error') binding.addCleanup(() => { throw C })
              pauseClose = true
            }
            return drain(...args)
          })
        }
      }
      const effect = f.agent.ctx.effect.bind(f.agent.ctx)
      vi.spyOn(f.agent.ctx, 'effect').mockImplementationOnce(execute => {
        const remove = effect(execute)
        const wrapped = new Proxy(remove, { async apply(target, receiver, parameters) {
          await Reflect.apply(target, receiver, parameters); entered.resolve(); await finish.promise; throw B
        } })
        oldRemove = wrapped; return wrapped
      })
      const actual = initializeSessionStorage(f.agent, { ...f.options, freshRoutes: workFailure ? routes : null,
        onCommitted: change => { f.options.onCommitted(change); if (workFailure) throw A } }, material, entry)
      const state = pending(actual)
      outcome = actual.then(value => ({ value }), cause => ({ cause }))
      await entered.promise
      expect(await f.ctx.sessionPersistence.stat(f.agent.id)).toBeDefined()
      const owner = findStorageOwnerForAgent(f.agent)!
      expect(state.settled).toBe(false); expect(owner?.readRuntime()).toBeUndefined()
      finish.resolve()
      if (mode === 'success' || mode === 'success-drain-error') {
        // A missing drain loses this race to the public failure rather than hanging the fixture.
        const next = await Promise.race([closeEntered.promise.then(() => 'draining'), outcome.then(() => 'ended')])
        expect(next).toBe('draining')
        const draining = owner.bindingDrain!
        expect(claims).toEqual([{ binding: retired, owner }])
        expect(workers).toHaveLength(1)
        expect(workers[0]).toMatchObject({ closed: 0, exited: false })
        expect(workerBoundary.active.has(workers[0]!.worker)).toBe(true)
        expect(draining).toBe(retired!.draining)
        expect(await f.ctx.sessionPersistence.stat(f.agent.id)).toBeDefined()
        expect(state.settled).toBe(false)
        closePermit.resolve()
        expect((await draining).release).toBe('released')
        expect(workers[0]).toMatchObject({ closed: 1, exited: true })
      }
      const result = await outcome
      expect(result).toHaveProperty('cause')
      if (!('cause' in result)) throw new Error('Scope removal failure was published as initialization success')
      if (mode === 'success' || mode === 'unmanaged') expect(result.cause).toBe(B)
      else {
        expect(result.cause).toBeInstanceOf(AggregateError)
        expect((result.cause as AggregateError).cause).toBe(workFailure ? A : B)
        expect((result.cause as AggregateError).errors).toEqual(workFailure ? [A, B] : [B, C])
      }
      if (mode === 'unmanaged') {
        expect(owner).toBeUndefined()
        await expect(fsp.lstat(f.options.storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
        return
      }
      expect(owner.bindingDrain).toBeUndefined()
      replacement = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: f.options.meterSignature }))
      await replacement.prepareResources()
      const identity = await replacement.store.readIdentity()
      await expect(oldRemove!()).rejects.toBe(B) // Late old callback cannot repeat the precise old Binding cleanup.
      expect(await replacement.store.readIdentity()).toEqual(identity)
      expect(replacement.signal.aborted).toBe(false); expect(owner.bindingDrain).toBeUndefined()
    } finally {
      finish.resolve(); closePermit.resolve(); await outcome
      if (replacement !== undefined) await replacement.drain()
      await f.close()
      for (const hook of hooks) { await hook.join(); hook.restore() }
      claimBoundary.observe = undefined; workerBoundary.observe = undefined
      vi.restoreAllMocks()
    }
  })

  it.each(['no-input', 'old-input', 'accepted-message', 'price'] as const)('rejects %s fresh permission before creating root/guard/SQL', async mode => {
    const f = await fixture()
    try {
      if (mode !== 'no-input') f.input()
      if (mode === 'accepted-message') f.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'already accepted ordinary history' }] }), { surfaceOp: 'append' })
      const material = await f.read().result, entry = f.entry(material)
      expect(() => initializeSessionStorage(f.agent, { ...f.options, registrationRawEnd: mode === 'old-input' ? entry.rawEnd : f.options.registrationRawEnd,
        freshRoutes: mode === 'price' ? [] : routes }, material, entry)).toThrow()
      await expect(fsp.lstat(f.options.storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.close() }
  })

  it.each(['shutter', 'damaged-shutter', 'foreign'] as const)('does not mistake an official cold-readable nonappend %s carrier for a fresh unowned history', async mode => {
    const f = await fixture()
    try {
      const session = f.agent.session
      session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('ordinary setup head') }, { surfaceOp: 'append' })
      const old = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [] }), { surfaceOp: 'append' })
      const carrier = buildReplacementCarrier({ decisionKey: JSON.stringify([f.agent.id, 1]), ownerSessionId: f.agent.id,
        choice: { blockNumber: 1, hash: Buffer.alloc(32, 17).toString('base64url'), targetRepresentation: 'hidden' }, text: null })
      if (carrier.role !== 'system') throw new Error('Expected the actual hidden system carrier')
      const message = mode === 'foreign' ? createSystemMessage('') : mode === 'shutter' ? carrier
        : { ...carrier, source: { ...carrier.source, shutter: { ...carrier.source.shutter!, hash: 'damaged-marker' } } }
      const event = session.append('system/message', { turn: 1, step: 1, message }, {
        surfaceOp: { op: 'replace', startSeq: old.seq, endSeq: old.seq }, sourceEventSeqs: [old.seq] })
      f.input()
      const material = await f.read().result // The real official JSONL encoder/decoder accepts this envelope.
      expect(material.read.events[event.seq]).toEqual(event)
      const entry = f.entry(material)
      if (mode === 'foreign') {
        const initialized = await initializeSessionStorage(f.agent, { ...f.options, freshRoutes: routes }, material, entry)
        assert(initialized && initialized !== 'previous-schema'); expect(initialized.unchangedSource).toBeNull()
        expect((await initialized.binding.drain()).release).toBe('released')
      } else {
        expect(() => initializeSessionStorage(f.agent, { ...f.options, freshRoutes: routes }, material, entry)).toThrow()
        if (mode === 'shutter') await expect(initializeSessionStorage(f.agent, f.options, material, entry)).rejects.toThrow('Managed Session has no existing management root')
        await expect(fsp.lstat(f.options.storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally { await f.close() }
  })

  it('preserves original public read A after a fulfilled close and does not anchor the healthy handle', async () => {
    const f = await fixture(), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), A = new Error('original fresh public read A')
    let closes = 0
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h), close = h.close.bind(h)
        h.read = async (...args) => { await read(...args); throw A }
        h.close = async () => { closes++; await close() }; return h
      })
      const resource = f.read()
      await expect(resource.result).rejects.toBe(A)
      expect(await resource.close()).toEqual({ release: 'released', errors: [] }); expect(closes).toBe(1)
      expect(getStorageFaultRetention().read({ source: 'session-read', sessionId: f.agent.id })).toEqual([])
    } finally { await f.close() }
  })

  it('agent scope close and caller-only abort join the actual issued read before closing the public and writer handles', async () => {
    const f = await fixture(), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let closed = 0, closing: Promise<void> | undefined
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const h = await open(...args), read = h.read.bind(h), close = h.close.bind(h)
        h.read = async (...args) => { const body = await read(...args); entered.resolve(); await deliver.promise; return body }
        h.close = async () => { closed++; await close() }; return h
      })
      const resource = f.read(), waiterAbort = new AbortController(), waiter = waitForExecution(resource.result, waiterAbort.signal)
      await entered.promise; waiterAbort.abort(new Error('initialization waiter only'))
      await expect(waiter).rejects.toBe(waiterAbort.signal.reason)
      const state = pending(resource.closed)
      expect(state.settled).toBe(false); expect(closed).toBe(0)
      closing = f.handle.dispose(); const end = pending(closing)
      // An actual async round in the real persistence service, not a microtask-only check.
      expect(await f.ctx.sessionPersistence.stat(f.agent.id)).toBeDefined()
      expect(end.settled).toBe(false); expect(state.settled).toBe(false); expect(closed).toBe(0)
      deliver.resolve()
      await expect(resource.result).rejects.toMatchObject({ name: 'AbortError', message: 'Session initialization read is closing' })
      expect(await resource.closed).toEqual({ release: 'released', errors: [] })
      await closing; expect(closed).toBe(1)
    } finally { deliver.resolve(); await closing; await f.close() }
  })

  it.runIf(process.platform !== 'win32').each(['initialization-close', 'initialization-read-close', 'initialization-owner-close'] as const)(
    'retains exact pathless %s resources after root/module exit and GC until natural process exit', async mode => {
      const logs = join(fixtureDirectory, `${mode}-${process.versions.node}-${randomUUID()}`)
      await fsp.mkdir(logs, { recursive: true })
      const dataPath = join(logs, 'read-resource.bin'), secondModule = join(logs, 'second-module'), sessionId = 'pathless-' + randomUUID()
      await fsp.writeFile(dataPath, 'actual pre-guard read resource')
      await fsp.cp(new URL('../../dist/', import.meta.url), join(secondModule, 'dist'), { recursive: true })
      await fsp.writeFile(join(logs, 'package.json'), '{"type":"module"}')
      await fsp.symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondModule, 'node_modules'), 'dir')
      let paths: SessionPaths | undefined
      if (mode === 'initialization-owner-close') {
        paths = sessionPaths(await materializeStorageRoot(join(logs, 'existing-management')), sessionId)
        const held = await tryAcquireTargetGuard(paths, false); expect(held).toBeDefined(); await held!.release()
      }
      const input = { logs, dataPath, secondModule, sessionId, mode, persistenceRoot: join(logs, 'sessions'), ...(paths === undefined ? {} : { paths }) }
      const childURL = new URL('./fixtures/recovery-coordinator-child.mjs', import.meta.url), execArgv = ['--expose-gc', '--import', new URL('./fixtures/recovery-coordinator-preload.mjs', import.meta.url).href]
      await fsp.writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, execArgv, node: process.version, execPath: process.execPath, cwd: process.cwd(),
        scope: 'actual public JSONL handle plus controlled real read-owned FD/flock; before any Shutter path/guard/Owner; not official private FD lifetime, OS native error or installed-host claim' }, null, 2))
      const child = fork(childURL, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      const owned = ownConstructionChild(child, createWriteStream(join(logs, 'stdout.log')), createWriteStream(join(logs, 'stderr.log')))
      child.on('message', message => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify(message) + '\n'))
      const next = async (kind: string) => { const value = await owned.next(); if (value.kind === 'failed') throw new Error(value.message); expect(value.kind).toBe(kind); return value }
      const busy = async () => {
        if (paths !== undefined) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
        const file = await fsp.open(dataPath, 'r')
        try { await expect(tryLockExclusive(file.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) }) }
        finally { await file.close() }
      }
      let cleanup: Awaited<ReturnType<typeof owned.close>> | undefined
      try {
        await next('entered'); await busy(); child.send({ kind: 'release' })
        const retired = await next('retired')
        expect(retired).toMatchObject({ ownerMissing: true, hostDisposed: true, noShutterPath: mode !== 'initialization-owner-close', originalA: true, originalB: true, closes: 1 })
        expect(retired.diagnostic).toHaveLength(1)
        if (mode === 'initialization-owner-close') expect(retired.ownerRelease).toBe('unproven')
        expect(retired.diagnostic[0]).not.toHaveProperty('paths')
        await busy(); child.send({ kind: 'gc' })
        expect(await next('collected')).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: retired.diagnostic })
        await busy(); cleanup = await owned.close()
        expect(cleanup).toMatchObject({ actual: { code: 0, signal: null }, exit: { code: 0, signal: null }, errors: [] })
        const file = await fsp.open(dataPath, 'r'); try { await tryLockExclusive(file.fd) } finally { await file.close() }
        if (paths !== undefined) { const guard = await tryAcquireTargetGuard(paths, true); expect(guard).toBeDefined(); await guard!.release() }
        expect(await fsp.readFile(join(logs, 'stderr.log'), 'utf8')).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
      } finally { cleanup ??= await owned.close(); await fsp.writeFile(join(logs, 'actual-exit.json'), JSON.stringify(cleanup, null, 2)) }
    })

  it('rejects a second read object instead of silently reacquiring a matching Session by id', async () => {
    const f = await fixture()
    try {
      const material = await f.read().result, entry = f.entry(material)
      expect(() => initializeSessionStorage(f.agent, f.options, material, { ...entry, read: structuredClone(material.read) })).toThrow('same actual Agent/Session read')
      expect(canonicalJson(material.read)).toBe(canonicalJson(entry.read))
    } finally { await f.close() }
  })
})
