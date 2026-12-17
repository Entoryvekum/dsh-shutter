import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { backup } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import type { FileResource } from '../../src/storage/core/file-resource.js'
import type { StoreClosure } from '../../src/storage/core/file-resource.js'
import { targetConstructionFixture } from './target-construction-fixture.js'

const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { classifySessionFiles, completeRecoveryHandoff } = await import(new URL('../../dist/storage/core/files.js', import.meta.url).href) as typeof import('../../src/storage/core/files.js')
const { openTargetConstruction, prepareTargetConstruction } = await import(new URL('../../dist/storage/target-construction.js', import.meta.url).href) as typeof import('../../src/storage/target-construction.js')
const { SessionReadStore } = await import(new URL('../../dist/storage/session-read-store.js', import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')

// Unexpected formal cleanup faults remain visible without replacing the original assertion.
// Only unproven resources/guards remain strong until this test worker really exits.
const cleanupDiagnostics: unknown[] = [], unproven: unknown[] = []
afterEach(() => { expect(cleanupDiagnostics.length).toBe(0); expect(unproven.length).toBe(0) })
function pending(promise: Promise<unknown>) {
  const value = { settled: false }
  void promise.then(() => { value.settled = true }, () => { value.settled = true })
  return value
}
/** Real immutable source writers, actual same-session constructor and inspection workers.
 * Token observations remain the domain fixture's controlled counterparts. This file tests
 * the physical handoff, not DSH public-read/Owner initialization or business publication. */
async function fixture() {
  type Resource = Pick<FileResource<unknown>, 'closed' | 'close'>
  type Closure = { readonly closure: StoreClosure } | { readonly cause: unknown }
  const resources = new Map<Resource, Promise<Closure> | undefined>()
  let source: Awaited<ReturnType<typeof targetConstructionFixture>> | undefined, directory: string | undefined
  let guard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
  let undeliveredConstruction: { cause: unknown } | undefined
  const own = <T extends Resource>(resource: T): T => { resources.set(resource, undefined); return resource }
  function requestClose(resource: Resource): Promise<Closure> {
    // A retired resource already has a genuine fulfilled closed proof; no close is reissued.
    if (!resources.has(resource)) return resource.closed.then(closure => ({ closure }))
    const prior = resources.get(resource)
    if (prior !== undefined) return prior
    const actual = (async (): Promise<Closure> => {
      try {
        const closure = await resource.close()
        if (closure.release === 'released') resources.delete(resource)
        return { closure }
      } catch (cause) { return { cause } }
    })()
    resources.set(resource, actual)
    return actual
  }
  async function consume<T>(resource: FileResource<T>): Promise<T> {
    const outcome = await resource.result.then(value => ({ value }), cause => ({ cause }))
    const cleanup = await requestClose(resource)
    const errors = 'cause' in cleanup ? [cleanup.cause] : cleanup.closure.errors
    if ('cause' in outcome) {
      for (const cause of errors) if (!Object.is(cause, outcome.cause) && !cleanupDiagnostics.includes(cause)) { cleanupDiagnostics.push(cause); console.error('Handoff independent cleanup', cause) }
      throw outcome.cause
    }
    if (errors.length !== 0) throw errors[0]
    if (!('closure' in cleanup) || cleanup.closure.release !== 'released') throw new Error('Handoff formal resource has no release proof')
    return outcome.value
  }
  async function close(): Promise<void> {
    for (const resource of [...resources.keys()]) {
      const cleanup = await requestClose(resource)
      const errors = 'cause' in cleanup ? [cleanup.cause] : cleanup.closure.errors
      for (const cause of errors) if (!cleanupDiagnostics.includes(cause)) { cleanupDiagnostics.push(cause); console.error('Handoff formal cleanup', cause) }
    }
    let released = resources.size === 0 && undeliveredConstruction === undefined
    try { await source?.close() } catch (cause) { released = false; cleanupDiagnostics.push(cause) }
    if (released) {
      try { await guard?.release() } catch (cause) { released = false; cleanupDiagnostics.push(cause) }
    }
    if (!released) unproven.push({ guard, source, directory, resources, undeliveredConstruction })
    else if (directory !== undefined) {
      try { await rm(directory, { recursive: true, force: true }) } catch (cause) { cleanupDiagnostics.push(cause) }
    }
  }
  try {
    source = await targetConstructionFixture(); directory = await mkdtemp(join(tmpdir(), 'shutter-handoff-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), source.paths.sessionId)
    guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Explicit handoff guard disappeared')
    const options = { guard, meterSignature: 'decision-meter' }
    const { d } = source.authorize(); source.receipt(d)
    const input = source.material(undefined, 'same-session')
    await backup(source.db, paths.recoveryPath)
    const classification = await consume(own(classifySessionFiles({ ...options, access: 'recover-in-place' })))
    if (classification.kind !== 'target' || classification.source.role !== 'recovery') throw new Error('Expected actual recovery authority')
    const prepared = prepareTargetConstruction(options, input)
    let construction
    try { construction = openTargetConstruction(options, prepared) }
    catch (cause) { undeliveredConstruction = { cause }; throw cause }
    const constructed = await consume(own(construction))
    const outcome = { recovery: classification.source, constructed }
    return { paths, guard, options, outcome, consume, requestClose, own,
      handoff: (value = outcome) => own(completeRecoveryHandoff(options, value)), close }
  } catch (cause) { await close(); throw cause }
}

describe('actual target commit to recovery file handoff', () => {
  it('requires the real construction source/result, synchronizes the target and deletes only the recovery authority', async () => {
    const f = await fixture()
    try {
      expect(() => f.handoff({ ...f.outcome, constructed: { ...f.outcome.constructed, rawEnd: 0 as never } })).toThrow('actual same-session')
      const target = await readFile(f.paths.databasePath)
      await f.consume(f.handoff())
      await expect(readFile(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(f.paths.databasePath)).toEqual(target)
      const reader = f.own(SessionReadStore.open(f.options))
      expect(await reader.ready).toEqual(f.outcome.constructed.identity)
    } finally { await f.close() }
  })

  it.each(['file-sync', 'directory-sync', 'unlink', 'after-unlink-directory-sync'] as const)('preserves the real %s error and current authority without publishing or making a new file', async mode => {
    const f = await fixture(), A = new Error('Actual handoff IO failure: ' + mode)
    const open = fsp.open.bind(fsp), unlink = fsp.unlink.bind(fsp)
    let removed = false, fdCloses = 0
    const recovery = await readFile(f.paths.recoveryPath)
    try {
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args)
        if (args[0] !== f.paths.databasePath && args[0] !== f.paths.canonicalRoot) return handle
        const main = args[0] === f.paths.databasePath, sync = handle.sync.bind(handle), close = handle.close.bind(handle)
        handle.sync = async () => {
          if ((main && mode === 'file-sync') || (!main && mode === 'directory-sync') || (!main && removed && mode === 'after-unlink-directory-sync')) throw A
          await sync()
        }
        handle.close = async () => { await close(); fdCloses++ }
        return handle
      })
      vi.spyOn(fsp, 'unlink').mockImplementation(async path => {
        if (path === f.paths.recoveryPath && mode === 'unlink') throw A
        await unlink(path)
        if (path === f.paths.recoveryPath) removed = true
      })
      syncBuiltinESMExports()
      await expect(f.consume(f.handoff())).rejects.toBe(A)
      expect(fdCloses).toBeGreaterThan(0)
      if (mode === 'after-unlink-directory-sync') await expect(readFile(f.paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await readFile(f.paths.recoveryPath)).toEqual(recovery)
      vi.restoreAllMocks(); syncBuiltinESMExports()
      if (!removed) await f.consume(f.handoff())
      // After an actual unlink but failed directory sync, this call still failed. Recovery
      // must reobserve the real namespaces; no rollback copy/marker claims it succeeded.
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); await f.close() }
  })

  it('stops a still-unissued recovery unlink after its final identity read completes', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const open = fsp.open.bind(fsp), lstat = fsp.lstat.bind(fsp)
    let targetDirectorySynced = false, lateReads = 0, unlinkCalls = 0
    try {
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args)
        if (args[0] === f.paths.canonicalRoot) {
          const sync = handle.sync.bind(handle)
          handle.sync = async () => { await sync(); targetDirectorySynced = true }
        }
        return handle
      })
      vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: Parameters<typeof fsp.lstat>) => {
        const result = await Reflect.apply(lstat, fsp, args)
        if (args[0] === f.paths.recoveryPath && targetDirectorySynced && ++lateReads === 2) { entered.resolve(); await deliver.promise }
        return result
      }) as typeof fsp.lstat)
      const unlink = fsp.unlink.bind(fsp)
      vi.spyOn(fsp, 'unlink').mockImplementation(async path => { unlinkCalls++; await unlink(path) })
      syncBuiltinESMExports()
      const resource = f.handoff(), state = pending(resource.closed)
      await Promise.race([entered.promise, resource.result.then(() => { throw new Error('Final identity gate was bypassed') })])
      void f.requestClose(resource)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(unlinkCalls).toBe(0)
      deliver.resolve()
      await expect(f.consume(resource)).rejects.toMatchObject({ name: 'AbortError' })
      expect(unlinkCalls).toBe(0)
      expect((await readFile(f.paths.recoveryPath)).length).toBeGreaterThan(0)
    } finally { deliver.resolve(); vi.restoreAllMocks(); syncBuiltinESMExports(); await f.close() }
  })

  it('finishes the already-issued recovery unlink and directory durability barrier after waiter cancellation', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const unlink = fsp.unlink.bind(fsp), open = fsp.open.bind(fsp), cancellation = new AbortController(), A = new Error('handoff caller stopped waiting')
    let removed = false, syncedAfterRemove = false
    try {
      vi.spyOn(fsp, 'unlink').mockImplementation(async path => {
        await unlink(path)
        if (path === f.paths.recoveryPath) { removed = true; entered.resolve(); await deliver.promise }
      })
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args)
        if (args[0] === f.paths.canonicalRoot) {
          const sync = handle.sync.bind(handle)
          handle.sync = async () => { await sync(); if (removed) syncedAfterRemove = true }
        }
        return handle
      })
      syncBuiltinESMExports()
      const resource = f.handoff(), actual = f.consume(resource), waiter = waitForExecution(actual, cancellation.signal)
      await entered.promise
      cancellation.abort(A); await expect(waiter).rejects.toBe(A)
      void f.requestClose(resource)
      const state = pending(resource.closed)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false)
      expect(syncedAfterRemove).toBe(false)
      deliver.resolve(); await actual
      expect(syncedAfterRemove).toBe(true)
    } finally { deliver.resolve(); vi.restoreAllMocks(); syncBuiltinESMExports(); await f.close() }
  })
})
