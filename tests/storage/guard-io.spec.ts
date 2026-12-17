import { constants } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionPaths } from '../../src/storage/core/paths.js'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import type { StorageRoot } from '../../src/storage/primitives.js'

const io = vi.hoisted(() => ({ open: vi.fn(), lstat: vi.fn(), flock: vi.fn() }))
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), open: io.open, lstat: io.lstat }))
vi.mock('@deepseek-ai/node-addon-system/flock', () => ({ tryLockExclusive: io.flock }))
import { TargetGuardBusyError, tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'

const paths = sessionPaths('/fixed-root' as StorageRoot, 'session')
const diagnostics = () => getStorageFaultRetention().read({ canonicalRoot: paths.canonicalRoot, sessionId: paths.sessionId })
function stat(ino = 7n) { return { dev: 2n, ino, size: 0n, isFile: () => true } }
function file() { return { fd: 19, stat: vi.fn().mockResolvedValue(stat()), close: vi.fn().mockResolvedValue(undefined) } }
beforeEach(() => { vi.resetAllMocks(); io.lstat.mockResolvedValue(stat()); io.flock.mockResolvedValue(undefined) })

/** This aborts only a waiter. The test execution owner separately retains the actual operation. */
function waitWithSignal<T>(actual: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    actual.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// This file substitutes POSIX flock, which Windows never calls. The independent Windows FFI
// protocol and real cross-platform guard cases remain in guard-windows.spec.ts and guard.spec.ts.
describe.skipIf(process.platform === 'win32')('POSIX target guard issued IO and error ownership', () => {
  it('uses read-only existing files and nontruncating explicit materialization', async () => {
    const before = diagnostics().length
    const first = file(); io.open.mockResolvedValue(first)
    const read = await tryAcquireTargetGuard(paths, true)
    expect(io.open).toHaveBeenLastCalledWith(paths.guardPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    await read?.release()
    const write = await tryAcquireTargetGuard(paths, false)
    expect(io.open).toHaveBeenLastCalledWith(paths.guardPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    expect((io.open.mock.lastCall![1] as number) & (constants.O_TRUNC | constants.O_EXCL)).toBe(0)
    await write?.release()
    expect(diagnostics()).toHaveLength(before)
  })

  it.each(['special file', 'nonempty regular file'])('rejects the owned %s before requesting a kernel lock', async shape => {
    const own = file()
    own.stat.mockResolvedValue({ ...stat(), size: shape === 'special file' ? 0n : 1n, isFile: () => shape !== 'special file' })
    io.open.mockResolvedValue(own)
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toThrow('empty regular file')
    expect(io.flock).not.toHaveBeenCalled(); expect(io.lstat).not.toHaveBeenCalled()
    expect(own.close).toHaveBeenCalledTimes(1)
  })

  it.each(['EAGAIN', 'EWOULDBLOCK'])('only %s maps to immediate contention after closing the rejected descriptor', async code => {
    const before = diagnostics().length
    const own = file(); io.open.mockResolvedValue(own)
    io.flock.mockRejectedValue(Object.assign(new Error('competing holder'), { code }))
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toBeInstanceOf(TargetGuardBusyError)
    expect(own.close).toHaveBeenCalledTimes(1)
    expect(io.lstat).not.toHaveBeenCalled()
    expect(diagnostics()).toHaveLength(before)
  })

  it('propagates non-contention addon failures without converting them into busy or absence', async () => {
    const own = file(), failure = Object.assign(new Error('unsupported or broken addon'), { code: 'EBADF' })
    io.open.mockResolvedValue(own); io.flock.mockRejectedValue(failure)
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toBe(failure)
    expect(own.close).toHaveBeenCalledTimes(1)
    io.open.mockRejectedValue(Object.assign(new Error('not readable'), { code: 'EACCES' }))
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ code: 'EACCES' })
  })

  it.each(['replace', 'unlink'])('rejects %s between the issued flock and inode verification', async change => {
    const own = file(), issued = Promise.withResolvers<void>(), locking = Promise.withResolvers<void>()
    io.open.mockResolvedValue(own)
    io.flock.mockImplementation(() => { issued.resolve(); return locking.promise })
    const actual = tryAcquireTargetGuard(paths, true)
    await issued.promise
    if (change === 'replace') io.lstat.mockResolvedValue(stat(8n))
    else io.lstat.mockRejectedValue(Object.assign(new Error('unlinked'), { code: 'ENOENT' }))
    const outcome = expect(actual).rejects.toThrow(change === 'replace' ? 'inode changed' : 'unlinked')
    locking.resolve(); await outcome
    expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('an aborted waiter cannot close an fd still used by a late successful flock', async () => {
    const own = file(), issued = Promise.withResolvers<void>(), locking = Promise.withResolvers<void>()
    io.open.mockResolvedValue(own)
    io.flock.mockImplementation(() => { issued.resolve(); return locking.promise })
    const actual = tryAcquireTargetGuard(paths, true), controller = new AbortController(), reason = new Error('cancel caller')
    const waiter = waitWithSignal(actual, controller.signal)
    const drain = actual.then(async guard => { if (guard === undefined) throw new Error('Expected late guard'); await guard.release() })
    await issued.promise; controller.abort(reason)
    await expect(waiter).rejects.toBe(reason)
    expect(own.close).not.toHaveBeenCalled()
    expect(own.stat).toHaveBeenCalledTimes(1); expect(io.lstat).not.toHaveBeenCalled()
    locking.resolve(); await drain
    expect(own.stat).toHaveBeenCalledTimes(2)
    expect(own.close).toHaveBeenCalledTimes(1)
  })

  it('observes a late failed acquire and does not finish its actual promise before failed-fd cleanup', async () => {
    const own = file(), issued = Promise.withResolvers<void>(), locking = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>()
    const closeEntered = Promise.withResolvers<void>()
    const failure = Object.assign(new Error('late IO failure'), { code: 'EIO' })
    own.close.mockImplementation(() => { closeEntered.resolve(); return closing.promise })
    io.open.mockResolvedValue(own); io.flock.mockImplementation(() => { issued.resolve(); return locking.promise })
    const actual = tryAcquireTargetGuard(paths, true), controller = new AbortController()
    const waiter = waitWithSignal(actual, controller.signal)
    let actualSettled = false
    const drain = actual.then(() => { actualSettled = true }, error => { actualSettled = true; expect(error).toBe(failure) })
    await issued.promise; controller.abort(new Error('cancel'))
    await expect(waiter).rejects.toThrow('cancel')
    locking.reject(failure)
    await closeEntered.promise
    expect(own.close).toHaveBeenCalledTimes(1)
    expect(actualSettled).toBe(false)
    closing.resolve(); await drain
  })

  it('all releases join the actual close and its rejection without retry or claiming held authority', async () => {
    const before = diagnostics().length
    const own = file(), closing = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), failure = new Error('close unproven')
    own.close.mockImplementation(() => { entered.resolve(); return closing.promise })
    io.open.mockResolvedValue(own)
    const guard = await tryAcquireTargetGuard(paths, true)
    if (guard === undefined) throw new Error('Expected guard')
    const actual = guard.release(); expect(guard.release()).toBe(actual)
    expect(() => guard.assertHeld()).toThrow('releasing or released')
    await entered.promise
    const rejected = expect(actual).rejects.toMatchObject({ release: 'unproven', errors: [failure] })
    closing.reject(failure); await rejected
    expect(guard.release()).toBe(actual)
    await expect(guard.release()).rejects.toMatchObject({ release: 'unproven', errors: [failure] })
    expect(own.close).toHaveBeenCalledTimes(1)
    expect(diagnostics()).toHaveLength(before + 1)
    expect(diagnostics().at(-1)).toMatchObject({ source: 'guard-release', outcome: 'unproven', errors: [
      { message: 'Target guard release is unproven', errors: [{ message: 'close unproven' }] },
    ] })
  })

  it('preserves both acquisition and cleanup failures without advertising the descriptor as released', async () => {
    const before = diagnostics().length
    const own = file(), acquire = new Error('addon failure'), close = new Error('close unproven')
    io.open.mockResolvedValue(own); io.flock.mockRejectedValue(acquire); own.close.mockRejectedValue(close)
    const actual = tryAcquireTargetGuard(paths, true)
    await expect(actual).rejects.toBeInstanceOf(AggregateError)
    await expect(actual).rejects.toMatchObject({ errors: [acquire, { release: 'unproven', errors: [close] }] })
    expect(own.close).toHaveBeenCalledTimes(1)
    expect(diagnostics()).toHaveLength(before + 1)
    expect(diagnostics().at(-1)).toMatchObject({ source: 'guard-acquisition', outcome: 'unproven', errors: [
      { message: 'Target guard acquisition and cleanup failed', errors: [
        { message: 'addon failure' }, { message: 'Target guard release is unproven', errors: [{ message: 'close unproven' }] },
      ] },
    ] })
  })
})
