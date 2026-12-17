import { fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FileResource } from '../../src/storage/core/file-resource.js'

const files = await import(new URL('../../dist/storage/core/files.js', import.meta.url).href) as typeof import('../../src/storage/core/files.js')
const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { SESSION_SCHEMA_SQL } = await import(new URL('../../dist/storage/core/schema.js', import.meta.url).href) as typeof import('../../src/storage/core/schema.js')

async function consume<T>(resource: FileResource<T>): Promise<T> {
  try { return await resource.result } finally { expect((await resource.close()).release).toBe('released') }
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-files-')), paths = sessionPaths(await materializeStorageRoot(directory), 'files')
  const guard = (await tryAcquireTargetGuard(paths, false))!, options = { guard, meterSignature: 'files-meter' }
  const classify = (access: 'read-only' | 'recover-in-place' = 'read-only') => consume(files.classifySessionFiles({ ...options, access }))
  const initialize = async () => {
    const store = SessionStore.initialize({ guard, meterSignature: options.meterSignature }, { rawEvents: [], routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }] })
    try { return await store.ready } finally { expect(await store.close()).toEqual({ release: 'released', errors: [] }) }
  }
  return { directory, paths, guard, options, classify, initialize,
    async dispose() { await guard.release(); await rm(directory, { recursive: true, force: true }) } }
}

describe('fixed-role file authority without construction or publication', () => {
  it('observes all eight real entries without creating targets; only ENOENT is absent', async () => {
    const f = await fixture()
    try {
      expect(await f.classify()).toEqual({ kind: 'absent' })
      // Every path must participate in classification. A missed path would
      // make an alien directory indistinguishable from an absent file.
      for (const [role, main] of [['database', f.paths.databasePath], ['recovery', f.paths.recoveryPath]] as const) {
        for (const part of ['main', 'journal', 'wal', 'shm']) {
          const path = part === 'main' ? main : main + '-' + part
          await mkdir(path)
          await expect(f.classify()).rejects.toThrow(`Alien session ${role} ${part}`)
          await rmdir(path)
        }
      }
      expect(await readdir(f.directory)).toEqual([basename(f.paths.guardPath)])
      await writeFile(f.paths.databasePath + '-journal', 'unpaired original companion')
      await expect(f.classify()).rejects.toThrow('no authoritative main')
      expect(await readFile(f.paths.databasePath + '-journal', 'utf8')).toBe('unpaired original companion')
    } finally { await f.dispose() }
  })
  it('distinguishes each authorized empty form from a complete initialized target without publishing', async () => {
    const f = await fixture()
    try {
      await writeFile(f.paths.databasePath, '')
      expect(await f.classify()).toEqual({ kind: 'empty-file', role: 'database' })
      const empty = new DatabaseSync(f.paths.databasePath); empty.exec('PRAGMA user_version=0'); empty.close()
      expect(await f.classify()).toEqual({ kind: 'empty-sqlite', role: 'database' })
      const current = new DatabaseSync(f.paths.databasePath); current.exec(SESSION_SCHEMA_SQL); current.close()
      expect(await f.classify()).toEqual({ kind: 'current-empty', role: 'database' })
      const identity = await f.initialize()
      expect(await f.classify()).toMatchObject({ kind: 'target', source: { role: 'database', target: { kind: 'target', identity, rawEnd: 0 } } })
    } finally { await f.dispose() }
  })
  it('moves only the recovered database, then always treats recovery as authority over a corrupt ordinary product', async () => {
    const f = await fixture()
    try {
      const identity = await f.initialize(), original = await readFile(f.paths.databasePath)
      const moved = await consume(files.moveDatabaseToRecovery(f.options))
      expect(moved).toMatchObject({ role: 'recovery', target: { identity } })
      await expect(readFile(f.paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(f.paths.recoveryPath)).toEqual(original)
      await writeFile(f.paths.databasePath, 'incomplete ordinary reconstruction product')
      const before = await readFile(f.paths.databasePath)
      expect(await f.classify()).toMatchObject({ kind: 'needs-recovery', reason: 'recovery-file', source: { role: 'recovery', target: { identity } } })
      expect(await readFile(f.paths.databasePath)).toEqual(before)
      await expect(consume(files.moveDatabaseToRecovery(f.options))).rejects.toThrow('no recovery source')
      expect(await consume(files.discardRecoveryProduct(f.options))).toMatchObject({ role: 'recovery', target: { identity } })
      expect(await readFile(f.paths.recoveryPath)).toEqual(original)
      await expect(readFile(f.paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      // The namespace proves the prior deletion; an explicit retry only revalidates source
      // and synchronization. It does not fabricate a target-construction completion.
      await consume(files.discardRecoveryProduct(f.options))
    } finally { await f.dispose() }
  })
  it.each(['recovery-link', 'product-link', 'product-wal'])('preserves alien/unsupported %s paths and the authoritative source', async kind => {
    const f = await fixture()
    try {
      await f.initialize()
      if (kind === 'recovery-link') await linkRejectedEntry(join(f.directory, 'missing'), f.paths.recoveryPath)
      else {
        await consume(files.moveDatabaseToRecovery(f.options))
        if (kind === 'product-link') await linkRejectedEntry(join(f.directory, 'missing'), f.paths.databasePath)
        else { await writeFile(f.paths.databasePath, 'partial'); await writeFile(f.paths.databasePath + '-wal', 'unknown WAL protocol') }
      }
      const entries = (await readdir(f.directory)).sort()
      await expect(f.classify('recover-in-place')).rejects.toThrow(kind === 'product-wal' ? 'WAL/SHM' : 'Alien')
      await expect(consume(files.discardRecoveryProduct(f.options))).rejects.toThrow(kind === 'product-wal' ? 'WAL/SHM' : 'Alien')
      expect((await readdir(f.directory)).sort()).toEqual(entries)
    } finally { await f.dispose() }
  })
  it('never discards a product when recovery is partial, even if the ordinary database is healthy', async () => {
    const f = await fixture()
    try {
      await f.initialize(); const before = await readFile(f.paths.databasePath)
      const recovery = new DatabaseSync(f.paths.recoveryPath); recovery.exec('CREATE TABLE partial(value)'); recovery.close()
      const bad = await readFile(f.paths.recoveryPath)
      await expect(f.classify()).rejects.toThrow('schema')
      await expect(consume(files.discardRecoveryProduct(f.options))).rejects.toThrow('schema')
      expect(await readFile(f.paths.databasePath)).toEqual(before); expect(await readFile(f.paths.recoveryPath)).toEqual(bad)
    } finally { await f.dispose() }
  })
  it('removes a genuine cold journal only after actual SQLite exit, before moving the main file', async () => {
    const f = await fixture()
    try {
      await f.initialize()
      const writer = new DatabaseSync(f.paths.databasePath)
      try { writer.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT') } finally { writer.close() }
      expect((await readFile(f.paths.databasePath + '-journal')).subarray(0, 8)).toEqual(Buffer.alloc(8))
      const original = await readFile(f.paths.databasePath)
      await consume(files.moveDatabaseToRecovery(f.options))
      expect(await readFile(f.paths.recoveryPath)).toEqual(original)
      expect((await readdir(f.directory)).some(name => name.endsWith('-journal'))).toBe(false)
    } finally { await f.dispose() }
  })
  it('performs real hot rollback in the original role before a durable recovery rename', async () => {
    const f = await fixture()
    try {
      const identity = await f.initialize(), original = await readFile(f.paths.databasePath)
      const ready = Promise.withResolvers<void>(), exit = Promise.withResolvers<void>(), out = Promise.withResolvers<void>(), err = Promise.withResolvers<void>()
      for (const state of [ready, exit, out, err]) void state.promise.catch(() => undefined)
      const child = fork(new URL('./fixtures/hot-journal-child.mjs', import.meta.url), [f.paths.databasePath], { execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      let ended = false
      child.stdout!.resume(); child.stderr!.resume()
      child.stdout!.on('end', out.resolve); child.stdout!.on('error', out.reject); child.stderr!.on('end', err.resolve); child.stderr!.on('error', err.reject)
      child.on('message', message => { if (message === 'journal-spilled') ready.resolve() })
      child.on('error', cause => { ready.reject(cause); exit.reject(cause); out.reject(cause); err.reject(cause) })
      child.on('exit', () => { ended = true; ready.reject(new Error('Crash fixture exited before spill')); exit.resolve() })
      try { await ready.promise; child.kill('SIGKILL'); await Promise.all([exit.promise, out.promise, err.promise]) }
      finally { if (!ended) child.kill('SIGKILL'); await Promise.allSettled([exit.promise, out.promise, err.promise]) }
      expect(await readFile(f.paths.databasePath)).not.toEqual(original)
      const stillHot = await readFile(f.paths.databasePath), journal = await readFile(f.paths.databasePath + '-journal')
      const caller = { ...f.options, access: 'read-only' as 'read-only' | 'recover-in-place' }
      const fixed = files.classifySessionFiles(caller)
      // Permission and meter are fixed before the initial lstat await. Caller mutation may
      // not silently turn an already-issued read-only operation into writable recovery.
      caller.access = 'recover-in-place'; caller.meterSignature = 'changed after capture'
      expect(await consume(fixed)).toMatchObject({ kind: 'needs-recovery', reason: 'hot-journal', role: 'database' })
      expect(await readFile(f.paths.databasePath)).toEqual(stillHot)
      expect(await readFile(f.paths.databasePath + '-journal')).toEqual(journal)
      const moved = await consume(files.moveDatabaseToRecovery(f.options))
      expect(moved).toMatchObject({ role: 'recovery', target: { identity } })
      expect(await readFile(f.paths.recoveryPath)).toEqual(original)
      expect((await readdir(f.directory)).some(name => name.endsWith('-journal'))).toBe(false)
    } finally { await f.dispose() }
  })
})
