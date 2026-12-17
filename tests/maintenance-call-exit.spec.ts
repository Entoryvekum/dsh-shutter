import { fixtureDirectory } from './fixture-directory.js'
import { fork } from 'node:child_process'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { SessionPaths } from '../src/storage/core/store-types.js'

const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')
interface Settled {
  kind: 'settled'; paths: SessionPaths; mode: string; rejected: boolean
  modelIdentity: boolean; publicIdentity: boolean; laterIdentity: boolean; returnedOutcome: string | null
  closure: { release: string; errors: unknown[] }; nextRelease: string; ownerRelease: string
  facts: { end: { endKind: string; endPullObserved: number }; provider: { uncachedInput: number; cacheRead: number; cacheWrite: number; output: number }
    prefix: number; pending: { calculator: string }[] }
}

describe('actual public maintenance settlement and own resource exit', () => {
  it.each(['model-error', 'public-next-error', 'provider-commit', 'local-native', 'cancelled', 'never-ready', 'early-failed'])('joins real fault accounting or failed harness readiness through actual process exit (%s)', async mode => {
    const logs = join(fixtureDirectory, 'maintenance-call-exit-20261204')
    await mkdir(logs, { recursive: true })
    const directory = await realpath(await mkdtemp(join(logs, 'run-')))
    const child = fork(fileURLToPath(new URL('./fixtures/maintenance-call-exit-child.mjs', import.meta.url)), [mode, directory], {
      execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    const ready = Promise.withResolvers<Settled>(), exited = Promise.withResolvers<number | null>(), closed = Promise.withResolvers<number | null>()
    const messages: unknown[] = []
    let stdout = '', stderr = '', spawned = false, liveUnready = false, readinessExpired = false
    const expire = () => { readinessExpired = true; ready.reject(new Error('Maintenance child readiness deadline expired')) }
    let readiness = setTimeout(expire, 25_000)
    readiness.unref()
    void ready.promise.then(() => clearTimeout(readiness), () => clearTimeout(readiness))
    child.on('spawn', () => { spawned = true })
    child.stdout!.on('data', chunk => { stdout += String(chunk) })
    child.stderr!.on('data', chunk => { stderr += String(chunk) })
    // Failure of a waiter is not exit/EOF. These two actual event proofs never reject early.
    child.on('error', cause => { ready.reject(cause) })
    child.on('exit', code => { exited.resolve(code); ready.reject(new Error(`Maintenance child exited before source (${code}): ${stderr}`)) })
    child.on('close', code => { closed.resolve(code) })
    child.on('message', (message: Settled | { kind: 'live-unready' } | { kind: 'failed'; name: string; message: string; stack: string }) => {
      messages.push(message)
      if (message.kind === 'settled') ready.resolve(message)
      else if (message.kind === 'live-unready') {
        // A deterministic injected stall after actual child acquisition exercises the
        // SAME failing watchdog, without waiting the production-harness 25s budget.
        liveUnready = true; clearTimeout(readiness); readiness = setTimeout(expire, 50); readiness.unref()
      }
      else ready.reject(Object.assign(new Error(message.message), { name: message.name, stack: message.stack }))
    })
    void ready.promise.catch(() => {})
    let failure: { cause: unknown } | undefined
    try {
      if (mode === 'never-ready') {
        await expect(ready.promise).rejects.toThrow('readiness deadline expired')
        expect(spawned).toBe(true); expect(liveUnready).toBe(true); expect(readinessExpired).toBe(true)
        return
      }
      if (mode === 'early-failed') {
        await expect(ready.promise).rejects.toThrow('Injected acquisition failed before maintenance readiness')
        expect(spawned).toBe(true); expect(readinessExpired).toBe(false)
        return
      }
      const actual = await ready.promise
      expect(actual.paths.databasePath.startsWith(directory + sep)).toBe(true)
      expect(actual.closure.release).toBe('released')
      expect(actual.nextRelease).toBe('released'); expect(actual.ownerRelease).toBe('released')
      // A real successor in this independent parent acquires the guard BEFORE child exit.
      // Public model failure is not an unproven SDK-resource retention requirement.
      const liveSuccessor = await tryAcquireTargetGuard(actual.paths, true)
      expect(liveSuccessor).toBeDefined(); await liveSuccessor!.release()
      const hard = mode === 'provider-commit' || mode === 'local-native'
      expect(actual.rejected).toBe(hard)
      expect(actual.returnedOutcome).toBe(hard ? null : mode === 'cancelled' ? 'cancelled' : 'error')
      if (mode === 'public-next-error') expect(actual.publicIdentity).toBe(true)
      else if (mode !== 'cancelled') expect(actual.modelIdentity).toBe(true)
      if (hard) expect(actual.laterIdentity).toBe(true)
      expect(actual.facts.end).toEqual({ endKind: mode === 'cancelled' ? 'cancelled' : 'error', endPullObserved: 1 })
      expect(actual.facts.provider).toEqual({ uncachedInput: 17, cacheRead: 2, cacheWrite: 0, output: 11 })
      expect(actual.facts.prefix).toBe(1)
      expect(actual.facts.pending).toEqual(hard ? [{ calculator: 'local' }] : [])
      child.send({ kind: 'exit' }, () => {})
      expect(await exited.promise).toBe(0)
      expect(await closed.promise).toBe(0) // Child close follows its actual stdout/stderr EOF.
      const successor = await tryAcquireTargetGuard(actual.paths, true)
      if (successor === undefined) throw new Error('Stable guard disappeared at actual process exit')
      await successor.release()
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      clearTimeout(readiness)
      if (child.connected) child.send({ kind: 'exit' }, () => {})
      // Only a failed harness may need forced cleanup; never count that as natural exit.
      let forced = false
      const timeout = setTimeout(() => { forced = true; child.kill('SIGKILL') }, 10_000)
      timeout.unref()
      let exitCode: number | null | undefined, closeCode: number | null
      try {
        closeCode = await closed.promise
        if (spawned) exitCode = await exited.promise
      } finally {
        clearTimeout(timeout)
        await Promise.all([writeFile(join(directory, 'stdout.log'), stdout), writeFile(join(directory, 'stderr.log'), stderr),
          writeFile(join(directory, 'messages.json'), JSON.stringify({ node: process.version, execPath: process.execPath, messages, forced, readinessExpired, exitCode }, null, 2))])
      }
      const expected = mode === 'early-failed' ? 1 : 0, errors: unknown[] = []
      if (forced) errors.push(new Error('Maintenance child required forced failure cleanup'))
      if (spawned && exitCode !== expected) errors.push(new Error(`Maintenance child actual exit was ${exitCode}, expected ${expected}`))
      if (closeCode !== expected) errors.push(new Error(`Maintenance child actual stdio close was ${closeCode}, expected ${expected}`))
      if (errors.length !== 0) throw new AggregateError(failure === undefined ? errors : [failure.cause, ...errors], 'Maintenance harness did not close naturally', { cause: failure === undefined ? errors[0] : failure.cause })
    }
  })
})
