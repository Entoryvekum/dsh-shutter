import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import type { StorageFaultDiagnostic } from '../../src/storage/core/fault-retention.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
interface Evidence { kind: string; message?: string; diagnostic?: readonly StorageFaultDiagnostic[]; [key: string]: unknown }

describe('real inspection unproven closure remains owned after host/module exit and GC', () => {
  it.runIf(process.platform !== 'win32').each(['throw-native', 'exit'])('retains the actual Owner/Guard after %s until natural process exit', async mode => {
    const logs = join(fixtureDirectory, `inspection-owner-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const paths = sessionPaths(await materializeStorageRoot(join(logs, 'guard')), `inspection-${mode}`)
    const guard = (await tryAcquireTargetGuard(paths, false))!
    const store = SessionStore.initialize({ guard, meterSignature: 'inspection-owner-meter' }, { rawEvents: [], routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }] })
    await store.ready; expect(await store.close()).toEqual({ release: 'released', errors: [] }); await guard.release()
    const secondRoot = join(logs, 'second-module'), secondModule = join(secondRoot, 'dist/storage')
    await cp(new URL('../../dist/', import.meta.url), join(secondRoot, 'dist'), { recursive: true })
    await writeFile(join(logs, 'package.json'), '{"type":"module"}')
    // These two real module instances intentionally share the same host SDK. The separate
    // pack/install probe, not this HMR fixture, proves production dependency installation.
    await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondRoot, 'node_modules'), 'dir')
    const input = { paths, logs, mode, secondModule }, sources: Record<string, string> = {}, modules: Record<string, string> = {}
    for (const file of ['core/owner', 'core/fault-retention', 'file-inspection', 'file-inspection-worker', 'core/file-inspection-domain', 'core/wire-errors', 'core/target-guard']) {
      sources[file] = createHash('sha256').update(await readFile(new URL(`../../src/storage/${file}.ts`, import.meta.url))).digest('hex')
      modules[file] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${file}.js`, import.meta.url))).digest('hex')
    }
    const fixture = new URL('./fixtures/inspection-owner-fault-child.mjs', import.meta.url)
    const execArgv = ['--expose-gc', '--import', new URL('./fixtures/inspection-close-preload.mjs', import.meta.url).href]
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, cwd: process.cwd(), node: process.version, execPath: process.execPath,
      platform: process.platform, fixture: fileURLToPath(fixture), execArgv, argv: [fileURLToPath(fixture), JSON.stringify(input)], sources, modules,
      scope: 'real DSH/Guard/SQLite inspection worker; preload rejects native close or omits acknowledgement via worker exit, not an OS syscall close error' }, null, 2))
    const entered = Promise.withResolvers<Evidence>(), retired = Promise.withResolvers<Evidence>(), collected = Promise.withResolvers<Evidence>()
    const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>(), outEnd = Promise.withResolvers<void>(), errEnd = Promise.withResolvers<void>()
    for (const state of [entered, retired, collected, exited, outEnd, errEnd]) void state.promise.catch(() => undefined)
    const child = fork(fixture, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
    let ended = false, stderr = ''
    child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
    child.stderr!.on('data', value => { stderr += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
    child.stdout!.on('end', () => { record('event', 'stdout-end'); outEnd.resolve() }); child.stdout!.on('error', outEnd.reject)
    child.stderr!.on('end', () => { record('event', 'stderr-end'); errEnd.resolve() }); child.stderr!.on('error', errEnd.reject)
    child.on('message', (value: Evidence) => {
      record('from-child', value)
      if (value.kind === 'entered') entered.resolve(value)
      if (value.kind === 'retired') retired.resolve(value)
      if (value.kind === 'collected') collected.resolve(value)
      if (value.kind === 'failed') { const cause = new Error(`${value.message}\n${logs}`); entered.reject(cause); retired.reject(cause); collected.reject(cause) }
    })
    child.on('error', cause => { for (const state of [entered, retired, collected, exited, outEnd, errEnd]) state.reject(cause) })
    child.on('exit', (code, signal) => {
      ended = true; record('event', { exit: code, signal })
      const cause = new Error(`Inspection Owner child exited ${code}/${signal}: ${stderr}\n${logs}`)
      entered.reject(cause); retired.reject(cause); collected.reject(cause); exited.resolve({ code, signal })
    })
    const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
    const busy = async () => expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    try {
      expect(await entered.promise).toEqual({ kind: 'entered', workerExited: 0, nativeCalls: 1 })
      await busy(); send('release')
      const first = await retired.promise
      expect(first).toMatchObject({ ownerRelease: 'unproven', dshDisposal: 'returned', ownerMissing: true, hostDisposed: true,
        workerExited: 1, nativeClosed: mode === 'throw-native' ? -1 : 0, fdClosed: mode === 'throw-native' ? 1 : 0 })
      expect(first.diagnostic?.filter(value => value.source === 'file-operation')).toHaveLength(1)
      expect(first.error).toBe(mode === 'throw-native' ? 'Injected actual inspection DatabaseSync.close failure' : 'File inspection release was not proven')
      await busy(); send('gc')
      const after = await collected.promise
      expect(after).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: first.diagnostic })
      await busy(); send('finish')
      const [exit] = await Promise.all([exited.promise, outEnd.promise, errEnd.promise])
      expect(exit).toEqual({ code: 0, signal: null }); expect(stderr).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
      const successor = await tryAcquireTargetGuard(paths, true); expect(successor).toBeDefined(); await successor!.release()
    } finally {
      if (!ended) child.kill('SIGKILL')
      await Promise.allSettled([exited.promise, outEnd.promise, errEnd.promise])
    }
  })
})
