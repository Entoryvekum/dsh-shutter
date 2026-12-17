import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import type { StorageFaultDiagnostic } from '../../src/storage/core/fault-retention.js'
import type { SessionPaths } from '../../src/storage/core/store-types.js'

interface Snapshot {
  kind: string
  failure: null | { message: string; errors?: readonly unknown[] }
  sameRelease: boolean
  busy: boolean
  metrics: { opens: number; closeCalls: number; statCalls: number; gcCalls: number }
  resourceAlive: boolean
  sameAnchor: boolean | null
  diagnostics: readonly StorageFaultDiagnostic[] | null
  files: readonly string[]
}
interface Reply { id?: number; status: string; code?: string }
interface LoggedChild {
  child: ChildProcess
  closed: Promise<number | null>
  readonly stderr: string
  trace: unknown[]
  send(message: object): void
  save(): Promise<void>
}

// Deliberately local to these real guard-GC cases: raw artifacts belong to the test file, whereas
// formal fixtures live in tests. No lifecycle owner, production test switch, or general runner is added.
function loggedChild(directory: string, label: string, fixture: URL, args: string[], execArgv: string[]): LoggedChild {
  const child = fork(fixture, args, { execPath: process.execPath, execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let stdout = '', stderr = ''
  const trace: unknown[] = []
  const record = (event: object): void => {
    const entry = { monotonicNanoseconds: process.hrtime.bigint().toString(), ...event }
    trace.push(entry); appendFileSync(join(directory, label + '.events.jsonl'), JSON.stringify(entry) + '\n')
  }
  record({ event: 'configuration', label, fixture: fileURLToPath(fixture), args, execPath: process.execPath,
    execArgv, node: process.versions.node, uv: process.versions.uv, cwd: process.cwd() })
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]] as const) {
    stream!.on('end', () => record({ event: name + '-end' }))
    stream!.on('close', () => record({ event: name + '-close' }))
  }
  child.stdout!.on('data', chunk => { stdout += String(chunk) })
  child.stderr!.on('data', chunk => { stderr += String(chunk) })
  child.on('message', message => { record({ event: 'message', message }) })
  child.on('exit', (code, signal) => { record({ event: 'exit', code, signal }) })
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject); child.once('exit', code => resolve(code))
  })
  const drained = [child.stdout!, child.stderr!].map(stream => new Promise<void>((resolve, reject) => {
    stream.once('end', resolve); stream.once('error', reject)
  }))
  // Prove actual process exit and independently drain both raw streams. An IPC disconnect or a
  // missing aggregate ChildProcess.close notification is neither substituted for that proof.
  const closed = Promise.all([exited, ...drained]).then(([code]) => code as number | null)
  void closed.catch(() => undefined)
  return { child, closed, trace, get stderr() { return stderr }, send(message: object): void {
    record({ event: 'send', message }); child.send(message)
  }, async save() {
    await Promise.all([
      writeFile(join(directory, label + '.stdout.log'), stdout), writeFile(join(directory, label + '.stderr.log'), stderr),
      writeFile(join(directory, label + '.ipc.json'), JSON.stringify(trace, null, 2)),
    ])
  } }
}

async function probe(paths: SessionPaths, directory: string, label: string): Promise<Reply> {
  const run = loggedChild(directory, label, new URL('../fixtures/storage-target-guard-child.mjs', import.meta.url),
    [paths.canonicalRoot, paths.sessionId], [])
  return probeReply(run)
}

async function probeReply(run: LoggedChild): Promise<Reply> {
  const outcome = Promise.withResolvers<Reply>()
  void outcome.promise.catch(() => undefined)
  let result: Reply | undefined
  run.child.on('error', outcome.reject)
  run.child.on('message', (reply: Reply) => {
    if (reply.status === 'ready') run.send({ id: 1, op: 'acquire', existingOnly: false })
    else if (reply.id === 1) {
      result = reply
      if (reply.status === 'held') run.send({ id: 2, op: 'release' })
      else { outcome.resolve(reply); run.child.disconnect() }
    } else if (reply.id === 2) {
      if (reply.status !== 'released' || result === undefined) outcome.reject(new Error('Probe failed to release its own guard'))
      else outcome.resolve(result)
      run.child.disconnect()
    }
  })
  void run.closed.then(code => { outcome.reject(new Error(`Guard probe exited early (${code}): ${run.stderr}`)) }, outcome.reject)
  try {
    const reply = await outcome.promise
    expect(await run.closed).toBe(0)
    return reply
  } finally {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
    await run.closed
    await run.save()
  }
}

function holderSnapshot(run: LoggedChild): Promise<Snapshot> {
  const snapshot = Promise.withResolvers<Snapshot>()
  void snapshot.promise.catch(() => undefined)
  run.child.on('error', snapshot.reject)
  run.child.on('message', (message: Snapshot) => {
    if (message.kind === 'after-gc') snapshot.resolve(message)
    else if (message.kind === 'failed') snapshot.reject(new Error(JSON.stringify(message.failure)))
  })
  void run.closed.then(code => {
    snapshot.reject(new Error(`Guard fixture exited before GC snapshot (${code}): ${run.stderr}`))
  }, snapshot.reject)
  return snapshot.promise
}

// These failures leave the actual POSIX flock held by a native FileHandle. A Windows mutex may
// already have released before file-close fails, so that distinct platform contract is not faked here.
describe.skipIf(process.platform === 'win32')('actual POSIX guard fault retention across GC and natural process exit', () => {
  it.each(['guard-acquisition', 'guard-release', 'normal', 'contract-mismatch'])('%s keeps only its real resource responsibility', async mode => {
    const log = await mkdtemp(join(fixtureDirectory, 'storage-guard-fault-'))
    const directory = await mkdtemp(join(tmpdir(), 'shutter-guard-fault-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), mode)
    const run = loggedChild(log, 'holder', new URL('./fixtures/guard-fault-child.mjs', import.meta.url), [JSON.stringify(paths), mode], ['--expose-gc'])
    const snapshot = holderSnapshot(run)
    try {
      const observed = await snapshot
      expect(observed.metrics.gcCalls).toBe(8)
      if (mode === 'contract-mismatch') {
        expect(observed.failure).toMatchObject({ message: 'Storage fault retention contract mismatch' })
        expect(observed.metrics.opens).toBe(0)
        expect(observed.files).toEqual([])
        expect(observed.diagnostics).toBeNull()
      } else {
        expect(observed.sameAnchor).toBe(true)
        if (mode === 'normal') {
          expect(observed.failure).toBeNull(); expect(observed.busy).toBe(true); expect(observed.sameRelease).toBe(true)
          expect(observed.diagnostics).toEqual([])
          expect(observed.metrics.closeCalls).toBe(2)
        } else {
          expect(observed.resourceAlive).toBe(true)
          expect(observed.metrics.closeCalls).toBe(1)
          expect(observed.diagnostics).toHaveLength(1)
          expect(observed.diagnostics![0]).toMatchObject({ source: mode, outcome: 'unproven' })
          const diagnostic = JSON.stringify(observed.diagnostics)
          expect(diagnostic).toContain('Injected actual guard FileHandle.close failure')
          expect(diagnostic).not.toContain('resources')
          if (mode === 'guard-acquisition') {
            expect(observed.failure).toMatchObject({ message: 'Target guard acquisition and cleanup failed' })
            expect(diagnostic).toContain('Injected post-flock guard verification failure')
          } else {
            expect(observed.sameRelease).toBe(true)
            expect(observed.failure).toMatchObject({ message: 'Target guard release is unproven' })
          }
        }
      }
      expect(await probe(paths, log, 'competitor-after-gc')).toMatchObject(mode.startsWith('guard-')
        ? { status: 'error', code: 'ERR_SHUTTER_TARGET_BUSY' } : { status: 'held' })
      // The successful path only releases the fixture's IPC wait. No forced exit, cleanup retry or
      // registry mutation is sent; wait for a real natural process exit before testing OS takeover.
      run.send({ kind: 'finish' })
      expect(await run.closed).toBe(0)
      expect(run.stderr).not.toMatch(/Closing file descriptor .*garbage collection/)
      expect(await probe(paths, log, 'successor-after-natural-exit')).toMatchObject({ status: 'held' })
    } finally {
      // Test-failure cleanup may terminate the isolated fixture; it is never the passing exit proof.
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
      await run.closed
      await run.save()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each(['exit-before-probe-reply', 'exit-before-snapshot'])('settles %s from actual exit and both stream EOFs', async mode => {
    const log = await mkdtemp(join(fixtureDirectory, 'storage-guard-early-exit-'))
    const directory = await mkdtemp(join(tmpdir(), 'shutter-guard-early-exit-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), mode)
    const run = loggedChild(log, mode, new URL('./fixtures/guard-fault-child.mjs', import.meta.url), [JSON.stringify(paths), mode], [])
    // Reproduce the observed missing aggregate notification deterministically. Only that redundant
    // EventEmitter notification is omitted; the child really exits and both OS pipes reach EOF.
    run.child.once('exit', () => { run.child.removeAllListeners('close') })
    try {
      // The probe child acknowledges readiness and receives an actual acquire request, then exits
      // without replying; the holder child exits before any snapshot. Neither waits for a timer.
      await expect(mode === 'exit-before-probe-reply' ? probeReply(run) : holderSnapshot(run)).rejects.toThrow(
        mode === 'exit-before-probe-reply' ? 'Guard probe exited early (0)' : 'Guard fixture exited before GC snapshot (0)')
      expect(await run.closed).toBe(0)
      const events = run.trace as readonly { event: string; code?: number }[]
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'exit', code: 0 }), expect.objectContaining({ event: 'stdout-end' }),
        expect.objectContaining({ event: 'stderr-end' }),
      ]))
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
      await run.closed
      await run.save()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
