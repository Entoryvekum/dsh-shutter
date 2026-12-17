import fsp, { copyFile, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileResource } from '../../src/storage/core/file-resource.js'
import { targetConstructionFixture } from './target-construction-fixture.js'

const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { openTargetConstruction, prepareTargetConstruction } = await import(new URL('../../dist/storage/target-construction.js', import.meta.url).href) as typeof import('../../src/storage/target-construction.js')
const { syncConstructedSessionTarget, syncExistingSessionTarget } = await import(new URL('../../dist/storage/core/files.js', import.meta.url).href) as typeof import('../../src/storage/core/files.js')

afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports() })
const retained: unknown[] = []
async function consume<T>(resource: FileResource<T>): Promise<T> {
  const outcome = await resource.result.then(value => ({ value }), cause => ({ cause }))
  const closure = await resource.close()
  if (closure.release !== 'released') retained.push(resource)
  const errors = [...('cause' in outcome ? [outcome.cause] : []), ...closure.errors.filter(cause => !('cause' in outcome) || !Object.is(cause, outcome.cause))]
  if (errors.length !== 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Constructed target work and cleanup failed', { cause: errors[0] })
  if (closure.release !== 'released') throw new Error('Constructed target resource did not release')
  return (outcome as { value: T }).value
}

/** Actual domain writers and constructor worker/ACK/exit; token observations are the existing
 * source fixture's counterparts. These tests prove file durability, not SDK publication. */
async function fixture() {
  const source = await targetConstructionFixture()
  let directory: string | undefined, guard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
  async function close() {
    await source.close()
    if (retained.length !== 0) { retained.push(guard, directory); return }
    await guard?.release()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
  try {
    directory = await mkdtemp(join(tmpdir(), 'shutter-constructed-sync-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), 'actual-constructed-child')
    guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Explicit target lost its creation guard')
    const options = { guard, meterSignature: 'decision-meter' }
    const prepared = prepareTargetConstruction(options, source.material(undefined, 'child'))
    const constructed = await consume(openTargetConstruction(options, prepared))
    return { paths, options, constructed, close }
  } catch (cause) {
    try { await close() } catch (cleanup) { throw new AggregateError([cause, cleanup], 'Sync fixture and cleanup failed', { cause }) }
    throw cause
  }
}

describe.runIf(process.platform !== 'win32')('POSIX constructor exit then file and directory durability', () => {
  it('synchronizes the exact committed target and repeats without adding facts or replacing the file', async () => {
    const f = await fixture()
    try {
      const before = await readFile(f.paths.databasePath), seen: string[] = [], original = fsp.open.bind(fsp)
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args)
        if (args[0] === f.paths.databasePath || args[0] === f.paths.canonicalRoot) {
          const sync = handle.sync.bind(handle), name = args[0] === f.paths.databasePath ? 'file' : 'directory'
          handle.sync = async () => { seen.push(name); await sync() }
        }
        return handle
      }); syncBuiltinESMExports()
      const first = await consume(syncConstructedSessionTarget(f.options, f.constructed))
      const second = await consume(syncConstructedSessionTarget(f.options, f.constructed))
      expect(seen).toEqual(['file', 'directory', 'file', 'directory'])
      expect(second).toEqual(first)
      expect(first).toMatchObject({ role: 'database', target: { identity: f.constructed.identity,
        basisActivityId: f.constructed.basisActivityId, rawEnd: f.constructed.rawEnd } })
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      expect(retained).toEqual([])
    } finally { await f.close() }
  })

  it.each(['constructed', 'existing'] as const)('joins an already issued %s sync and its directory barrier after close stops new work', async mode => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
    let operation: FileResource<unknown> | undefined
    try {
      const existing = mode === 'existing' ? await consume(syncConstructedSessionTarget(f.options, f.constructed)) : undefined
      const original = fsp.open.bind(fsp), seen: string[] = []
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args), sync = handle.sync.bind(handle)
        if (args[0] === f.paths.databasePath) handle.sync = async () => { seen.push('file'); entered.resolve(); await permit.promise; await sync() }
        if (args[0] === f.paths.canonicalRoot) handle.sync = async () => { seen.push('directory'); await sync() }
        return handle
      }); syncBuiltinESMExports()
      operation = existing === undefined ? syncConstructedSessionTarget(f.options, f.constructed) : syncExistingSessionTarget(f.options, existing)
      await entered.promise
      const closed = operation.close(); let retired = false
      void closed.then(() => { retired = true })
      await expect(tryAcquireTargetGuard(f.options.guard.paths, true)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
      expect(retired).toBe(false); expect(seen).toEqual(['file'])
      permit.resolve(); await operation.result
      expect(await closed).toEqual({ release: 'released', errors: [] })
      expect(seen).toEqual(['file', 'directory'])
    } finally { permit.resolve(); if (operation !== undefined) await consume(operation); await f.close() }
  })

  it.each(['file', 'directory'] as const)('preserves the actual %s sync error and the complete target', async mode => {
    const f = await fixture(), A = new Error('Actual constructed ' + mode + ' sync failure')
    try {
      const before = await readFile(f.paths.databasePath), original = fsp.open.bind(fsp)
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args)
        if (args[0] === (mode === 'file' ? f.paths.databasePath : f.paths.canonicalRoot)) handle.sync = async () => { throw A }
        return handle
      }); syncBuiltinESMExports()
      const resource = syncConstructedSessionTarget(f.options, f.constructed)
      await expect(resource.result).rejects.toBe(A)
      expect(await resource.close()).toEqual({ release: 'released', errors: [] })
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      expect(retained).toEqual([])
    } finally { await f.close() }
  })

  it('rejects mismatched committed facts and preserves recovery authority before syncing a product', async () => {
    const f = await fixture()
    try {
      const before = await readFile(f.paths.databasePath)
      await expect(consume(syncConstructedSessionTarget(f.options, { ...f.constructed,
        basisActivityId: f.constructed.basisActivityId + 1 as typeof f.constructed.basisActivityId }))).rejects.toThrow('actual construction commit')
      await copyFile(f.paths.databasePath, f.paths.recoveryPath)
      await expect(consume(syncConstructedSessionTarget(f.options, f.constructed))).rejects.toThrow('without recovery')
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      expect(await readFile(f.paths.recoveryPath)).toEqual(before)
    } finally { await f.close() }
  })

  it('repeats existing-target durability without changing the accepted facts or file', async () => {
    const f = await fixture()
    try {
      const source = await consume(syncConstructedSessionTarget(f.options, f.constructed)), before = await readFile(f.paths.databasePath)
      expect(await consume(syncExistingSessionTarget(f.options, source))).toEqual(source)
      expect(await consume(syncExistingSessionTarget(f.options, source))).toEqual(source)
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      expect(retained).toEqual([])
    } finally { await f.close() }
  })

  it.each(['facts', 'inode', 'recovery'] as const)('rejects an existing source whose %s changed before any sync', async mode => {
    const f = await fixture()
    try {
      let source = await consume(syncConstructedSessionTarget(f.options, f.constructed))
      const before = await readFile(f.paths.databasePath)
      if (mode === 'facts') source = { ...source, target: { ...source.target, basisActivityId: source.target.basisActivityId + 1 as typeof source.target.basisActivityId } }
      if (mode === 'inode') {
        await copyFile(f.paths.databasePath, f.paths.databasePath + '.replacement')
        await rename(f.paths.databasePath + '.replacement', f.paths.databasePath)
      }
      if (mode === 'recovery') await copyFile(f.paths.databasePath, f.paths.recoveryPath)
      const original = fsp.open.bind(fsp), synchronized: string[] = []
      vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args), sync = handle.sync.bind(handle)
        handle.sync = async () => { synchronized.push(String(args[0])); await sync() }
        return handle
      }); syncBuiltinESMExports()
      await expect(consume(syncExistingSessionTarget(f.options, source))).rejects.toThrow(mode === 'recovery' ? 'without recovery' : 'actual file identity or accepted source facts')
      expect(synchronized).toEqual([])
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      expect(retained).toEqual([])
    } finally { await f.close() }
  })
})
