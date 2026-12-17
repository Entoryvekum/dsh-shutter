import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import type { FileResource } from '../../src/storage/core/file-resource.js'
import { claimStorageBinding, findStorageOwner, installStorageOwner } from '../../src/storage/core/owner.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import type { StoreClosure } from '../../src/storage/core/file-resource.js'
import type { TargetGuardHandle } from '../../src/storage/core/store-types.js'
import { createStartupTestContext } from '../startup-context.js'
import { createFoundationFixture } from './fixture.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

/** This formal resource owns an actual fd. Deferred gates control delivery/close, not exit proof.
 * It is not a recovery builder or a production fault/testing entry. */
function fileResource(path: string, work: Promise<void>, closing: Promise<void>, failure?: unknown, closeFailure?: unknown): FileResource<string> & {
  readonly entered: Promise<void>; readonly metrics: { closes: number; nativeClosed: boolean }
} {
  const entered = Promise.withResolvers<void>(), exited = Promise.withResolvers<StoreClosure>()
  const metrics = { closes: 0, nativeClosed: false }
  const acquired = open(path, 'wx')
  const result = (async () => {
    const file = await acquired
    await file.writeFile('actual file work'); await file.sync()
    entered.resolve()
    await work
    if (failure !== undefined) throw failure
    return 'actual file result'
  })()
  void result.then(undefined, () => undefined); void exited.promise.then(undefined, () => undefined)
  let requested = false
  return { result, closed: exited.promise, entered: entered.promise, metrics,
    close() {
      if (!requested) {
        requested = true; metrics.closes++
        void (async () => {
          await Promise.allSettled([result]); await closing
          const file = await acquired
          await file.close(); metrics.nativeClosed = true
          if (closeFailure !== undefined) throw closeFailure
          return { release: 'released' as const, errors: [] }
        })().then(exited.resolve, exited.reject)
      }
      return exited.promise
    } }
}

async function target(id: string, fakeGuard = false) {
  const f = await createStartupTestContext(false)
  const native = { closes: 0 }, create = f.ctx.sessionPersistence.create.bind(f.ctx.sessionPersistence)
  vi.spyOn(f.ctx.sessionPersistence, 'create').mockImplementation(async (...args) => {
    const handle = await create(...args), close = handle.close.bind(handle)
    handle.close = () => { native.closes++; return close() }
    return handle
  })
  const handle = await f.ctx.agents.create({ sessionId: SessionId(id) })
  await f.ctx.sessionPersistence.flush()
  const root = await materializeStorageRoot(join(f.storageRoot, 'files')), paths = sessionPaths(root, id)
  let held = true
  const guard: TargetGuardHandle = fakeGuard ? { paths, assertHeld() { if (!held) throw new Error('released') }, release: async () => { held = false } }
    : (await tryAcquireTargetGuard(paths, false))!
  const identity = { agent: handle.agent, canonicalRoot: root, persistenceIdentity: f.ctx.sessionPersistence.identity }
  const owner = installStorageOwner({ ...identity, guard })
  return { f, handle, root, paths, owner, identity, native }
}
async function busy(paths: ReturnType<typeof sessionPaths>) {
  await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
}

describe('exclusive actual files under the precise DSH owner', () => {
  it('keeps cancelled waiting separate from actual file/close exits and rejects both kinds of competing claims', async () => {
    const t = await target('file-caller-cancel'), work = Promise.withResolvers<void>(), close = Promise.withResolvers<void>()
    try {
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(held => {
        expect(Reflect.ownKeys(held).sort()).toEqual(['assertHeld', 'paths']); expect(Object.isFrozen(held)).toBe(true)
        held.assertHeld()
        expect(() => t.owner.runExclusiveFiles(() => { throw new Error('must not run') })).toThrow('files are occupied')
        resource = fileResource(join(t.root, 'actual'), work.promise, close.promise)
        return resource
      }), state = pending(job)
      await resource.entered
      const caller = new AbortController(), waiting = waitForExecution(job, caller.signal), reason = new Error('caller left')
      caller.abort(reason); await expect(waiting).rejects.toBe(reason)
      const contender = vi.fn(() => resource)
      expect(() => t.owner.runExclusiveFiles(contender)).toThrow('files are occupied')
      expect(() => claimStorageBinding(t.owner, () => { throw new Error('must not open SQL') })).toThrow('files are occupied')
      expect(contender).not.toHaveBeenCalled()
      work.resolve()
      expect(await resource.result).toBe('actual file result')
      await busy(t.paths)
      expect(state.settled).toBe(false); expect(resource.metrics.nativeClosed).toBe(false)
      close.resolve(); expect(await job).toBe('actual file result')
      expect(resource.metrics).toEqual({ closes: 1, nativeClosed: true })
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root })).toEqual([])
      await busy(t.paths)
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('released')
    } finally { work.resolve(); close.resolve(); await t.f.dispose() }
  })

  it('propagates the exact work failure only after proven close, then admits a new module resource without history faults', async () => {
    const t = await target('file-released-failure'), work = Promise.withResolvers<void>(), close = Promise.withResolvers<void>()
    try {
      const failure = new Error('normal file work failed')
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => resource = fileResource(join(t.root, 'failed-work'), work.promise, close.promise, failure))
      const rejected = expect(job).rejects.toBe(failure), state = pending(job)
      await resource.entered; work.resolve(); await expect(resource.result).rejects.toBe(failure)
      await busy(t.paths); expect(state.settled).toBe(false)
      close.resolve(); await rejected
      expect(resource.metrics.nativeClosed).toBe(true)
      const built = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
      const same = built.findStorageOwner(t.identity)!
      expect(same).toBe(t.owner)
      let next!: ReturnType<typeof fileResource>
      expect(await same.runExclusiveFiles(() => next = fileResource(join(t.root, 'new-work'), Promise.resolve(), Promise.resolve()))).toBe('actual file result')
      await resource.close() // A late old callback joins only its own already closed fd.
      expect(next.metrics.closes).toBe(1)
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root })).toEqual([])
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('released')
    } finally { work.resolve(); close.resolve(); await t.f.dispose() }
  })

  it.each([false, true])('drains actual plugin file IO before real DSH handle close, preserving active diagnostics (%s)', async fails => {
    const t = await target(`file-real-owner-close-${fails}`), work = Promise.withResolvers<void>(), close = Promise.withResolvers<void>()
    try {
      const failure = new Error('active file work failed during owner close')
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => resource = fileResource(join(t.root, 'closing-work'), work.promise, close.promise, fails ? failure : undefined))
      const outcome = job.then(value => ({ value }), cause => ({ cause: cause as unknown })), ownerClosed = pending(t.owner.closed)
      await resource.entered
      const disposal = t.handle.dispose().then(() => ({ done: true }), cause => ({ cause: cause as unknown }))
      if (!t.owner.signal.aborted) await once(t.owner.signal, 'abort')
      expect(t.owner.signal.aborted).toBe(true)
      expect(() => t.owner.runExclusiveFiles(() => resource)).toThrow('closing')
      await busy(t.paths)
      expect(ownerClosed.settled).toBe(false); expect(resource.metrics.nativeClosed).toBe(false)
      expect(t.native.closes).toBe(0)
      work.resolve(); close.resolve()
      expect(await outcome).toEqual(fails ? { cause: failure } : { value: 'actual file result' })
      await disposal
      expect(t.native.closes).toBe(1)
      expect(await t.owner.closed).toEqual({ release: 'released', errors: fails ? [failure] : [] })
      const next = await tryAcquireTargetGuard(t.paths, true); expect(next).toBeDefined(); await next!.release()
      expect(t.f.adapter.requests).toHaveLength(0)
    } finally { work.resolve(); close.resolve(); await t.f.dispose() }
  })

  it('cannot convert a healthy Binding or a still borrowed source into permission to change its files', async () => {
    const t = await target('file-binding-conflict')
    try {
      createFoundationFixture(t.paths)
      const binding = claimStorageBinding(t.owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await binding.prepareResources()
      const pin = binding.borrowInitializationSource(), factory = vi.fn(() => { throw new Error('not admitted') })
      expect(() => t.owner.runExclusiveFiles(factory)).toThrow('binding is occupied')
      const draining = binding.drain()
      await readFile(t.paths.databasePath)
      expect(() => t.owner.runExclusiveFiles(factory)).toThrow('binding is occupied')
      expect(factory).not.toHaveBeenCalled()
      await pin.release(); expect((await draining).release).toBe('released')
      expect(await t.owner.runExclusiveFiles(() => fileResource(join(t.root, 'post-binding'), Promise.resolve(), Promise.resolve()))).toBe('actual file result')
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('released')
    } finally { await t.f.dispose() }
  })

  it('saves and closes the returned resource when real DSH closing begins inside its synchronous factory', async () => {
    const t = await target('file-closing-in-factory'), work = Promise.withResolvers<void>(), close = Promise.withResolvers<void>()
    try {
      let resource!: ReturnType<typeof fileResource>, disposal!: Promise<void>
      const job = t.owner.runExclusiveFiles(() => {
        resource = fileResource(join(t.root, 'late-owner'), work.promise, close.promise)
        disposal = t.handle.dispose()
        return resource
      }), done = pending(t.owner.closed)
      if (!t.owner.signal.aborted) await once(t.owner.signal, 'abort')
      expect(t.owner.signal.aborted).toBe(true)
      await resource.entered
      await busy(t.paths)
      expect(done.settled).toBe(false); expect(resource.metrics.closes).toBe(1)
      expect(t.native.closes).toBe(0)
      work.resolve(); close.resolve(); await job
      await disposal
      expect(t.native.closes).toBe(1)
      expect(await t.owner.closed).toEqual({ release: 'released', errors: [] })
    } finally { work.resolve(); close.resolve(); await t.f.dispose() }
  })

  it('rejects an async factory without invoking it and retains an unhanded synchronous factory fault', async () => {
    const t = await target('file-unhanded-factory', true)
    try {
      const asyncFactory = vi.fn(async () => { throw new Error('must not run') })
      expect(() => t.owner.runExclusiveFiles(asyncFactory as never)).toThrow('synchronous')
      expect(asyncFactory).not.toHaveBeenCalled(); expect(getStorageFaultRetention().read({ canonicalRoot: t.root })).toEqual([])
      const failure = new Error('factory fault without a release proof')
      await expect(t.owner.runExclusiveFiles(() => { throw failure })).rejects.toBe(failure)
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })).toEqual([
        expect.objectContaining({ outcome: 'unproven', errors: [expect.objectContaining({ message: failure.message })] }),
      ])
      expect(() => claimStorageBinding(t.owner, () => { throw new Error('must not run') })).toThrow('files are occupied')
      await t.handle.dispose()
      expect(await t.owner.closed).toEqual({ release: 'unproven', errors: [failure] })
      // This protocol case owns no OS guard; real unproven fd/GC protection lives in its child fixture.
    } finally { await t.f.dispose() }
  })

  it('joins a real close acknowledgement rejection without replacing its original cause or claiming release', async () => {
    const t = await target('file-close-rejected', true)
    try {
      const failure = new Error('file close acknowledgement failed')
      let resource!: ReturnType<typeof fileResource>
      await expect(t.owner.runExclusiveFiles(() => resource = fileResource(join(t.root, 'close-reject'), Promise.resolve(), Promise.resolve(), undefined, failure))).rejects.toBe(failure)
      expect(resource.metrics.nativeClosed).toBe(true)
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })).toEqual([
        expect.objectContaining({ outcome: 'unproven', errors: [expect.objectContaining({ message: failure.message })] }),
      ])
      await t.handle.dispose()
      expect(await t.owner.closed).toEqual({ release: 'unproven', errors: [failure] })
    } finally { await t.f.dispose() }
  })

  it.each(['conflicting', 'malformed', 'getter', 'retirement'] as const)('preserves the original work failure through a %s exit failure and keeps the secondary diagnostic', async mode => {
    const t = await target(`file-proof-${mode}`, true)
    let originalSlot: PropertyDescriptor | undefined
    try {
      const primary = new Error('original file work A'), secondary = new Error('secondary file exit B')
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => {
        resource = fileResource(join(t.root, mode), Promise.resolve(), Promise.resolve(), primary)
        if (mode === 'retirement') {
          originalSlot = Object.getOwnPropertyDescriptor(t.owner, 'files')!
          Object.defineProperty(t.owner, 'files', { configurable: true, get: () => originalSlot!.value,
            set() { throw secondary } })
        }
        return { result: resource.result,
          get closed() {
            if (mode === 'getter') throw secondary
            return mode === 'malformed' ? resource.closed.then(() => ({ release: 'invalid', errors: [] } as never)) : resource.closed
          },
          close() { return mode === 'conflicting' ? resource.close().then(() => ({ release: 'unproven', errors: [secondary] })) : resource.close() },
        }
      })
      await expect(job).rejects.toBe(primary)
      expect(resource.metrics).toEqual({ closes: 1, nativeClosed: true })
      const [fault] = getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })
      expect(fault!.outcome).toBe('unproven')
      expect(fault!.errors[0]).toMatchObject({ message: primary.message })
      expect(fault!.errors).toEqual(expect.arrayContaining([expect.objectContaining({
        message: mode === 'malformed' ? 'Invalid Shutter file closure proof' : secondary.message,
      })]))
      if (mode === 'conflicting') expect(fault!.errors).toEqual(expect.arrayContaining([expect.objectContaining({ message: 'Shutter file close must return its closed promise' })]))
      if (originalSlot !== undefined) { Object.defineProperty(t.owner, 'files', originalSlot); originalSlot = undefined }
      await t.handle.dispose()
      expect((await t.owner.closed).release).toBe('unproven')
    } finally {
      if (originalSlot !== undefined) Object.defineProperty(t.owner, 'files', originalSlot)
      await t.f.dispose()
    }
  })

  it('does not choose a released closed value over a conflicting unproven close result after successful work', async () => {
    const t = await target('file-conflicting-success', true)
    try {
      const failure = new Error('close has no exit proof')
      const job = t.owner.runExclusiveFiles(() => {
        const resource = fileResource(join(t.root, 'conflict'), Promise.resolve(), Promise.resolve())
        return { result: resource.result, closed: resource.closed,
          close: () => resource.close().then(() => ({ release: 'unproven', errors: [failure] })) }
      })
      await expect(job).rejects.toMatchObject({ errors: [failure, expect.objectContaining({ message: 'Shutter file close must return its closed promise' })] })
      expect(() => claimStorageBinding(t.owner, () => { throw new Error('must not run') })).toThrow('files are occupied')
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })).toHaveLength(1)
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('unproven')
    } finally { await t.f.dispose() }
  })

  it('joins different close/closed promises and rejects even when their released values are identical', async () => {
    const t = await target('file-different-promises-equal-values', true)
    try {
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => {
        resource = fileResource(join(t.root, 'same-value'), Promise.resolve(), Promise.resolve())
        return { result: resource.result, closed: resource.closed, close: () => resource.close().then(value => value) }
      })
      await expect(job).rejects.toThrow('close must return its closed promise')
      expect(resource.metrics).toEqual({ closes: 1, nativeClosed: true })
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })).toHaveLength(1)
      expect(() => claimStorageBinding(t.owner, () => { throw new Error('must not run') })).toThrow('files are occupied')
      await t.handle.dispose()
      expect((await t.owner.closed).release).toBe('unproven')
    } finally { await t.f.dispose() }
  })

  it('keeps a rejected illegal late factory cause in safe diagnostics instead of only inside resource references', async () => {
    const t = await target('file-late-acquire-failure', true), late = Promise.withResolvers<FileResource<string>>()
    try {
      const failure = new Error('late actual acquisition failed'), job = t.owner.runExclusiveFiles(() => late.promise as never)
      const rejected = expect(job).rejects.toThrow('synchronous resource owner')
      late.reject(failure); await rejected
      const [fault] = getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })
      expect(fault!.errors).toEqual([expect.objectContaining({ message: 'Shutter file resource factory must return a synchronous resource owner' }),
        expect.objectContaining({ message: failure.message })])
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('unproven')
    } finally { await t.f.dispose() }
  })

  it('issues close before joining work that needs its admission stop, even when the closed getter is broken', async () => {
    const t = await target('file-close-unblocks-malformed-owner', true)
    const stopped = Promise.withResolvers<void>(), io = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), closeIssued = Promise.withResolvers<void>()
    try {
      const primary = new Error('work A after actual IO'), secondary = new Error('closed getter B')
      const metrics = { closes: 0, nativeClosed: false }
      const job = t.owner.runExclusiveFiles(() => {
        const acquired = open(join(t.root, 'waiting-work'), 'wx')
        const result = (async () => {
          const file = await acquired
          entered.resolve(); await stopped.promise; await io.promise
          await file.writeFile('actual late IO remains owned'); await file.sync()
          throw primary
        })()
        let cleanup: Promise<StoreClosure> | undefined
        return { result, get closed(): Promise<StoreClosure> { throw secondary },
          close() {
            cleanup ??= (async () => {
              metrics.closes++; closeIssued.resolve(); stopped.resolve()
              await Promise.allSettled([result]); await (await acquired).close(); metrics.nativeClosed = true
              return { release: 'released', errors: [] }
            })()
            return cleanup
          } }
      }), state = pending(job), rejected = expect(job).rejects.toBe(primary)
      await Promise.all([entered.promise, closeIssued.promise])
      // A real filesystem round proves the assertion is beyond immediate microtask registration.
      expect(await readFile(join(t.root, 'waiting-work'), 'utf8')).toBe('')
      expect(state.settled).toBe(false); expect(metrics).toEqual({ closes: 1, nativeClosed: false })
      expect(getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })).toEqual([])
      io.resolve(); await rejected
      expect(metrics).toEqual({ closes: 1, nativeClosed: true })
      expect(await readFile(join(t.root, 'waiting-work'), 'utf8')).toBe('actual late IO remains owned')
      const [fault] = getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })
      expect(fault!.errors).toEqual([expect.objectContaining({ message: primary.message }), expect.objectContaining({ message: secondary.message })])
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('unproven')
    } finally { stopped.resolve(); io.resolve(); await t.f.dispose() }
  })

  it.each(['result', 'close', 'closed'] as const)('joins the other real obligations after the %s getter fails synchronously', async broken => {
    const t = await target(`file-independent-${broken}`, true)
    const work = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>()
    try {
      const failure = new Error(`actual ${broken} getter failed`), getters: string[] = []
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => {
        resource = fileResource(join(t.root, 'independent-getters'), work.promise, closing.promise)
        return {
          get result() { getters.push('result'); if (broken === 'result') throw failure; return resource.result },
          get close() { getters.push('close'); if (broken === 'close') throw failure; return () => resource.close() },
          get closed() { getters.push('closed'); if (broken === 'closed') throw failure; return resource.closed },
        }
      }), state = pending(job), rejected = expect(job).rejects.toBe(failure)
      expect(getters).toEqual(['result', 'close', 'closed']) // The handover has no intervening await.
      await resource.entered
      expect(state.settled).toBe(false)
      work.resolve()
      // With a failed close getter the resource itself still has to finish its real fd.
      // Otherwise this joins the close already issued by the exact file owner.
      const actualClose = resource.close()
      closing.resolve(); await actualClose; await rejected
      expect(resource.metrics).toEqual({ closes: 1, nativeClosed: true })
      const [fault] = getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })
      expect(fault!.errors).toEqual([{ kind: 'error', name: 'Error', message: failure.message }])
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('unproven')
    } finally { work.resolve(); closing.resolve(); await t.f.dispose() }
  })

  it('preserves an undefined primary work failure independently of its actual close error', async () => {
    const t = await target('file-undefined-primary', true)
    try {
      const secondary = new Error('real file close B')
      let resource!: ReturnType<typeof fileResource>
      const job = t.owner.runExclusiveFiles(() => {
        resource = fileResource(join(t.root, 'undefined-work'), Promise.resolve(), Promise.resolve(), undefined, secondary)
        return { result: resource.result.then(() => { throw undefined }), closed: resource.closed, close: () => resource.close() }
      })
      await expect(job).rejects.toBeUndefined()
      expect(resource.metrics).toEqual({ closes: 1, nativeClosed: true })
      const [fault] = getStorageFaultRetention().read({ canonicalRoot: t.root, source: 'file-operation' })
      expect(fault!.errors).toEqual([{ kind: 'value', value: 'undefined' }, { kind: 'error', name: 'Error', message: secondary.message }])
      await t.handle.dispose(); expect((await t.owner.closed).release).toBe('unproven')
    } finally { await t.f.dispose() }
  })

  it('rejects an older owner contract at the stable agent-scope locator before invoking it', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('file-old-owner-contract') })
      const root = await materializeStorageRoot(join(f.storageRoot, 'old-owner')), assertIdentity = vi.fn()
      handle.agent.ctx.isolate('shutterStorageOwner', Symbol.for(JSON.stringify(['dsh-shutter.storage-owner', handle.agent.id])))
        .provide('shutterStorageOwner', { contract: Symbol.for('dsh-shutter.storage-owner.contract.3'), assertIdentity } as never)
      expect(() => findStorageOwner({ agent: handle.agent, canonicalRoot: root, persistenceIdentity: f.ctx.sessionPersistence.identity })).toThrow('contract mismatch')
      expect(assertIdentity).not.toHaveBeenCalled()
      await handle.dispose()
    } finally { await f.dispose() }
  })
})
