import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, open, readFile, symlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { createStartupTestContext } from '../startup-context.js'

const { installStorageOwner, claimStorageBinding } = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { materializeStorageRoot, sessionPaths } = await import(new URL('../../dist/storage/core/paths.js', import.meta.url).href) as typeof import('../../src/storage/core/paths.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const { getStorageFaultRetention } = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')

function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
async function fixture() {
  const f = await createStartupTestContext(false), handle = await f.ctx.agents.create({ sessionId: SessionId('source-pin-close') })
  await f.ctx.sessions.flush(handle.agent.session)
  const reader = await f.ctx.sessionPersistence.open(handle.agent.id, 'read')
  let read
  try { read = await reader.read(0) } finally { await reader.close() }
  const root = await materializeStorageRoot(join(f.storageRoot, 'pin-reader')), paths = sessionPaths(root, handle.agent.id)
  const guard = (await tryAcquireTargetGuard(paths, false))!
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root, persistenceIdentity: f.ctx.sessionPersistence.identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: 'pin-meter' }, {
    rawEvents: read.events, routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }],
  }))
  await binding.prepareResources()
  return { ...f, root, paths, handle, owner, binding, async close() { await binding.drain(); await handle.dispose(); await owner.closed; await f.dispose() } }
}

describe('exact source Pin public read closure', () => {
  it('allows the acquired handle cleanup after Pin return/Binding drain starts and joins duplicate close once', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const pin = f.binding.borrowInitializationSource()
    let closes = 0
    try {
      const actual = pin.run(async () => {
        const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read'), close = reader.close.bind(reader)
        reader.close = async () => { closes++; await close() }
        try { const result = await reader.read(0); entered.resolve(); await deliver.promise; return result }
        finally { const one = pin.closeReadHandle(reader); expect(pin.closeReadHandle(reader)).toBe(one); await one }
      })
      await entered.promise
      const returned = pin.release(), drain = f.binding.drain(), returnedState = pending(returned), drainState = pending(drain)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(returnedState.settled).toBe(false); expect(drainState.settled).toBe(false); expect(closes).toBe(0)
      deliver.resolve(); await actual; await returned
      expect(await drain).toEqual({ release: 'released', errors: [] }); expect(closes).toBe(1)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { deliver.resolve(); await pin.release(); await f.close() }
  })

  it('keeps ordinary read failure healthy and rejects old-Pin cleanup of a new module handle without touching new SQL', async () => {
    const f = await fixture(), A = new Error('actual read work failed with fulfilled close'), pin = f.binding.borrowInitializationSource()
    try {
      await expect(pin.run(async () => {
        const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
        try { await reader.read(0); throw A } finally { await pin.closeReadHandle(reader) }
      })).rejects.toBe(A)
      await pin.release()
      expect(f.binding.draining).toBeUndefined()
      expect(await f.binding.run(() => f.binding.store.readIdentity())).toEqual(await f.binding.ready)
      expect(await f.binding.drain()).toEqual({ release: 'released', errors: [] })
      const folder = join(f.storageRoot, 'second-pin-module')
      await cp(new URL('../../dist/', import.meta.url), join(folder, 'dist'), { recursive: true })
      await writeFile(join(folder, 'package.json'), '{"type":"module"}')
      await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(folder, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
      const second = await import(pathToFileURL(join(folder, 'dist/storage/core/owner.js')).href) as typeof import('../../src/storage/core/owner.js')
      const secondStore = await import(pathToFileURL(join(folder, 'dist/storage/session-store.js')).href) as typeof import('../../src/storage/session-store.js')
      expect(second.claimStorageBinding).not.toBe(claimStorageBinding)
      const replacement = second.claimStorageBinding(f.owner, held => secondStore.SessionStore.open({ guard: held, meterSignature: 'pin-meter' }))
      await replacement.prepareResources()
      expect(replacement.store.constructor).toBe(secondStore.SessionStore)
      expect(replacement.ordered).not.toBe(f.binding.ordered)
      const newerPin = replacement.borrowInitializationSource()
      try {
        await newerPin.run(async () => {
          const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read'), close = reader.close.bind(reader)
          let closes = 0
          reader.close = async () => { closes++; await close() }
          try {
            await expect(pin.closeReadHandle(reader)).rejects.toThrow('returned source pin')
            expect(closes).toBe(0)
            expect(await replacement.store.readIdentity()).toEqual(await replacement.ready)
          } finally { await newerPin.closeReadHandle(reader) }
          expect(closes).toBe(1)
        })
      } finally { await newerPin.release() }
      expect(await replacement.drain()).toEqual({ release: 'released', errors: [] })
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
    } finally { await pin.release(); await f.close() }
  })

  it.runIf(process.platform !== 'win32').each(['read-error-close-error', 'success-close-error', 'read-error-close-ok', 'success-close-ok', 'sync-close-error', 'reentrant-close-ok', 'online-read-error-close-error',
    'ssi-application-success-close-ok', 'ssi-capture-success-close-ok',
    'ssi-application-read-error-close-ok', 'ssi-capture-read-error-close-ok',
    'ssi-application-sync-close-error', 'ssi-capture-sync-close-error',
    'ssi-application-read-error-close-error', 'ssi-capture-read-error-close-error',
    'ssi-application-notify-read-error-close-error',
    'seed-online-read-error-close-error', 'seed-offline-success-close-error', 'seed-offline-undefined-close-error',
    'archive-success-close-ok', 'archive-read-error-close-ok', 'archive-sync-close-error', 'archive-read-error-close-error'])('%s keeps actual read FD/guard until proven release or natural process exit', async mode => {
    const logs = join(fixtureDirectory, `pin-read-close-${mode}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const paths = sessionPaths(await materializeStorageRoot(join(logs, 'management')), 'pin-' + mode)
    const dataPath = join(logs, 'public-reader-payload.bin'), secondModule = join(logs, 'second-module')
    await writeFile(dataPath, 'real public read resource')
    await cp(new URL('../../dist/', import.meta.url), join(secondModule, 'dist'), { recursive: true })
    await writeFile(join(logs, 'package.json'), '{"type":"module"}')
    await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondModule, 'node_modules'), 'dir')
    const input = { logs, paths, dataPath, secondModule, mode }, modules: Record<string, string> = {}
    for (const name of ['core/owner', 'reconstruction/reconstruction-collector', 'reconstruction/fork-seed-source', 'core/fault-retention', 'core/target-guard', 'session-reader']) modules[name] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${name}.js`, import.meta.url))).digest('hex')
    modules['session-source-intake'] = createHash('sha256').update(await readFile(new URL('../../dist/source/session-source-intake.js', import.meta.url))).digest('hex')
    const fixtureURL = new URL('./fixtures/pin-read-handle-child.mjs', import.meta.url), execArgv = ['--expose-gc']
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, node: process.version, execPath: process.execPath, cwd: process.cwd(), execArgv, fixture: fileURLToPath(fixtureURL), modules,
      scope: 'Actual DSH/JSONL/SQLite/Owner/guard plus controlled read-owned FD/flock; not official private JSONL FD lifetime or natural OS close failure' }, null, 2))
    interface Evidence { kind: string; message?: string; diagnostic?: readonly unknown[]; [key: string]: unknown }
    const retired = Promise.withResolvers<Evidence>(), collected = Promise.withResolvers<Evidence>(), failed = Promise.withResolvers<never>()
    for (const promise of [retired.promise, collected.promise, failed.promise]) void promise.catch(() => undefined)
    const child = fork(fixtureURL, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
    const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
    const fail = (cause: unknown) => { retired.reject(cause); collected.reject(cause); failed.reject(cause) }
    let finishing = false, stdoutEOF = false, stderrEOF = false, stderr = ''
    child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
    child.stderr!.on('data', value => { stderr += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
    child.stdout!.on('end', () => { stdoutEOF = true; record('event', 'stdout-end') })
    child.stderr!.on('end', () => { stderrEOF = true; record('event', 'stderr-end') })
    child.stdout!.on('error', fail); child.stderr!.on('error', fail); child.on('error', fail)
    child.on('disconnect', () => { if (!finishing) fail(new Error('Pin child disconnected before completion')) })
    child.on('exit', (code, signal) => { record('event', { exit: code, signal }); if (!finishing) fail(new Error('Pin child exited before completion: ' + stderr)) })
    child.on('close', (code, signal) => record('event', { close: code, signal, stdoutEOF, stderrEOF, spawned: child.pid !== undefined }))
    child.on('message', (message: Evidence) => {
      record('from-child', message)
      if (message.kind === 'retired') retired.resolve(message)
      if (message.kind === 'collected') collected.resolve(message)
      if (message.kind === 'failed') fail(new Error(message.message))
    })
    const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
    const unresolved = mode.endsWith('close-error')
    const probe = async () => {
      if (unresolved) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      else { const guard = (await tryAcquireTargetGuard(paths, true))!; await guard.release() }
      const data = await open(dataPath, 'r')
      try {
        if (unresolved) await expect(tryLockExclusive(data.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) })
        else await tryLockExclusive(data.fd)
      } finally { await data.close() }
      record('probe', { guardBusy: unresolved, dataFdBusy: unresolved })
    }
    try {
      const first = await retired.promise
      const offlineSeed = mode.startsWith('seed-offline-')
      expect(first).toMatchObject({ bindingRelease: unresolved && !offlineSeed ? 'unproven' : 'released', ownerRelease: unresolved && !offlineSeed ? 'unproven' : 'released', sqlRelease: 'released',
        readCalls: 1, closeCalls: 1, dataClosed: !unresolved, originalErrors: true, sourceReadOnly: true,
        sourceFailureCount: (mode.startsWith('ssi-') || mode.startsWith('archive-')) && (mode.includes('read-error') || unresolved) ? 1 : 0 })
      if (mode === 'seed-offline-undefined-close-error') expect(first).toMatchObject({ rejectedUndefined: true, successorSdkCalls: 0 })
      await probe(); send('gc')
      expect(await collected.promise).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: first.diagnostic })
      await probe(); finishing = true; send('finish')
      expect(await Promise.race([closed, failed.promise])).toEqual({ code: 0, signal: null })
      expect(stdoutEOF && stderrEOF).toBe(true); expect(stderr).not.toMatch(/DEP0137|FileHandle.*garbage collection/)
      const guard = (await tryAcquireTargetGuard(paths, true))!; await guard.release()
      const data = await open(dataPath, 'r'); try { await tryLockExclusive(data.fd) } finally { await data.close() }
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
  })
})
