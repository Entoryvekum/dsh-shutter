import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, open, readFile, symlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import type { StorageFaultDiagnostic } from '../../src/storage/core/fault-retention.js'

interface Evidence {
  kind: string; message?: string; closeCalls?: number; nativeClosed?: boolean; originalRejection?: boolean
  ownerRelease?: string; dshDisposal?: string; ownerMissing?: boolean; hostDisposed?: boolean
  gcRounds?: number; secondHostEmpty?: boolean; diagnostic?: readonly StorageFaultDiagnostic[]
}

describe('exclusive file fault responsibility after actual host exit and GC', () => {
  // This extra data-fd flock independently proves that GC did not close the failed actual resource.
  // It is POSIX evidence; real Windows resource/directory durability remains separately unverified.
  it.runIf(process.platform !== 'win32').each(['close-fault', 'released-diagnostic'])('%s keeps exactly the unresolved native file responsibility', async mode => {
    const logs = join(fixtureDirectory, `file-owner-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
    await mkdir(logs, { recursive: true })
    const paths = sessionPaths(await materializeStorageRoot(join(logs, 'guard')), `file-${mode}`)
    const secondRoot = join(logs, 'second-module'), secondModule = join(secondRoot, 'dist/storage')
    await cp(new URL('../../dist/', import.meta.url), join(secondRoot, 'dist'), { recursive: true })
    await writeFile(join(logs, 'package.json'), '{"type":"module"}')
    await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(secondRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const input = { logs, paths, mode, secondModule }, modules: Record<string, string> = {}, sources: Record<string, string> = {}
    for (const name of ['core/owner.js', 'core/file-resource.js', 'core/fault-retention.js', 'core/target-guard.js']) {
      modules[name] = createHash('sha256').update(await readFile(new URL(`../../dist/storage/${name}`, import.meta.url))).digest('hex')
      sources[name.replace('.js', '.ts')] = createHash('sha256').update(await readFile(new URL(`../../src/storage/${name.replace('.js', '.ts')}`, import.meta.url))).digest('hex')
    }
    const fixture = new URL('./fixtures/file-owner-fault-child.mjs', import.meta.url)
    await writeFile(join(logs, 'input.json'), JSON.stringify(input, null, 2))
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ cwd: process.cwd(), node: process.version, execPath: process.execPath,
      platform: process.platform, fixture: fileURLToPath(fixture), execArgv: ['--expose-gc'], argv: [fileURLToPath(fixture), JSON.stringify(input)], modules, sources,
      scope: 'real DSH/Guard/FileHandle; resource-boundary close fault, no recovery writer or SQLite inspection' }, null, 2))
    const retired = Promise.withResolvers<Evidence>(), collected = Promise.withResolvers<Evidence>()
    const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>()
    const outEnd = Promise.withResolvers<void>(), errEnd = Promise.withResolvers<void>()
    for (const item of [retired, collected, exited, outEnd, errEnd]) void item.promise.catch(() => undefined)
    const child = fork(fixture, [JSON.stringify(input)], { execPath: process.execPath, execArgv: ['--expose-gc'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    let ended = false, stderr = ''
    const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
    child.stdout!.on('data', chunk => appendFileSync(join(logs, 'stdout.log'), chunk))
    child.stderr!.on('data', chunk => { stderr += String(chunk); appendFileSync(join(logs, 'stderr.log'), chunk) })
    child.stdout!.on('end', () => { record('event', 'stdout-end'); outEnd.resolve() })
    child.stderr!.on('end', () => { record('event', 'stderr-end'); errEnd.resolve() })
    child.stdout!.on('error', outEnd.reject); child.stderr!.on('error', errEnd.reject)
    child.on('message', (value: Evidence) => {
      record('from-child', value)
      if (value.kind === 'retired') retired.resolve(value)
      if (value.kind === 'collected') collected.resolve(value)
      if (value.kind === 'failed') { const cause = new Error(`${value.message}\nEvidence: ${logs}`); retired.reject(cause); collected.reject(cause) }
    })
    child.on('error', cause => { retired.reject(cause); collected.reject(cause); exited.reject(cause); outEnd.reject(cause); errEnd.reject(cause) })
    child.on('exit', (code, signal) => {
      ended = true; record('event', { exit: code, signal })
      const cause = new Error(`File owner child exited ${code}/${signal}: ${stderr}\nEvidence: ${logs}`)
      retired.reject(cause); collected.reject(cause); exited.resolve({ code, signal })
    })
    async function competes(unresolved: boolean) {
      if (unresolved) await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      else { const next = await tryAcquireTargetGuard(paths, true); expect(next).toBeDefined(); await next!.release() }
      const data = await open(join(logs, 'actual-owned-file'), 'r')
      try {
        if (unresolved) await expect(tryLockExclusive(data.fd)).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/) })
        else await tryLockExclusive(data.fd)
      } finally { await data.close() }
    }
    const send = (kind: string) => { record('to-child', { kind }); child.send({ kind }) }
    try {
      const first = await retired.promise, unresolved = mode === 'close-fault'
      expect(first).toMatchObject({ closeCalls: 1, nativeClosed: !unresolved, originalRejection: true,
        ownerRelease: unresolved ? 'unproven' : 'released', dshDisposal: 'returned', ownerMissing: true, hostDisposed: true })
      expect(first.diagnostic?.filter(item => item.source === 'file-operation')).toHaveLength(unresolved ? 1 : 0)
      if (!unresolved) expect(first.diagnostic).toEqual([])
      await competes(unresolved)
      send('gc'); const after = await collected.promise
      expect(after).toMatchObject({ gcRounds: 8, secondHostEmpty: true, diagnostic: first.diagnostic })
      expect(JSON.stringify(after.diagnostic)).not.toContain('Caller edited')
      await competes(unresolved)
      send('finish')
      const [exit] = await Promise.all([exited.promise, outEnd.promise, errEnd.promise])
      expect(exit).toEqual({ code: 0, signal: null })
      expect(stderr).not.toMatch(/FileHandle.*garbage collection|DEP0137/)
      await competes(false)
    } finally {
      if (!ended) child.kill('SIGKILL')
      // Every failure path also joins actual child exit and both independently observed stream EOFs.
      await Promise.allSettled([exited.promise, outEnd.promise, errEnd.promise])
    }
  })
})
