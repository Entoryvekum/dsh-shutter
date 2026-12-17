import { constants } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import { sessionPaths } from '../../src/storage/core/paths.js'
import { TargetGuardReleaseError } from '../../src/storage/core/target-guard-errors.js'
import type { StorageRoot } from '../../src/storage/primitives.js'

// Controlled public filesystem and narrow mutex boundaries. This exercises the Windows branch,
// including its IO ownership, but is not evidence of Windows reparse/kernel behavior on this host.
const io = vi.hoisted(() => ({ open: vi.fn(), lstat: vi.fn(), mutex: vi.fn(), flock: vi.fn(), releaseMutex: vi.fn() }))
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), open: io.open, lstat: io.lstat }))
vi.mock('../../src/storage/core/target-guard-windows.js', () => ({ tryAcquireWindowsMutex: io.mutex }))
vi.mock('@deepseek-ai/node-addon-system/flock', () => ({ tryLockExclusive: io.flock }))
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const paths = sessionPaths('C:\\canonical' as StorageRoot, 'a')
function regular(ino = 7n) { return { dev: 2n, ino, size: 0n, isFile: () => true } }
function alien(shape = 'link') { return { ...regular(), isFile: () => shape === 'nonempty', size: shape === 'nonempty' ? 1n : 0n } }
function file() { return { fd: 17, stat: vi.fn().mockResolvedValue(regular()), close: vi.fn().mockResolvedValue(undefined) } }
function absent() { return Object.assign(new Error('missing or dangling target'), { code: 'ENOENT' }) }
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  vi.resetAllMocks(); io.lstat.mockResolvedValue(regular()); io.mutex.mockResolvedValue(io.releaseMutex)
})
afterEach(() => { Object.defineProperty(process, 'platform', platform) })

describe('Windows guard directory-entry classification (controlled public IO)', () => {
  it.each([true, false])('refuses an observed dangling/link/directory/nonempty entry before opening (existingOnly=%s)', async existingOnly => {
    for (const shape of ['dangling', 'link', 'directory', 'nonempty']) {
      io.lstat.mockResolvedValue(alien(shape))
      await expect(tryAcquireTargetGuard(paths, existingOnly)).rejects.toThrow('empty regular file')
    }
    expect(io.open).not.toHaveBeenCalled(); expect(io.mutex).not.toHaveBeenCalled(); expect(io.flock).not.toHaveBeenCalled()
  })

  it('returns missing only for an absent entry, without opening or creating anything', async () => {
    io.lstat.mockRejectedValue(absent())
    expect(await tryAcquireTargetGuard(paths, true)).toBeUndefined()
    expect(io.open).not.toHaveBeenCalled(); expect(io.mutex).not.toHaveBeenCalled()
  })

  it('does not reinterpret entry lookup failures as missing', async () => {
    const failure = Object.assign(new Error('entry inaccessible'), { code: 'EACCES' })
    io.lstat.mockRejectedValue(failure)
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toBe(failure)
    expect(io.open).not.toHaveBeenCalled()
  })

  it('materializes an absent empty guard only with explicit permission and still validates fd and final path', async () => {
    const own = file(); io.open.mockResolvedValue(own); io.lstat.mockRejectedValueOnce(absent())
    const guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Expected explicitly materialized guard')
    expect(io.open).toHaveBeenCalledWith(paths.guardPath, constants.O_RDWR | constants.O_CREAT, 0o600)
    expect(own.stat).toHaveBeenCalledTimes(2); expect(io.lstat).toHaveBeenCalledTimes(2)
    expect(io.mutex).toHaveBeenCalledWith(paths.guardPath); expect(io.flock).not.toHaveBeenCalled()
    await guard.release()
    expect(io.releaseMutex).toHaveBeenCalledTimes(1); expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('does not confuse a dangling entry observed after open ENOENT with a missing guard', async () => {
    io.open.mockRejectedValue(absent()); io.lstat.mockResolvedValueOnce(regular()).mockResolvedValueOnce(alien())
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toThrow('empty regular file')
    expect(io.lstat).toHaveBeenCalledTimes(2); expect(io.mutex).not.toHaveBeenCalled()
  })

  it('rechecks open ENOENT and returns missing only when the entry has actually disappeared', async () => {
    io.open.mockRejectedValue(absent()); io.lstat.mockResolvedValueOnce(regular()).mockRejectedValueOnce(absent())
    expect(await tryAcquireTargetGuard(paths, true)).toBeUndefined()
    expect(io.lstat).toHaveBeenCalledTimes(2); expect(io.mutex).not.toHaveBeenCalled()
  })

  it('preserves the original open failure when a valid entry still exists rather than retrying', async () => {
    const failure = absent(); io.open.mockRejectedValue(failure)
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toBe(failure)
    expect(io.open).toHaveBeenCalledTimes(1); expect(io.lstat).toHaveBeenCalledTimes(2)
  })

  it.each(['alien', 'different inode'])('rejects a final %s after locking and settles its own kernel/file resources', async shape => {
    const own = file(); io.open.mockResolvedValue(own)
    io.lstat.mockResolvedValueOnce(regular()).mockResolvedValueOnce(shape === 'alien' ? alien() : regular(8n))
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toThrow(shape === 'alien' ? 'empty regular file' : 'inode changed')
    expect(io.releaseMutex).toHaveBeenCalledTimes(1); expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('keeps ownership of a pending Windows acquire after a caller stops waiting and releases a late handle', async () => {
    const own = file(), issued = Promise.withResolvers<void>(), acquiring = Promise.withResolvers<() => void>()
    io.open.mockResolvedValue(own); io.mutex.mockImplementation(() => { issued.resolve(); return acquiring.promise })
    const actual = tryAcquireTargetGuard(paths, true), cancelled = Promise.withResolvers<never>()
    const waiter = Promise.race([actual, cancelled.promise])
    const drain = actual.then(async guard => { if (guard === undefined) throw new Error('Expected late guard'); await guard.release() })
    await issued.promise
    const reason = new Error('caller stopped waiting'), rejected = expect(waiter).rejects.toBe(reason)
    cancelled.reject(reason); await rejected
    expect(own.close).not.toHaveBeenCalled(); expect(io.releaseMutex).not.toHaveBeenCalled()
    acquiring.resolve(io.releaseMutex); await drain
    expect(io.releaseMutex).toHaveBeenCalledTimes(1); expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('retains the inner failed mutex cleanup even when the outer file close succeeds', async () => {
    const faults = getStorageFaultRetention(), filter = { canonicalRoot: paths.canonicalRoot, sessionId: paths.sessionId }
    const before = faults.read(filter).length, own = file(), mutex = { actualHandle: 71 }, close = new Error('CloseHandle failed')
    const failure = new TargetGuardReleaseError([close], [mutex])
    io.open.mockResolvedValue(own); io.mutex.mockRejectedValue(failure)
    // The original rejection is preserved, but the process has already accepted its real resources.
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toBe(failure)
    expect(own.close).toHaveBeenCalledTimes(1); expect(io.releaseMutex).not.toHaveBeenCalled()
    const recorded = faults.read(filter)
    expect(recorded).toHaveLength(before + 1)
    expect(recorded.at(-1)).toMatchObject({ source: 'guard-acquisition', outcome: 'unproven', errors: [
      { message: 'Target guard release is unproven', errors: [{ message: 'CloseHandle failed' }] },
    ] })
    expect(JSON.stringify(recorded.at(-1))).not.toContain('actualHandle')
    expect(Object.keys(recorded.at(-1)!)).not.toContain('resources')
  })
})
