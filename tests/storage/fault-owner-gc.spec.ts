import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import type { StorageFaultDiagnostic } from '../../src/storage/core/fault-retention.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import { createFoundationFixture } from './fixture.js'

interface Snapshot {
  kind: string; message?: string; diagnostic?: readonly StorageFaultDiagnostic[]
  ownerRelease?: string; dshDisposal?: string; sqlRelease?: string
  originalRejection?: boolean; ownerMissing?: boolean; hostDisposed?: boolean
  dshCloseCalls?: number; dshNativeCloseCompleted?: boolean
  nativeCompleted?: number; workerExited?: number; nativeCloseCalls?: number
  gcRounds?: number; secondHostEmpty?: boolean
  bindingResult?: { release: string; errors: readonly unknown[] }
}

/** Raw evidence is scoped to this test file; only successful IPC phases prove the resource/exit ordering. */
describe('real Owner fault retention across GC, modules and host roots', () => {
  it.each(['native-close', 'dsh-close', 'drain-reject', 'released-diagnostic'] as const)('%s retains only the unresolved responsibility until natural process exit', async scenario => {
    const logs = join(fixtureDirectory, `fault-owner-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const paths = sessionPaths(await materializeStorageRoot(join(logs, 'sql')), `fault-${scenario}`)
    createFoundationFixture(paths)
    const secondRoot = join(logs, 'second-module'), secondModule = join(secondRoot, 'dist/storage')
    await cp(new URL('../../dist/', import.meta.url), join(secondRoot, 'dist'), { recursive: true })
    // Explicitly share this host's SDK graph while loading a complete second plugin build.
    await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondRoot, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(logs, 'package.json'), '{"type":"module"}')
    const input = { paths, scenario, logs, secondModule }
    await writeFile(join(logs, 'input.json'), JSON.stringify(input, null, 2))
    const modules: Record<string, string> = {}
    for (const name of ['core/owner.js', 'core/fault-retention.js', 'session-store.js', 'worker.js', 'core/schema.js']) {
      modules[name] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${name}`, import.meta.url))).digest('hex')
    }
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ node: process.version, platform: process.platform, modules }, null, 2))
    const retired = Promise.withResolvers<Snapshot>(), collected = Promise.withResolvers<Snapshot>(), exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>()
    const stdoutEnded = Promise.withResolvers<void>(), stderrEnded = Promise.withResolvers<void>()
    void retired.promise.catch(() => undefined); void collected.promise.catch(() => undefined); void exited.promise.catch(() => undefined)
    void stdoutEnded.promise.catch(() => undefined); void stderrEnded.promise.catch(() => undefined)
    const execArgv = ['--expose-gc', ...(scenario === 'native-close'
      ? ['--import', new URL('./fixtures/close-boundary-preload.mjs', import.meta.url).href] : [])]
    const child = fork(fileURLToPath(new URL('./fixtures/fault-owner-child.mjs', import.meta.url)), [JSON.stringify(input)], {
      execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let stderr = '', ended = false
    const record = (direction: string, message: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, message }) + '\n')
    child.stdout!.on('data', chunk => { appendFileSync(join(logs, 'stdout.log'), chunk) })
    child.stdout!.on('end', () => { record('event', { kind: 'stdout-end' }); stdoutEnded.resolve() })
    child.stderr!.on('end', () => { record('event', { kind: 'stderr-end' }); stderrEnded.resolve() })
    child.stderr!.on('data', chunk => { stderr += String(chunk); appendFileSync(join(logs, 'stderr.log'), chunk) })
    child.on('message', (snapshot: Snapshot) => {
      record('from-child', snapshot)
      if (snapshot.kind === 'retired') retired.resolve(snapshot)
      if (snapshot.kind === 'collected') collected.resolve(snapshot)
      if (snapshot.kind === 'failed') { const cause = new Error(`${snapshot.message}\nEvidence: ${logs}`); retired.reject(cause); collected.reject(cause) }
    })
    child.on('error', cause => { retired.reject(cause); collected.reject(cause); exited.reject(cause); stdoutEnded.reject(cause); stderrEnded.reject(cause) })
    child.on('exit', (code, signal) => {
      record('event', { kind: 'exit', code, signal })
      ended = true
      const cause = new Error(`Fault Owner child closed (${code}/${signal}): ${stderr}\nEvidence: ${logs}`)
      retired.reject(cause); collected.reject(cause); exited.resolve({ code, signal })
    })
    function send(kind: string) { record('to-child', { kind }); child.send({ kind }) }
    async function competes(unresolved: boolean): Promise<void> {
      if (unresolved) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      else {
        const acquired = await tryAcquireTargetGuard(paths, true)
        expect(acquired).toBeDefined()
        await acquired!.release()
      }
    }
    try {
      const initial = await retired.promise, unresolved = scenario === 'native-close' || scenario === 'drain-reject'
      expect(initial.ownerMissing).toBe(true)
      expect(initial.hostDisposed).toBe(true)
      expect(initial.ownerRelease).toBe(scenario === 'drain-reject' ? 'rejected' : unresolved ? 'unproven' : 'released')
      expect(initial.sqlRelease).toBe(scenario === 'native-close' ? 'unproven' : 'released')
      expect(initial.dshDisposal).toBe(scenario === 'dsh-close' ? 'rejected' : 'returned')
      if (scenario === 'native-close') {
        expect(initial).toMatchObject({ nativeCompleted: -1, workerExited: 1, nativeCloseCalls: 1 })
        expect(JSON.stringify(initial.diagnostic)).toContain('Injected native DatabaseSync.close failure')
      }
      if (scenario === 'dsh-close') {
        expect(initial).toMatchObject({ dshCloseCalls: 1, dshNativeCloseCompleted: true, originalRejection: true })
        expect(initial.diagnostic).toEqual([]) // SDK-owned writer failure cannot retain Shutter's healthy SQL/guard.
      }
      if (scenario === 'drain-reject') expect(initial.originalRejection).toBe(true)
      if (scenario === 'released-diagnostic') {
        expect(initial.bindingResult?.release).toBe('released')
        expect(initial.bindingResult?.errors).toHaveLength(1)
        expect(initial.diagnostic).toEqual([])
      }
      await competes(unresolved)
      send('gc')
      const afterGc = await collected.promise
      expect(afterGc).toMatchObject({ gcRounds: 8, secondHostEmpty: true })
      expect(afterGc.diagnostic).toEqual(initial.diagnostic)
      if (unresolved) expect(afterGc.diagnostic!.length).toBeGreaterThan(0)
      await competes(unresolved)
      send('finish')
      const [exit] = await Promise.all([exited.promise, stdoutEnded.promise, stderrEnded.promise])
      expect(exit).toEqual({ code: 0, signal: null })
      expect(stderr).not.toMatch(/FileHandle.*garbage collection|DEP0137|ERR_INVALID_STATE/)
      // Real process exit, not a forgotten timer/lease/cleanup marker, permits the next kernel owner.
      await competes(false)
    } finally {
      // Only a failed test uses kill for cleanup. Success above requires natural exit with a zero status.
      if (!ended) child.kill('SIGKILL')
      await Promise.all([exited.promise, stdoutEnded.promise, stderrEnded.promise])
    }
  })
})
