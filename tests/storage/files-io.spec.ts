import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import type { StorageFaultDiagnostic } from '../../src/storage/core/fault-retention.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { moveDatabaseToRecovery } = await import(new URL('../../dist/storage/core/files.js', import.meta.url).href) as typeof import('../../src/storage/core/files.js')
interface Evidence { kind: string; message?: string; events?: string[]; diagnostic?: readonly StorageFaultDiagnostic[]; [key: string]: unknown }

describe('real file IO and exact Owner close boundaries', () => {
  it.runIf(process.platform !== 'win32').each(['sync-gate', 'rename-gate', 'unlink-gate', 'unlink-before-gate', 'rename-error', 'sync-error', 'directory-error', 'unlink-error', 'unlink-directory-error', 'close-error', 'sync-and-close-error', 'observe-errors'])('%s preserves actual obligations and authoritative retry state', async mode => {
    const logs = join(fixtureDirectory, `files-io-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const paths = sessionPaths(await materializeStorageRoot(join(logs, 'target')), `files-${mode}`), guard = (await tryAcquireTargetGuard(paths, false))!
    const store = SessionStore.initialize({ guard, meterSignature: 'files-io-meter' }, { rawEvents: [], routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }] })
    await store.ready; expect(await store.close()).toEqual({ release: 'released', errors: [] })
    if (mode.startsWith('unlink')) {
      const move = moveDatabaseToRecovery({ guard, meterSignature: 'files-io-meter' })
      await move.result; expect(await move.close()).toEqual({ release: 'released', errors: [] })
      await writeFile(paths.databasePath, 'ordinary incomplete product; recovery remains authority')
    }
    await guard.release()
    const fixture = new URL('./fixtures/files-io-child.mjs', import.meta.url), preload = new URL('./fixtures/files-io-preload.mjs', import.meta.url)
    const input = { paths, logs, mode }, execArgv = ['--expose-gc', '--import', preload.href]
    const hashes: Record<string, string> = {}
    for (const name of ['core/files', 'core/owner', 'core/fault-retention', 'file-inspection', 'file-inspection-worker', 'core/file-inspection-domain']) {
      hashes[`src/${name}.ts`] = createHash('sha256').update(await readFile(new URL(`../../src/storage/${name}.ts`, import.meta.url))).digest('hex')
      hashes[`dist/${name}.js`] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${name}.js`, import.meta.url))).digest('hex')
    }
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ input, node: process.version, execPath: process.execPath, platform: process.platform, cwd: process.cwd(),
      fixture: fileURLToPath(fixture), execArgv, argv: [fileURLToPath(fixture), JSON.stringify(input)], hashes,
      injection: 'real fs Promise/FileHandle boundary rejection or post-syscall gate, no claim of an OS close syscall returning an error' }, null, 2))
    const states = new Map(['entered', 'closing', 'probe', 'retired', 'collected'].map(kind => [kind, Promise.withResolvers<Evidence>()]))
    const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>(), out = Promise.withResolvers<void>(), err = Promise.withResolvers<void>()
    for (const state of [...states.values(), exit, out, err]) void state.promise.catch(() => undefined)
    const child = fork(fixture, [JSON.stringify(input)], { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    let ended = false, stderr = ''
    const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
    child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
    child.stderr!.on('data', value => { stderr += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
    child.stdout!.on('end', () => { record('event', 'stdout-end'); out.resolve() }); child.stdout!.on('error', out.reject)
    child.stderr!.on('end', () => { record('event', 'stderr-end'); err.resolve() }); child.stderr!.on('error', err.reject)
    child.on('message', (value: Evidence) => {
      record('from-child', value)
      states.get(value.kind)?.resolve(value)
      if (value.kind === 'failed') for (const state of states.values()) state.reject(new Error(`${value.message}\n${logs}`))
    })
    child.on('error', cause => { for (const state of [...states.values(), exit, out, err]) state.reject(cause) })
    child.on('exit', (code, signal) => {
      ended = true; record('event', { exit: code, signal })
      for (const state of states.values()) state.reject(new Error(`File IO child exited ${code}/${signal}: ${stderr}\n${logs}`))
      exit.resolve({ code, signal })
    })
    const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
    const competes = async (held: boolean) => {
      if (held) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      else { const next = (await tryAcquireTargetGuard(paths, true))!; await next.release() }
      if (mode.endsWith('close-error')) {
        const main = await open(paths.databasePath, 'r')
        try {
          if (held) await expect(tryLockExclusive(main.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) })
          else await tryLockExclusive(main.fd)
        } finally { await main.close() }
      }
    }
    try {
      if (mode.endsWith('gate')) {
        expect(await states.get('entered')!.promise).toMatchObject({ callerCancelled: true })
        send('close'); expect(await states.get('closing')!.promise).toEqual({ kind: 'closing', aborted: true })
        await competes(true); send('probe')
        expect(await states.get('probe')!.promise).toMatchObject({ jobSettled: false, ownerSettled: false })
        send('release')
      }
      const retired = await states.get('retired')!.promise, unresolved = mode.endsWith('close-error')
      expect(retired).toMatchObject({ callerCancelled: true, ownerRelease: unresolved ? 'unproven' : 'released', dshDisposal: 'returned' })
      if (mode === 'sync-gate' || mode === 'unlink-before-gate') {
        expect(retired.error).toBe('Session file operation is closing')
        expect(retired.events).not.toContain(mode === 'sync-gate' ? 'rename-enter' : 'unlink-enter')
        if (mode === 'unlink-before-gate') expect(await readFile(paths.databasePath, 'utf8')).toBe('ordinary incomplete product; recovery remains authority')
      } else if (mode.endsWith('gate')) {
        expect(retired.error).toBeNull(); expect(retired.resultRole).toBe('recovery')
        expect(retired.events).toContain('directory-synced')
      } else {
        expect(retired).toMatchObject({ error: 'Injected real file operation failure', originalError: true })
        if (!unresolved) expect(retired.retryRole).toBe('recovery')
      }
      expect(retired.diagnostic?.filter(value => value.source === 'file-operation')).toHaveLength(unresolved ? 1 : 0)
      if (unresolved) expect(retired.events!.filter(value => value === 'main-close-enter')).toHaveLength(1)
      if (mode === 'sync-and-close-error') expect(JSON.stringify(retired.diagnostic)).toContain('Injected failed file cleanup')
      if (mode === 'observe-errors') {
        expect(retired.events!.filter(value => value.startsWith('lstat-failure-')).sort()).toEqual(
          Array.from({ length: 8 }, (_, index) => `lstat-failure-${index}`))
        expect(retired.operationErrors).toEqual(Array.from({ length: 7 }, (_, index) => `Independent lstat failure ${index + 1}`))
      }
      await competes(unresolved); send('gc')
      const collected = await states.get('collected')!.promise
      expect(collected).toMatchObject({ gcRounds: 8, fdStillHeld: unresolved, diagnostic: retired.diagnostic })
      await competes(unresolved); send('finish')
      const [exited] = await Promise.all([exit.promise, out.promise, err.promise])
      expect(exited).toEqual({ code: 0, signal: null }); expect(stderr).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
      await competes(false)
    } finally {
      if (!ended) child.kill('SIGKILL')
      await Promise.allSettled([exit.promise, out.promise, err.promise])
    }
  })
})
