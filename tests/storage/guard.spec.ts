import { execFile, fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { materializeStorageRoot, readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { TargetGuardBusyError, tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import type { TargetGuardHandle } from '../../src/storage/core/store-types.js'

const directories: string[] = [], held = new Set<TargetGuardHandle>(), children: Peer[] = []
afterEach(async () => {
  await Promise.all([...held].map(guard => guard.release())); held.clear()
  await Promise.all(children.splice(0).map(peer => peer.stop()))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
async function paths(id = 'session') {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-guard-')); directories.push(directory)
  return sessionPaths(await materializeStorageRoot(directory), id)
}
async function acquire(target: Awaited<ReturnType<typeof paths>>, existingOnly = false) {
  const guard = await tryAcquireTargetGuard(target, existingOnly)
  if (guard === undefined) throw new Error('Expected guard to exist')
  held.add(guard)
  return guard
}
interface Reply { id?: number; status: string; code?: string; message?: string }
class Peer {
  readonly child: ChildProcess | Worker
  readonly ready: Promise<void>
  readonly exited: Promise<void>
  private next = 0
  private ended = false
  private readonly waiting = new Map<number, { resolve(value: Reply): void; reject(error: Error): void }>()
  constructor(root: string, sessionId: string, worker = false) {
    const fixture = new URL('../fixtures/storage-target-guard-child.mjs', import.meta.url)
    this.child = worker ? new Worker(fixture, { argv: [root, sessionId] })
      : fork(fixture, [root, sessionId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const ready = Promise.withResolvers<void>(); this.ready = ready.promise
    this.child.on('message', (reply: Reply) => {
      if (reply.status === 'ready') ready.resolve()
      else if (reply.id !== undefined) { this.waiting.get(reply.id)?.resolve(reply); this.waiting.delete(reply.id) }
    })
    this.child.on('error', error => { ready.reject(error); for (const waiter of this.waiting.values()) waiter.reject(error) })
    this.exited = new Promise(resolve => this.child.once('exit', () => {
      this.ended = true
      const error = new Error('Guard fixture exited before replying')
      ready.reject(error)
      for (const waiter of this.waiting.values()) waiter.reject(error)
      this.waiting.clear(); resolve()
    }))
    children.push(this)
  }
  async command(op: string, existingOnly = false): Promise<Reply> {
    await this.ready
    const id = ++this.next, result = Promise.withResolvers<Reply>()
    this.waiting.set(id, result)
    this.send({ id, op, existingOnly })
    return result.promise
  }
  send(message: object): void {
    if (this.child instanceof Worker) this.child.postMessage(message)
    else this.child.send(message)
  }
  async stop(): Promise<void> {
    if (!this.ended) {
      if (this.child instanceof Worker) await this.child.terminate()
      else this.child.kill('SIGKILL')
    }
    await this.exited
  }
}

describe('real target guard ownership', () => {
  it('leaves missing existing-only reads untouched, including a missing root', async () => {
    const target = await paths()
    expect(await tryAcquireTargetGuard(target, true)).toBeUndefined()
    expect(await readdir(target.canonicalRoot)).toEqual([])
    await rm(target.canonicalRoot, { recursive: true })
    expect(await tryAcquireTargetGuard(target, true)).toBeUndefined()
    await expect(tryAcquireTargetGuard(target, false)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readStorageRoot(target.canonicalRoot)).toBeUndefined()
  })

  it('arbitrates independent same-process descriptors and preserves the stable empty inode', async () => {
    const target = await paths('汉😀/a-recovery'), first = await acquire(target)
    first.assertHeld()
    const before = await lstat(target.guardPath, { bigint: true })
    await expect(tryAcquireTargetGuard(target, false)).rejects.toBeInstanceOf(TargetGuardBusyError)
    const release = first.release()
    expect(first.release()).toBe(release)
    expect(() => first.assertHeld()).toThrow('releasing or released')
    await release
    const after = await lstat(target.guardPath, { bigint: true })
    expect([after.dev, after.ino, after.size]).toEqual([before.dev, before.ino, 0n])
    const next = await acquire(target, true); next.assertHeld()
    expect(await readdir(target.canonicalRoot)).toEqual([target.guardPath.slice(target.canonicalRoot.length + 1)])
  })

  it('uses the same arbiter through canonical root aliases and separates sessions', async () => {
    const target = await paths(), alias = target.canonicalRoot + '-alias'; directories.push(alias)
    await symlink(target.canonicalRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const root = await readStorageRoot(alias)
    if (root === undefined) throw new Error('Alias disappeared')
    const guard = await acquire(target)
    await expect(tryAcquireTargetGuard(sessionPaths(root, target.sessionId), true)).rejects.toBeInstanceOf(TargetGuardBusyError)
    const other = await acquire(sessionPaths(root, 'different')); other.assertHeld(); guard.assertHeld()
  })

  it('refuses nonempty files and symlinks without truncating or deleting them', async () => {
    const target = await paths()
    await writeFile(target.guardPath, 'foreign data')
    await expect(tryAcquireTargetGuard(target, false)).rejects.toThrow('empty regular file')
    expect((await lstat(target.guardPath)).size).toBe(12)
    await rm(target.guardPath)
    const foreign = join(target.canonicalRoot, 'foreign'); await writeFile(foreign, '')
    await linkRejectedEntry(foreign, target.guardPath)
    await expect(tryAcquireTargetGuard(target, false)).rejects.toThrow()
    expect((await lstat(target.guardPath)).isSymbolicLink()).toBe(true)
  })

  it('refuses a dangling guard link for both read and materialization without creating its outside target', async () => {
    const target = await paths(), outside = target.canonicalRoot + '-foreign'; directories.push(outside)
    await linkRejectedEntry(outside, target.guardPath)
    const before = await lstat(target.guardPath, { bigint: true })
    for (const existingOnly of [true, false]) {
      await expect(tryAcquireTargetGuard(target, existingOnly)).rejects.toThrow()
      await expect(lstat(outside)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const after = await lstat(target.guardPath, { bigint: true })
    expect(after.isSymbolicLink()).toBe(true)
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
    expect(await readdir(target.canonicalRoot)).toEqual([target.guardPath.slice(target.canonicalRoot.length + 1)])
  })

  it.skipIf(process.platform === 'win32')('rejects a real FIFO without a writer through the actual child acquisition boundary', async () => {
    const target = await paths()
    await promisify(execFile)('mkfifo', [target.guardPath])
    const before = await lstat(target.guardPath, { bigint: true })
    expect(before.isFIFO()).toBe(true)
    const peer = new Peer(target.canonicalRoot, target.sessionId)
    // No writer is opened. A blocking O_RDONLY open cannot reach this IPC reply.
    expect(await peer.command('acquire', true)).toMatchObject({ status: 'error', message: 'Target guard must remain an empty regular file' })
    const after = await lstat(target.guardPath, { bigint: true })
    expect(after.isFIFO()).toBe(true)
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
    expect(await readdir(target.canonicalRoot)).toEqual([target.guardPath.slice(target.canonicalRoot.length + 1)])
  })

  it('opens existing-only guards without write access on local POSIX flock', async () => {
    const target = await paths(), guard = await acquire(target)
    await guard.release(); await chmod(target.guardPath, 0o400)
    const read = await acquire(target, true); read.assertHeld()
  })

  it('competes across processes immediately and reacquires after actual release', async () => {
    const target = await paths(), peer = new Peer(target.canonicalRoot, target.sessionId)
    expect(await peer.command('acquire')).toMatchObject({ status: 'held' })
    await expect(tryAcquireTargetGuard(target, true)).rejects.toBeInstanceOf(TargetGuardBusyError)
    const contender = new Peer(target.canonicalRoot, target.sessionId)
    expect(await contender.command('acquire', true)).toMatchObject({ status: 'error', code: 'ERR_SHUTTER_TARGET_BUSY' })
    expect(await peer.command('release')).toMatchObject({ status: 'released' })
    expect(await contender.command('acquire', true)).toMatchObject({ status: 'held' })
    expect(await contender.command('release')).toMatchObject({ status: 'released' })
    const next = await acquire(target, true); next.assertHeld()
  })

  it('uses the kernel arbiter across Worker threads with independent module realms', async () => {
    const target = await paths(), peer = new Peer(target.canonicalRoot, target.sessionId, true)
    expect(await peer.command('acquire')).toMatchObject({ status: 'held' })
    await expect(tryAcquireTargetGuard(target, true)).rejects.toBeInstanceOf(TargetGuardBusyError)
    expect(await peer.command('release')).toMatchObject({ status: 'released' })
    const next = await acquire(target, true)
    expect(await peer.command('acquire', true)).toMatchObject({ status: 'error', code: 'ERR_SHUTTER_TARGET_BUSY' })
    next.assertHeld()
  })

  it.runIf(process.platform === 'win32')('acquires an abandoned Windows mutex even while a competitor handle keeps the object alive', async () => {
    const target = await paths(), peer = new Peer(target.canonicalRoot, target.sessionId)
    expect(await peer.command('acquire')).toMatchObject({ status: 'held' })
    const { default: koffi } = await import('koffi'), library = koffi.load('kernel32.dll')
    const create = library.func('__stdcall', 'CreateMutexW', 'intptr', ['void*', 'int', 'str16'])
    const wait = library.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint'])
    const release = library.func('__stdcall', 'ReleaseMutex', 'int', ['intptr'])
    const close = library.func('__stdcall', 'CloseHandle', 'int', ['intptr'])
    const name = 'Global\\dsh-shutter-target-guard-' + createHash('sha256').update(target.guardPath.toLowerCase()).digest('hex')
    const handle = create(null, 0, name)
    expect(handle).not.toBe(0)
    let acquired = false
    try {
      expect(wait(handle, 0)).toBe(258)
      await peer.stop()
      const result = wait(handle, 0); acquired = result === 0 || result === 0x80
      expect(result).toBe(0x80)
    } finally {
      if (acquired) expect(release(handle)).toBe(1)
      expect(close(handle)).toBe(1)
    }
  })

  it.each(['normal exit', 'process death'])('the kernel releases ownership after %s without deleting the guard', async mode => {
    const target = await paths(), peer = new Peer(target.canonicalRoot, target.sessionId)
    expect(await peer.command('acquire')).toMatchObject({ status: 'held' })
    const before = await lstat(target.guardPath, { bigint: true })
    if (mode === 'normal exit') { await peer.ready; peer.send({ op: 'exit' }); await peer.exited }
    else await peer.stop()
    const next = await acquire(target, true); next.assertHeld()
    const after = await lstat(target.guardPath, { bigint: true })
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
  })
})
