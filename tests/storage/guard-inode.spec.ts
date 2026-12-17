import { lstat, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'

const boundary = vi.hoisted(() => ({ afterActualLock: undefined as undefined | (() => Promise<void>) }))
vi.mock('@deepseek-ai/node-addon-system/flock', async original => {
  const actual = await original<typeof import('@deepseek-ai/node-addon-system/flock')>()
  return { tryLockExclusive: async (fd: number) => { await actual.tryLockExclusive(fd); await boundary.afterActualLock?.() } }
})
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'

const directories: string[] = []
afterEach(async () => {
  boundary.afterActualLock = undefined
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

// Windows uses its named-mutex peer. This file deliberately controls the real POSIX flock boundary.
describe.skipIf(process.platform === 'win32')('actual inode authority at the POSIX lock completion boundary', () => {
  it.each(['replace', 'unlink'])('does not publish a handle when the locked file is subsequently %s', async change => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-guard-inode-')); directories.push(directory)
    const paths = sessionPaths(await materializeStorageRoot(directory), 'session')
    const locked = Promise.withResolvers<void>(), continueCompletion = Promise.withResolvers<void>()
    boundary.afterActualLock = () => { locked.resolve(); return continueCompletion.promise }
    const actual = tryAcquireTargetGuard(paths, false)
    await locked.promise
    const before = await lstat(paths.guardPath, { bigint: true })
    if (change === 'replace') {
      await rename(paths.guardPath, join(directory, 'orphan'))
      await writeFile(paths.guardPath, '')
      const replacement = await lstat(paths.guardPath, { bigint: true })
      expect([replacement.dev, replacement.ino]).not.toEqual([before.dev, before.ino])
    } else await unlink(paths.guardPath)
    const rejected = expect(actual).rejects.toThrow(change === 'replace' ? 'inode changed' : 'ENOENT')
    continueCompletion.resolve(); await rejected
    boundary.afterActualLock = undefined
    if (change === 'replace') {
      // The descriptor on the orphan really exited; its old inode can be locked by an independent fd.
      const orphan = await open(join(directory, 'orphan'), 'r')
      try {
        const { tryLockExclusive } = await import('@deepseek-ai/node-addon-system/flock')
        await tryLockExclusive(orphan.fd)
      } finally { await orphan.close() }
      const next = await tryAcquireTargetGuard(paths, true)
      if (next === undefined) throw new Error('Expected replacement guard')
      await next.release()
    } else {
      expect(await tryAcquireTargetGuard(paths, true)).toBeUndefined()
      expect(await readdir(directory)).toEqual([])
    }
  })
})
