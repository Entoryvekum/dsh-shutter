import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FileResource } from '../../src/storage/core/file-resource.js'

const files = await import(new URL('../../dist/storage/core/files.js', import.meta.url).href) as typeof import('../../src/storage/core/files.js')
const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { SESSION_SCHEMA_SQL } = await import(new URL('../../dist/storage/core/schema.js', import.meta.url).href) as typeof import('../../src/storage/core/schema.js')

async function settled<T>(resource: FileResource<T>): Promise<T> {
  try { return await resource.result } finally { expect((await resource.close()).release).toBe('released') }
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-files-independent-')), root = await materializeStorageRoot(directory)
  const paths = sessionPaths(root, 'independent'), guard = (await tryAcquireTargetGuard(paths, false))!, meterSignature = 'independent-files-meter'
  async function initialized(held = guard) {
    const store = SessionStore.initialize({ guard: held, meterSignature }, { rawEvents: [], routes: [{ provider: 'p', model: 'm', price: {
      fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }],
    } }] })
    try { await store.ready } finally { expect(await store.close()).toEqual({ release: 'released', errors: [] }) }
  }
  await initialized()
  return { directory, root, paths, guard, meterSignature, initialized,
    classify: () => settled(files.classifySessionFiles({ guard, meterSignature, access: 'read-only' })),
    async close() { await guard.release(); await rm(directory, { recursive: true, force: true }) } }
}

/** Real Guard, file SQLite and built inspection worker. These negative role states are
 * intentionally invalid authority inputs, not evidence of a fork/DSH construction workflow. */
describe('independent recovery authority negatives', () => {
  it.each(['zero', 'current-empty', 'orphan-journal', 'foreign-session'] as const)('preserves a healthy ordinary target beside invalid recovery %s', async mode => {
    const f = await fixture()
    try {
      const main = await readFile(f.paths.databasePath)
      let foreignGuard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
      try {
        if (mode === 'zero') await writeFile(f.paths.recoveryPath, '')
        else if (mode === 'current-empty') {
          const empty = new DatabaseSync(f.paths.recoveryPath)
          try { empty.exec(SESSION_SCHEMA_SQL) } finally { empty.close() }
        } else if (mode === 'orphan-journal') await writeFile(f.paths.recoveryPath + '-journal', 'unpaired recovery companion must stay')
        else {
          const other = sessionPaths(f.root, 'foreign-source')
          foreignGuard = await tryAcquireTargetGuard(other, false)
          await f.initialized(foreignGuard!)
          await copyFile(other.databasePath, f.paths.recoveryPath)
        }
        const names = (await readdir(f.directory)).sort(), sourcePath = f.paths.recoveryPath + (mode === 'orphan-journal' ? '-journal' : ''), source = await readFile(sourcePath)
        const message = mode === 'orphan-journal' ? 'no authoritative main' : mode === 'foreign-session' ? 'identity or meter signature mismatch' : 'not a complete initialized target'
        await expect(f.classify()).rejects.toThrow(message)
        await expect(settled(files.discardRecoveryProduct({ guard: f.guard, meterSignature: f.meterSignature }))).rejects.toThrow(message)
        expect(await readFile(f.paths.databasePath)).toEqual(main)
        expect(await readFile(sourcePath)).toEqual(source)
        expect((await readdir(f.directory)).sort()).toEqual(names)
        await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      } finally { if (foreignGuard!) await foreignGuard.release() }
    } finally { await f.close() }
  })

  it('can re-enter after a released inspection error without replacing the same recovery authority', async () => {
    const f = await fixture()
    try {
      await settled(files.moveDatabaseToRecovery({ guard: f.guard, meterSignature: f.meterSignature }))
      const source = await readFile(f.paths.recoveryPath)
      await writeFile(f.paths.databasePath, 'unpublished ordinary construction product')
      await expect(settled(files.discardRecoveryProduct({ guard: f.guard, meterSignature: 'wrong-signature' }))).rejects.toThrow('meter signature mismatch')
      expect(await readFile(f.paths.recoveryPath)).toEqual(source)
      expect(await readFile(f.paths.databasePath, 'utf8')).toBe('unpublished ordinary construction product')
      const result = await settled(files.discardRecoveryProduct({ guard: f.guard, meterSignature: f.meterSignature }))
      expect(result.role).toBe('recovery')
      expect(await readFile(f.paths.recoveryPath)).toEqual(source)
      await expect(readFile(f.paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await f.close() }
  })
})
