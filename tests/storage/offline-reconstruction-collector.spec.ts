import { fixtureDirectory } from '../fixture-directory.js'
import { chmod, cp, lstat, mkdir, mkdtemp, open as openFile, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createBlockStart } from '../../src/source/block-tag.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import { SESSION_NEEDS_RECOVERY, SESSION_READ_NOT_INITIALIZED } from '../../src/storage/core/store-types.js'
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import type { ReconstructionSourceOptions } from '../../src/storage/reconstruction/reconstruction-source.js'
import type { TargetGuardHandle } from '../../src/storage/core/store-types.js'
import type { SessionFileOptions } from '../../src/storage/core/files.js'
import { createStartupTestContext } from '../startup-context.js'
import { offlineSessionFixture, offlineFileBytes, expectOfflineGuardAvailable } from './offline-session-fixture.js'

const sourceBoundary = vi.hoisted(() => ({
  observe: undefined as ((source: ReconstructionSourceResource, options: ReconstructionSourceOptions) => void) | undefined,
  acquired: undefined as ((guard: TargetGuardHandle | undefined) => void) | undefined,
  classified: undefined as ((options: SessionFileOptions) => void) | undefined,
}))
vi.mock('../../dist/storage/core/target-guard.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/core/target-guard.js')>()
  return { ...actual, tryAcquireTargetGuard(...input: Parameters<typeof actual.tryAcquireTargetGuard>) {
    const result = actual.tryAcquireTargetGuard(...input)
    if (sourceBoundary.acquired === undefined) return result
    return result.then(guard => { sourceBoundary.acquired!(guard); return guard })
  } }
})
vi.mock('../../dist/storage/core/files.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/core/files.js')>()
  return { ...actual, classifySessionFiles(options: SessionFileOptions) {
    const resource = actual.classifySessionFiles(options)
    sourceBoundary.classified?.(options)
    return resource
  } }
})
vi.mock('../../dist/storage/reconstruction/reconstruction-source.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/storage/reconstruction/reconstruction-source.js')>()
  return { ...actual, openReconstructionSource(options: ReconstructionSourceOptions) {
    const source = actual.openReconstructionSource(options)
    sourceBoundary.observe?.(source, options)
    return source
  } }
})

const { collectOfflineReconstructionSource, SESSION_SOURCE_NOT_READY } = await import(new URL('../../dist/storage/reconstruction/offline-reconstruction-collector.js', import.meta.url).href) as typeof import('../../src/storage/reconstruction/offline-reconstruction-collector.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { getStorageFaultRetention } = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')
const { prepareTargetReconstruction } = await import(new URL('../../dist/storage/reconstruction/target-reconstruction-selection.js', import.meta.url).href) as typeof import('../../src/storage/reconstruction/target-reconstruction-selection.js')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
function pending(promise: Promise<unknown>) {
  const value = { settled: false }
  void promise.then(() => { value.settled = true }, () => { value.settled = true })
  return value
}
/** One actual ChildProcess lifetime. Error notifies the caller; only close proves this
 * process and its owned stdio finished. A failed spawn has no pid/exit to await. */
function actualChildClose(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawned: boolean }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, spawned: child.pid !== undefined }))
  })
}


describe('healthy offline reconstruction source collection', () => {
  it('uses no Agent, one complete public read and real read-only SQL, preserves bytes/mtime and source key order before returning the guard', async () => {
    const f = await offlineSessionFixture(270)
    const observed: ReconstructionSourceResource[] = []
    const classifications: SessionFileOptions[] = []
    sourceBoundary.classified = options => { classifications.push(options) }
    let collecting: Promise<Awaited<ReturnType<typeof collectOfflineReconstructionSource>>> | undefined
    sourceBoundary.observe = (source, options) => {
      if (options.guard.paths.canonicalRoot === f.root && options.guard.paths.sessionId === f.specification.sessionId) {
        observed.push(source) // Own the actual returned resource before adding any instance observation.
      }
    }
    try {
      const before = await offlineFileBytes(f.directory), open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      let reads = 0, closes = 0
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        expect(args).toEqual([f.specification.sessionId, 'read'])
        const reader = await open(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
        reader.read = async (...parameters) => { reads++; expect(parameters).toEqual([0]); return read(...parameters) }
        reader.close = async () => { closes++; await close() }
        return reader
      })
      const faults = getStorageFaultRetention(), prior = faults.read({ canonicalRoot: f.root })
      collecting = collectOfflineReconstructionSource(f.ctx, f.specification, f.request())
      const material = await collecting
      expect({ reads, closes }).toEqual({ reads: 1, closes: 1 })
      expect(f.ctx.agents.list()).toEqual([])
      expect(material.input.rawPrefix).toEqual(f.events)
      expect(material.input.rawPrefix.map(event => Object.keys(event as object))).toEqual(f.events.map(event => Object.keys(event)))
      expect(prepareTargetReconstruction(material.input).rawPrefix).toEqual(f.events)
      await expectOfflineGuardAvailable(f.paths)
      expect(faults.read({ canonicalRoot: f.root })).toEqual(prior)
      expect(await offlineFileBytes(f.directory)).toEqual(before)
      expect(observed).toHaveLength(1)
      expect(classifications).toHaveLength(1)
      expect(classifications[0]!.guard.paths).toEqual(f.paths)
      expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
    } finally {
      await collecting?.then(() => undefined, () => undefined)
      sourceBoundary.observe = undefined
      sourceBoundary.classified = undefined
      vi.restoreAllMocks(); await f.dispose()
    }
  })

  it('does not issue classification after cancellation crosses the actual acquired-guard continuation', async () => {
    const f = await offlineSessionFixture(), controller = new AbortController(), A = new Error('Offline acquisition cancelled')
    let acquisitions = 0, classifications = 0
    let acquiredPaths: TargetGuardHandle['paths'] | undefined
    const publicOpen = vi.spyOn(f.ctx.sessionPersistence, 'open')
    sourceBoundary.acquired = guard => {
      acquiredPaths = guard?.paths
      acquisitions++
      // The genuine acquisition is delivered first. These deterministic Promise turns
      // cancel after acquireOfflineGuard resumes but before its caller can start IO.
      queueMicrotask(() => queueMicrotask(() => controller.abort(A)))
    }
    sourceBoundary.classified = () => { classifications++ }
    try {
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request(), controller.signal)).rejects.toBe(A)
      expect(acquisitions).toBe(1)
      expect(acquiredPaths).toEqual(f.paths)
      expect(classifications).toBe(0)
      expect(publicOpen).not.toHaveBeenCalled()
      sourceBoundary.acquired = undefined
      await expectOfflineGuardAvailable(f.paths)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally {
      sourceBoundary.acquired = undefined; sourceBoundary.classified = undefined
      vi.restoreAllMocks(); await f.dispose()
    }
  })

  it.each(['behind', 'ahead', 'different'] as const)('rejects an unaligned entire %s parent even when the explicit C prefix agrees', async mode => {
    const f = await offlineSessionFixture(4, mode === 'different')
    try {
      if (mode === 'behind') await f.appendDurableOnly()
      if (mode === 'ahead') await f.appendSqlOnly()
      const before = await offlineFileBytes(f.directory)
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request(1))).rejects.toMatchObject({ code: SESSION_NEEDS_RECOVERY })
      await expectOfflineGuardAvailable(f.paths)
      expect(await offlineFileBytes(f.directory)).toEqual(before)
    } finally { await f.dispose() }
  })

  it.each(['behind', 'different'] as const)('preserves corrupt shared SQL coverage when the parent is also %s', async mode => {
    const f = await offlineSessionFixture(140, mode === 'different')
    const observed: ReconstructionSourceResource[] = []
    let collecting: Promise<unknown> | undefined
    sourceBoundary.observe = (source, options) => {
      if (options.guard.paths.canonicalRoot !== f.root || options.guard.paths.sessionId !== f.specification.sessionId) return
      observed.push(source) // Register the real returned reader before its own method fault.
      const raw = source.readRawRefs
      // Deliberately damaged DTO boundary in these two negative cases only. First await
      // the complete genuine SQL read, then omit seq130; this is not a healthy SQL result.
      // The resource, closed proof, Guard and original source files remain unchanged.
      vi.spyOn(source, 'readRawRefs').mockImplementation(async function (this: ReconstructionSourceResource, range) {
        const refs = await raw.call(this, range)
        return refs.filter(ref => ref.seq !== 130)
      })
    }
    try {
      if (mode === 'behind') await f.appendDurableOnly()
      collecting = collectOfflineReconstructionSource(f.ctx, f.specification, f.request(1))
      const error = await collecting.catch(cause => cause as Error & { code?: string })
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('missing accepted seq')
      expect((error as { code?: string }).code).not.toBe(SESSION_NEEDS_RECOVERY)
      await expectOfflineGuardAvailable(f.paths)
      expect(observed).toHaveLength(1)
      expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
    } finally {
      await collecting?.then(() => undefined, () => undefined)
      sourceBoundary.observe = undefined
      vi.restoreAllMocks(); await f.dispose()
    }
  })

  it('does not create a missing root or guard and distinguishes absent DSH from existing uninitialized DSH', async () => {
    const f = await offlineSessionFixture()
    try {
      const absentRoot = join(f.directory, 'never-created')
      await expect(collectOfflineReconstructionSource(f.ctx, { ...f.specification, storageRoot: absentRoot }, f.request())).rejects.toMatchObject({ code: SESSION_READ_NOT_INITIALIZED })
      await expect(lstat(absentRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(collectOfflineReconstructionSource(f.ctx, { ...f.specification, sessionId: SessionId('missing') }, f.request())).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await readdir(f.root)).sort()).toEqual([basename(f.paths.databasePath), basename(f.paths.guardPath)].sort())
      const missingGuard = f.paths.guardPath + '.saved'
      await rename(f.paths.guardPath, missingGuard)
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request())).rejects.toMatchObject({ code: SESSION_READ_NOT_INITIALIZED })
      await expect(lstat(f.paths.guardPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await rename(missingGuard, f.paths.guardPath)
    } finally { await f.dispose() }
  })

  it('preserves permission/format lookup failure rather than reporting a missing Session', async () => {
    const f = await offlineSessionFixture(), A = new Error('actual stat permission boundary')
    try {
      const stat = vi.spyOn(f.ctx.sessionPersistence, 'stat').mockRejectedValue(A)
      await expect(collectOfflineReconstructionSource(f.ctx, { ...f.specification, storageRoot: join(f.directory, 'absent') }, f.request())).rejects.toBe(A)
      expect(stat).toHaveBeenCalledOnce()
      await expect(lstat(join(f.directory, 'absent'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it.each(['empty', 'partial', 'foreign', 'wrong-root', 'alien', 'recovery'] as const)('preserves the %s files and uses no writable fallback', async mode => {
    const f = await offlineSessionFixture()
    try {
      if (mode === 'empty') await writeFile(f.paths.databasePath, '')
      if (mode === 'partial') {
        await rm(f.paths.databasePath)
        const database = new DatabaseSync(f.paths.databasePath)
        try { database.exec('CREATE TABLE unrelated_partial(value TEXT)') } finally { database.close() }
      }
      if (mode === 'foreign') f.specification.meterSignature = 'foreign-meter'
      if (mode === 'wrong-root') {
        f.specification.sessionId = SessionId('a-different-session')
        const other = sessionPaths(f.root, f.specification.sessionId)
        await rename(f.paths.databasePath, other.databasePath); await rename(f.paths.guardPath, other.guardPath)
      }
      if (mode === 'alien') { await rm(f.paths.databasePath); await mkdir(f.paths.databasePath) }
      if (mode === 'recovery') await rename(f.paths.databasePath, f.paths.recoveryPath)
      const before = await offlineFileBytes(f.directory)
      const error = await collectOfflineReconstructionSource(f.ctx, f.specification, f.request()).catch(cause => cause as Error & { code?: string })
      expect(error).toBeInstanceOf(Error)
      if (mode === 'empty') expect((error as { code?: string }).code).toBe(SESSION_READ_NOT_INITIALIZED)
      if (mode === 'recovery') expect((error as { code?: string }).code).toBe(SESSION_NEEDS_RECOVERY)
      if (mode === 'foreign') expect((error as Error).message).toContain('identity or meter')
      await expectOfflineGuardAvailable(mode === 'wrong-root' ? sessionPaths(f.root, f.specification.sessionId) : f.paths)
      expect(await offlineFileBytes(f.directory)).toEqual(before)
    } finally { await f.dispose() }
  })

  it.runIf(process.platform !== 'win32')('preserves the actual POSIX permission error without converting it to missing or recovery', async () => {
    const f = await offlineSessionFixture()
    try {
      await chmod(f.paths.databasePath, 0)
      const error = await collectOfflineReconstructionSource(f.ctx, f.specification, f.request()).catch(cause => cause as Error & { code?: string })
      expect(error).toBeInstanceOf(Error)
      expect((error as { code?: string }).code).toBe('EACCES')
      await expectOfflineGuardAvailable(f.paths)
    } finally { await chmod(f.paths.databasePath, 0o600); await f.dispose() }
  })

  it('refuses an independent live process guard immediately without opening the public source', async () => {
    const f = await offlineSessionFixture()
    const child = fork(new URL('../fixtures/storage-target-guard-child.mjs', import.meta.url), [f.root, f.specification.sessionId],
      { execPath: process.execPath, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const closed = actualChildClose(child)
    try {
      expect((await once(child, 'message'))[0]).toMatchObject({ status: 'ready' })
      const acquired = once(child, 'message'); child.send({ id: 1, op: 'acquire', existingOnly: true })
      expect((await acquired)[0]).toMatchObject({ status: 'held' })
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request())).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(open).not.toHaveBeenCalled()
      const released = once(child, 'message'); child.send({ id: 2, op: 'release' })
      expect((await released)[0]).toMatchObject({ status: 'released' })
      child.send({ id: 3, op: 'exit' }); expect((await closed).code).toBe(0)
      await expectOfflineGuardAvailable(f.paths)
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
      vi.restoreAllMocks(); await f.dispose()
    }
  })

  it('preserves a real cold journal and refuses a real spilled hot journal without restoring or writing it', async () => {
    const f = await offlineSessionFixture()
    try {
      const writer = new DatabaseSync(f.paths.databasePath)
      try { writer.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT') } finally { writer.close() }
      const cold = await offlineFileBytes(f.directory)
      expect((await readFile(f.paths.databasePath + '-journal')).length).toBeGreaterThan(0)
      await collectOfflineReconstructionSource(f.ctx, f.specification, f.request())
      expect(await offlineFileBytes(f.directory)).toEqual(cold)
      const child = fork(new URL('./fixtures/hot-journal-child.mjs', import.meta.url), [f.paths.databasePath],
        { execPath: process.execPath, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      const closed = actualChildClose(child), spilled = once(child, 'message')
      try { expect((await spilled)[0]).toBe('journal-spilled'); child.kill('SIGKILL'); await closed }
      finally {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await closed
      }
      const hot = await offlineFileBytes(f.directory)
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request())).rejects.toMatchObject({ code: SESSION_NEEDS_RECOVERY })
      expect(await offlineFileBytes(f.directory)).toEqual(hot)
      await expectOfflineGuardAvailable(f.paths)
    } finally { await f.dispose() }
  })

  it('rejects a live Agent instead of treating a missing Shutter Binding as offline', async () => {
    const f = await offlineSessionFixture()
    try {
      const agent = await f.ctx.agents.resume({ resumeSessionId: f.specification.sessionId })
      try {
        const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
        expect(() => collectOfflineReconstructionSource(f.ctx, f.specification, f.request())).toThrowError(expect.objectContaining({ code: SESSION_SOURCE_NOT_READY }))
        expect(open).not.toHaveBeenCalled()
      } finally { vi.restoreAllMocks(); await agent.dispose() }
    } finally { await f.dispose() }
  })

  it('cancels only the waiter while an issued public read keeps the real source guard until lexical cleanup exits', async () => {
    const f = await offlineSessionFixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const cancellation = new AbortController(), A = new Error('caller cancelled')
    let closeCalls = 0
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    try {
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const reader = await open(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
        reader.read = async (...parameters) => { entered.resolve(); await deliver.promise; return read(...parameters) }
        reader.close = async () => { closeCalls++; await close() }
        return reader
      })
      const actual = collectOfflineReconstructionSource(f.ctx, f.specification, f.request(), cancellation.signal)
      const waiting = waitForExecution(actual, cancellation.signal)
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Read gate was bypassed') })])
      cancellation.abort(A); await expect(waiting).rejects.toBe(A)
      const state = pending(actual)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false); expect(closeCalls).toBe(0)
      deliver.resolve(); await expect(actual).rejects.toBe(A)
      expect(closeCalls).toBe(1); await expectOfflineGuardAvailable(f.paths)
    } finally { deliver.resolve(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('joins a real issued source page on caller-scope disposal before releasing the guard', async () => {
    const f = await offlineSessionFixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const observed: ReconstructionSourceResource[] = []
    let actual: Promise<unknown> | undefined, disposal: Promise<void> | undefined
    sourceBoundary.observe = (source, options) => {
      if (options.guard.paths.canonicalRoot !== f.root || options.guard.paths.sessionId !== f.specification.sessionId) return
      observed.push(source) // Register the actual source before installing its finite page gate.
      const original = source.readReconstructionSourceBatch
      vi.spyOn(source, 'readReconstructionSourceBatch').mockImplementation(async function (this: ReconstructionSourceResource, input) {
        const actual = original.call(this, input)
        void actual.catch(() => undefined)
        if (input.kind === 'prefix') { entered.resolve(); await deliver.promise }
        return actual
      })
    }
    try {
      const caller = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
      await caller.await()
      actual = collectOfflineReconstructionSource(caller.ctx, f.specification, f.request())
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Page gate was bypassed') })])
      expect(observed).toHaveLength(1)
      disposal = caller.dispose()
      const state = pending(disposal)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(state.settled).toBe(false)
      deliver.resolve()
      await expect(actual).rejects.toMatchObject({ name: 'AbortError' })
      await disposal; await expectOfflineGuardAvailable(f.paths)
      expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
    } finally {
      deliver.resolve()
      await Promise.allSettled([...(actual === undefined ? [] : [actual]), ...(disposal === undefined ? [] : [disposal])])
      sourceBoundary.observe = undefined
      vi.restoreAllMocks(); await f.dispose()
    }
  })

  it('releases an already-delivered actual source after public open failure and preserves A if scope removal also fails C', async () => {
    const f = await offlineSessionFixture(), A = new Error('public open failed after SQL ready'), C = new Error('caller effect cleanup failed')
    try {
      const effect = f.ctx.effect.bind(f.ctx)
      vi.spyOn(f.ctx, 'effect').mockImplementation((...args) => {
        const dispose = Reflect.apply(effect, f.ctx, args)
        return new Proxy(dispose, { async apply(target, receiver, parameters) { await Reflect.apply(target, receiver, parameters); throw C } })
      })
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockRejectedValue(A)
      await expect(collectOfflineReconstructionSource(f.ctx, f.specification, f.request())).rejects.toMatchObject({ cause: A, errors: [A, C] })
      await expectOfflineGuardAvailable(f.paths)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it.each(['spawned', 'not-spawned'] as const)('keeps child errors separate from actual process/stdio close when %s', async mode => {
    const f = await offlineSessionFixture()
    const logs = join(fixtureDirectory, `offline-child-close-${mode}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const fixtureURL = new URL('../fixtures/storage-target-guard-child.mjs', import.meta.url)
    const options = { execPath: mode === 'spawned' ? process.execPath : join(logs, 'nonexistent-node'), execArgv: [] }
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ node: process.version, mode, options, fixture: fileURLToPath(fixtureURL),
      args: [f.root, f.specification.sessionId], scope: 'Real finite child; controlled parent error event while IPC remains responsive, versus actual failed spawn' }, null, 2))
    const child = fork(fixtureURL, [f.root, f.specification.sessionId], { ...options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const closed = actualChildClose(child), state = pending(closed), reported = Promise.withResolvers<never>()
    void reported.promise.catch(() => undefined)
    const record = (value: unknown) => appendFileSync(join(logs, 'events.jsonl'), JSON.stringify(value) + '\n')
    let exited = false, stdoutEOF = false, stderrEOF = false
    child.on('error', cause => { record({ error: cause.message }); reported.reject(cause) })
    child.on('exit', (code, signal) => { exited = true; record({ exit: code, signal }) })
    child.on('close', (code, signal) => record({ close: code, signal, spawned: child.pid !== undefined }))
    child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
    child.stderr!.on('data', value => appendFileSync(join(logs, 'stderr.log'), value))
    child.stdout!.on('end', () => { stdoutEOF = true; record({ stdoutEOF }) })
    child.stderr!.on('end', () => { stderrEOF = true; record({ stderrEOF }) })
    child.stdout!.on('error', cause => record({ stdoutError: cause.message }))
    child.stderr!.on('error', cause => record({ stderrError: cause.message }))
    child.stdout!.on('close', () => record({ stdoutClosed: true, stdoutEOF }))
    child.stderr!.on('close', () => record({ stderrClosed: true, stderrEOF }))
    try {
      if (mode === 'not-spawned') {
        await expect(reported.promise).rejects.toMatchObject({ code: 'ENOENT' })
        expect(child.pid).toBeUndefined()
        expect((await closed).spawned).toBe(false)
        expect(exited).toBe(false)
      } else {
        expect((await once(child, 'message'))[0]).toMatchObject({ status: 'ready' })
        const held = once(child, 'message'); child.send({ id: 1, op: 'acquire', existingOnly: true })
        expect((await held)[0]).toMatchObject({ status: 'held' })
        const A = new Error('Controlled IPC-side error before actual child exit')
        child.emit('error', A)
        await expect(reported.promise).rejects.toBe(A)
        const responsive = once(child, 'message'); child.send({ id: 2, op: 'unknown-command' })
        expect((await responsive)[0]).toMatchObject({ id: 2, status: 'error', message: 'Unknown fixture command' })
        // A real IPC round and a real cross-process lock attempt intervene after the error.
        await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
        expect(state.settled).toBe(false); expect(exited).toBe(false)
        expect({ stdoutEOF, stderrEOF }).toEqual({ stdoutEOF: false, stderrEOF: false })
        child.kill('SIGKILL')
        expect(await closed).toEqual({ code: null, signal: 'SIGKILL', spawned: true })
        expect(exited).toBe(true)
        expect({ stdoutEOF, stderrEOF }).toEqual({ stdoutEOF: true, stderrEOF: true })
        await expectOfflineGuardAvailable(f.paths)
      }
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
      await f.dispose()
    }
  })

  it.runIf(process.platform !== 'win32').each((['source', 'product'] as const).flatMap(role =>
    (['throw', 'diagnostic', 'public-close', 'success-throw'] as const).map(mode => ({ role, mode }))))
    ('preserves actual $role work/cleanup causes; $mode retains only unproven resources through GC and natural exit', async ({ role, mode }) => {
    const f = await offlineSessionFixture()
    const logs = join(fixtureDirectory, `offline-${role}-fault-${mode}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const secondModule = join(logs, 'second-module')
    await cp(new URL('../../dist/', import.meta.url), join(secondModule, 'dist'), { recursive: true })
    await writeFile(join(logs, 'package.json'), '{"type":"module"}')
    // This cross-module fixture intentionally shares the actual host SDK; it is not an
    // installation proof. The child owns no guard-release/clear/retry escape hatch.
    await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondModule, 'node_modules'), 'dir')
    const dataPath = join(logs, 'public-read-owned.bin')
    await writeFile(dataPath, 'actual offline read-owned file')
    const input = { logs, role, mode, dataPath, specification: f.specification, request: f.request(), persistenceRoot: join(f.directory, 'sessions'), secondModule }
    const sources: Record<string, string> = {}, modules: Record<string, string> = {}
    for (const name of ['reconstruction/offline-reconstruction-collector', 'core/offline-session-read', 'reconstruction/reconstruction-collector', 'reconstruction/reconstruction-source', 'session-read-store', 'session-product-reader', 'session-reader', 'worker', 'core/fault-retention', 'core/target-guard']) {
      sources[name] = createHash('sha256').update(await readFile(new URL(`../../src/storage/${name}.ts`, import.meta.url))).digest('hex')
      modules[name] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${name}.js`, import.meta.url))).digest('hex')
    }
    const fixtureURL = new URL('./fixtures/offline-source-fault-child.mjs', import.meta.url)
    const execArgv = ['--expose-gc', '--import', new URL('./fixtures/offline-source-close-preload.mjs', import.meta.url).href]
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, cwd: process.cwd(), node: process.version, execPath: process.execPath,
      platform: process.platform, execArgv, argv: [fileURLToPath(fixtureURL), JSON.stringify(input)], sources, modules,
      scope: 'Actual source/product read-only worker/native close injection; diagnostic closes DB then exits nonzero, throw omits native ACK. Public-close augments the real handle with a real read-owned FD/flock, then rejects A/B while that FD remains. No actual OS syscall failure or official backend extra-FD claim.' }, null, 2))
    await writeFile(join(logs, 'source-events.json'), JSON.stringify(f.events))
    await cp(f.directory, join(logs, 'source-files'), { recursive: true })
    await writeFile(join(logs, 'stdout.log'), ''); await writeFile(join(logs, 'stderr.log'), '')
    interface Evidence { kind: string; message?: string; diagnostic?: readonly unknown[]; [key: string]: unknown }
    const entered = Promise.withResolvers<Evidence>(), retired = Promise.withResolvers<Evidence>(), collected = Promise.withResolvers<Evidence>(), failure = Promise.withResolvers<never>()
    const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>(), outEnd = Promise.withResolvers<void>(), errEnd = Promise.withResolvers<void>()
    for (const state of [entered, retired, collected, failure, exited, outEnd, errEnd]) void state.promise.catch(() => undefined)
    const child = fork(fixtureURL, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const closed = actualChildClose(child)
    const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
    let ended = false, stderr = ''
    const fail = (cause: unknown) => { entered.reject(cause); retired.reject(cause); collected.reject(cause); failure.reject(cause) }
    child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
    child.stderr!.on('data', value => { stderr += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
    child.stdout!.on('end', () => { record('event', 'stdout-end'); outEnd.resolve() })
    child.stderr!.on('end', () => { record('event', 'stderr-end'); errEnd.resolve() })
    child.stdout!.on('error', cause => { outEnd.reject(cause); fail(cause) })
    child.stderr!.on('error', cause => { errEnd.reject(cause); fail(cause) })
    child.stdout!.on('close', () => {
      record('event', { stdioClosed: 'stdout', eof: child.stdout!.readableEnded })
      if (!child.stdout!.readableEnded) { const cause = new Error('Offline child stdout closed without EOF'); outEnd.reject(cause); fail(cause) }
    })
    child.stderr!.on('close', () => {
      record('event', { stdioClosed: 'stderr', eof: child.stderr!.readableEnded })
      if (!child.stderr!.readableEnded) { const cause = new Error('Offline child stderr closed without EOF'); errEnd.reject(cause); fail(cause) }
    })
    child.on('message', (value: Evidence) => {
      record('from-child', value)
      if (value.kind === 'entered') entered.resolve(value)
      if (value.kind === 'retired') retired.resolve(value)
      if (value.kind === 'collected') collected.resolve(value)
      if (value.kind === 'failed') fail(new Error(`${value.message}\n${logs}`))
    })
    child.on('error', fail)
    child.on('close', (code, signal) => record('event', { close: code, signal, spawned: child.pid !== undefined }))
    child.on('exit', (code, signal) => {
      ended = true; record('event', { exit: code, signal })
      const cause = new Error(`Offline source child exited ${code}/${signal}: ${stderr}\n${logs}`)
      entered.reject(cause); retired.reject(cause); collected.reject(cause); exited.resolve({ code, signal })
    })
    const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
    const dataLock = async (unresolved: boolean) => {
      if (mode !== 'public-close') return
      const data = await openFile(dataPath, 'r')
      try {
        if (unresolved) await expect(tryLockExclusive(data.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) })
        else await tryLockExclusive(data.fd)
        record('data', { busy: unresolved })
      } finally { await data.close() }
    }
    const busy = async () => {
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await dataLock(true)
      record('guard', { acquired: false, busy: true })
    }
    const available = async () => { await expectOfflineGuardAvailable(f.paths); await dataLock(false); record('guard', { acquired: true }) }
    try {
      expect(await entered.promise).toEqual({ kind: 'entered', settled: false, nativeClosed: 0, workerExited: 0, workerCreated: 1, closeCalls: 1 })
      await busy(); send('release')
      const first = await retired.promise
      expect(first).toMatchObject({ originalCause: true, hostDisposed: true, noAgents: true, nativeClosed: mode === 'throw' || mode === 'success-throw' ? -1 : 1, workerExited: 1, closeCalls: 1 })
      if (mode === 'success-throw') expect(first.errors).toEqual([{ name: 'Error', message: 'Injected actual offline source DatabaseSync.close failure' }])
      expect(first.diagnostic).toHaveLength(mode === 'diagnostic' ? 0 : 1)
      if (mode === 'diagnostic') await available(); else await busy()
      send('gc')
      expect(await collected.promise).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: first.diagnostic, runtime: { version: process.version } })
      if (mode === 'diagnostic') await available(); else await busy()
      send('finish')
      const [exit] = await Promise.race([Promise.all([exited.promise, outEnd.promise, errEnd.promise]), failure.promise])
      expect(exit).toEqual({ code: 0, signal: null })
      expect(stderr).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
      await available()
    } finally {
      if (!ended && child.pid !== undefined) child.kill('SIGKILL')
      await closed
      await f.dispose()
    }
  })
})
