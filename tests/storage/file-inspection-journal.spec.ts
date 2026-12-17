import { fixtureDirectory } from '../fixture-directory.js'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, openSync, writeSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { openSessionFileInspection } = await import(new URL('../../dist/storage/file-inspection.js', import.meta.url).href) as typeof import('../../src/storage/file-inspection.js')

describe('inspection rejects alien rollback-journal paths', () => {
  it.runIf(process.platform !== 'win32').each(['symlink', 'dangling', 'directory', 'fifo'])('preserves an alien %s companion instead of inspecting through it', async kind => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-alien-journal-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), 'alien-journal')
    const guard = (await tryAcquireTargetGuard(paths, false))!
    let pipe: number | undefined
    try {
      const store = SessionStore.initialize({ guard, meterSignature: 'journal-meter' }, { rawEvents: [], routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }] })
      await store.ready
      expect((await store.close()).release).toBe('released')
      const writer = new DatabaseSync(paths.databasePath)
      try { writer.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT') } finally { writer.close() }
      const journal = paths.databasePath + '-journal', external = join(directory, 'external-journal')
      const before = await readFile(journal)
      expect(before.length).toBeGreaterThan(0)
      expect(before.subarray(0, 8)).toEqual(Buffer.alloc(8))
      await rename(journal, external)
      if (kind === 'symlink') await symlink(external, journal)
      else if (kind === 'dangling') await symlink(join(directory, 'missing'), journal)
      else if (kind === 'directory') await mkdir(journal)
      else {
        execFileSync('mkfifo', [journal])
        // A controlled peer makes an accidental native journal read return immediately;
        // this proves rejection without relying on a parent timeout to escape a blocked FIFO.
        pipe = openSync(journal, constants.O_RDWR | constants.O_NONBLOCK)
        writeSync(pipe, Buffer.alloc(4096))
      }
      const resource = openSessionFileInspection({ guard, role: 'database', access: 'recover-in-place', meterSignature: 'journal-meter' })
      let value: unknown, error: unknown
      try { value = await resource.result } catch (cause) { error = cause }
      const closed = await resource.close()
      const logs = join(fixtureDirectory, `inspection-alien-journal-${randomUUID()}`)
      await mkdir(logs, { recursive: true })
      await writeFile(join(logs, 'observation.json'), JSON.stringify({ node: process.version, paths, kind, value,
        error: error instanceof Error ? { name: error.name, message: error.message, code: (error as NodeJS.ErrnoException).code, errcode: (error as { errcode?: number }).errcode } : error,
        closed, externalUnchanged: (await readFile(external)).equals(before) }, null, 2))
      expect(error).toBeInstanceOf(Error)
      expect(closed.release).toBe('released')
      expect(await readFile(external)).toEqual(before)
    } finally { if (pipe !== undefined) closeSync(pipe); await guard.release(); await rm(directory, { recursive: true, force: true }) }
  })
})
