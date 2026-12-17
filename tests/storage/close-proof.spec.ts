import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { createFoundationFixture } from './fixture.js'

interface Snapshot {
  readonly kind: string; readonly settled?: boolean; readonly cancelled?: boolean
  readonly nativeCompleted?: number; readonly workerExited?: number; readonly closeCalls?: number
  readonly release?: string; readonly errors?: readonly string[]; readonly message?: string
}

describe('actual native close acknowledgement and worker exit', () => {
  it.each(['success', 'throw'] as const)('retains actual closure ownership while native close is paused (%s)', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-close-proof-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), 'owner')
    createFoundationFixture(paths)
    const entered = Promise.withResolvers<Snapshot>(), closed = Promise.withResolvers<Snapshot>(), exit = Promise.withResolvers<number | null>()
    // Both latches have observers even if the child fails before its first snapshot.
    void entered.promise.catch(() => undefined); void closed.promise.catch(() => undefined); void exit.promise.catch(() => undefined)
    const child = fork(fileURLToPath(new URL('./fixtures/close-proof-child.mjs', import.meta.url)), [JSON.stringify(paths), mode], {
      execPath: process.execPath,
      execArgv: ['--import', new URL('./fixtures/close-boundary-preload.mjs', import.meta.url).href],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let stderr = ''
    let released = false
    child.stderr!.on('data', chunk => { stderr += String(chunk) })
    child.on('error', cause => { entered.reject(cause); closed.reject(cause); exit.reject(cause) })
    child.on('message', (snapshot: Snapshot) => {
      if (snapshot.kind === 'entered') entered.resolve(snapshot)
      if (snapshot.kind === 'closed') closed.resolve(snapshot)
      if (snapshot.kind === 'failed') { const failure = new Error(snapshot.message); entered.reject(failure); closed.reject(failure) }
    })
    child.on('exit', code => {
      const failure = new Error(`Native-close fixture exited before its snapshot (${code}): ${stderr}`)
      entered.reject(failure); closed.reject(failure); exit.resolve(code)
    })
    try {
      expect(await entered.promise).toEqual({ kind: 'entered', settled: false, cancelled: true, nativeCompleted: 0, workerExited: 0, closeCalls: 1 })
      child.send({ kind: 'release' })
      released = true
      expect(await closed.promise).toEqual(mode === 'success'
        ? { kind: 'closed', release: 'released', errors: [], nativeCompleted: 2, workerExited: 1, closeCalls: 1 }
        : { kind: 'closed', release: 'unproven', errors: ['Injected native DatabaseSync.close failure'], nativeCompleted: -1, workerExited: 1, closeCalls: 1 })
      expect(await exit.promise).toBe(0)
    } finally {
      if (child.connected && !released) child.send({ kind: 'release' })
      await exit.promise
      await rm(directory, { recursive: true, force: true })
    }
  })
})
