import { fixtureDirectory } from './fixture-directory.js'
import { writeMeterScript } from './fixtures/node-script-executables.js'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterContext, MeterOperation } from '../src/measurement/types.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { createFoundationFixture } from './storage/fixture.js'
import { createStartupTestContext } from './startup-context.js'

// Real built SQL worker and lifecycle owner; the meter operation itself comes from current source.
const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')

const context: MeterContext = { messages: [{ role: 'user', content: [{ type: 'text', text: '11' }] }], tools: [] }
const inspect = { inputs: [{ id: 'I', context, blocks: [] }], comparisons: [] }
const calls: readonly [string, (meter: ContextMeter, signal?: AbortSignal) => MeterOperation<unknown>][] = [
  ['count', (meter, signal) => meter.countRequest(context, signal)],
  ['range', (meter, signal) => meter.countRange(context.messages, signal)],
  ['prefix', (meter, signal) => meter.countPrefix({ messages: [], tools: [] }, signal)],
  ['hash', (meter, signal) => meter.hash(['hash'], signal)],
  ['inspect', (meter, signal) => meter.inspect(inspect, signal)],
]
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
const outcome = (promise: Promise<unknown>) => promise.then(value => value, cause => cause as unknown)
function exists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw cause
  }
}

/** Real Node child/pipe boundaries. POSIX holds termination itself; Windows kills the real
 * child and gates delivery of its close proof. Neither platform equates kill with actual.
 * Functional native encoding is covered separately with the actual platform binary. */
async function controlled(mode = 'controlled', reply?: string) {
  const directory = await mkdtemp(join(fixtureDirectory, 'meter-operation-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pidPath = join(directory, 'pid')
  const terminationPermit = join(directory, 'exit-permit'), terminationObserved = join(directory, 'termination')
  await writeMeterScript(executablePath, {
    permitPath: terminationPermit, permitValue: 'exit',
    noticePath: terminationObserved, noticeText: 'received',
  })
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pidPath, '0'),
    writeFile(terminationPermit, ''), writeFile(terminationObserved, '')])
  await writeFile(tokenizerPath, JSON.stringify({ mode, reply, log, permit, pid: pidPath, terminationPermit, terminationObserved }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return {
    meter,
    async inputs(): Promise<unknown[]> {
      const text = (await readFile(log, 'utf8')).trim()
      return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as unknown)
    },
    allow: (n: number) => writeFile(permit, String(n)),
    exit: () => writeFile(terminationPermit, 'exit'),
    stopping: () => readFile(terminationObserved, 'utf8'),
    pid: async () => Number(await readFile(pidPath, 'utf8')),
    async dispose() { await writeFile(terminationPermit, 'exit'); await meter.dispose() },
  }
}

/** A resource-only A target fixture: no enrollment, business measurements or fake production rows. */
async function ownedTarget(f: Awaited<ReturnType<typeof createStartupTestContext>>, id: string) {
  const handle = await f.ctx.agents.create({ sessionId: SessionId(id) })
  const root = await materializeStorageRoot(join(f.storageRoot, 'meter-actual'))
  const paths = sessionPaths(root, id), guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit guard disappeared')
  createFoundationFixture(paths)
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root,
    persistenceIdentity: f.ctx.sessionPersistence.identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
  await binding.prepareResources()
  return { handle, owner, binding, paths }
}

describe('per-operation native IO responsibility', () => {
  it.each(calls)('keeps sent %s actual responsibility after cancelling its result', async (_name, call) => {
    const f = await controlled(), abort = new AbortController(), cause = new Error('caller left')
    try {
      const operation = call(f.meter, abort.signal), result = outcome(operation), actual = pending(operation.actual)
      const descriptor = Object.getOwnPropertyDescriptor(operation, 'actual')!
      expect(descriptor).toMatchObject({ writable: false, configurable: false, value: operation.actual })
      expect(() => Object.defineProperty(operation, 'actual', { value: Promise.resolve() })).toThrow()
      await expect.poll(f.inputs).toHaveLength(1)
      abort.abort(cause)
      expect(await result).toBe(cause)
      expect(actual.settled).toBe(false)
      const next = f.meter.hash(['another session'])
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1)
      await operation.actual
      await expect.poll(f.inputs).toHaveLength(2)
      await f.allow(2)
      expect(await next).toMatch(/^[A-Za-z0-9_-]{43}$/)
      await next.actual
    } finally { await f.dispose() }
  })

  it('finishes all queued cancellations without sending them or waiting for another session', async () => {
    const f = await controlled()
    try {
      const first = f.meter.countRequest(context)
      await expect.poll(f.inputs).toHaveLength(1)
      const abort = new AbortController(), operations = calls.map(([, call]) => call(f.meter, abort.signal))
      const results = operations.map(outcome)
      abort.abort('never sent')
      expect(await Promise.all(results)).toEqual(calls.map(() => 'never sent'))
      await Promise.all(operations.map(operation => operation.actual))
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1)
      expect(await first).toBe(11)
      await first.actual
    } finally { await f.dispose() }
  })

  it('proves non-issuance for conversion failures and pre-aborted operations while preserving their result errors', async () => {
    const f = await controlled(), abort = new AbortController()
    try {
      abort.abort('already cancelled')
      const cancelled = calls.map(([, call]) => call(f.meter, abort.signal))
      const invalid = [f.meter.countRequest({ messages: [], tools: [] }), f.meter.inspect({ inputs: [], comparisons: [] }),
        f.meter.hash(['\ud800'])]
      const results = [...cancelled, ...invalid].map(outcome)
      await Promise.all([...cancelled, ...invalid].map(operation => operation.actual))
      expect((await Promise.all(results)).slice(0, calls.length)).toEqual(calls.map(() => 'already cancelled'))
      for (const result of (await Promise.all(results)).slice(calls.length)) expect(result).toBeInstanceOf(TypeError)
      expect(await f.inputs()).toHaveLength(0)
    } finally { await f.dispose() }
  })

  it('retains a late malformed inspection failure until real close, even after the waiter has cancelled', async () => {
    const f = await controlled('controlled', '{"inputs":[],"comparisons":[]}\n'), abort = new AbortController()
    try {
      const active = f.meter.inspect(inspect, abort.signal), result = outcome(active), actual = outcome(active.actual)
      const ended = pending(active.actual)
      await expect.poll(f.inputs).toHaveLength(1)
      const queued = f.meter.countPrefix({ messages: [], tools: [] }), queuedResult = outcome(queued)
      abort.abort('stop waiting')
      expect(await result).toBe('stop waiting')
      await f.allow(1)
      await expect.poll(f.stopping).toBe('received') // The real kill request is not a delivered close proof.
      const failure = await queuedResult
      expect(failure).toMatchObject({ message: 'invalid context meter reply' })
      await queued.actual
      expect(ended.settled).toBe(false)
      if (process.platform === 'win32') await expect.poll(async () => exists(await f.pid())).toBe(false)
      else expect(exists(await f.pid())).toBe(true)
      const future = f.meter.hash(['not issued'])
      expect(await outcome(future)).toBe(failure)
      await future.actual
      await f.exit()
      expect(await actual).toBe(failure)
      expect(exists(await f.pid())).toBe(false)
      expect(await f.inputs()).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('rejects an active dispose waiter immediately but keeps its actual promise until the child closes', async () => {
    const f = await controlled()
    try {
      const active = f.meter.countPrefix({ messages: [], tools: [] }), result = outcome(active), actual = outcome(active.actual)
      const queued = f.meter.hash(['never sent']), queuedResult = outcome(queued), ended = pending(active.actual)
      await expect.poll(f.inputs).toHaveLength(1)
      const disposal = f.meter.dispose()
      expect(f.meter.dispose()).toBe(disposal)
      const failure = await result
      expect(failure).toMatchObject({ message: 'context meter is disposed' })
      expect(await queuedResult).toBe(failure)
      await queued.actual
      await expect.poll(f.stopping).toBe('received')
      expect(ended.settled).toBe(false)
      await f.exit()
      expect(await actual).toBe(failure)
      await disposal
      expect(exists(await f.pid())).toBe(false)
    } finally { await f.dispose() }
  })

  it.each(['exit', 'eof', 'partial'])('uses actual close for a native %s without treating rejection itself as exit', async mode => {
    const f = await controlled(mode)
    try {
      const active = f.meter.countRequest(context), result = outcome(active), actual = outcome(active.actual)
      const failure = await result
      expect(failure).toBeInstanceOf(Error)
      expect(await actual).toBe(failure)
      expect(exists(await f.pid())).toBe(false)
    } finally { await f.dispose() }
  })

  it('keeps pipe failure responsibility until close rather than the write callback rejection', async () => {
    const f = await controlled('pipe')
    try {
      await expect.poll(f.pid).not.toBe(0)
      const active = f.meter.countRequest(context), result = outcome(active), actual = outcome(active.actual), ended = pending(active.actual)
      const failure = await result
      expect(failure).toMatchObject({ code: 'EPIPE' })
      await expect.poll(f.stopping).toBe('received')
      expect(ended.settled).toBe(false)
      await f.exit()
      expect(await actual).toBe(failure)
      expect(exists(await f.pid())).toBe(false)
    } finally { await f.dispose() }
  })

  it('settles a spawn error after actual close while its queued input is proved never sent', async () => {
    const directory = await mkdtemp(join(fixtureDirectory, 'meter-spawn-failure-'))
    const meter = new ContextMeter({ executablePath: join(directory, 'does-not-exist'), tokenizerPath: join(directory, 'tokenizer') })
    try {
      const active = meter.countPrefix({ messages: [], tools: [] }), queued = meter.hash(['queued'])
      const result = outcome(active), queuedResult = outcome(queued), actual = outcome(active.actual)
      const failure = await result
      expect(failure).toMatchObject({ code: 'ENOENT' })
      expect(await queuedResult).toBe(failure)
      await queued.actual
      expect(await actual).toBe(failure)
    } finally { await meter.dispose() }
  })

  it('keeps a real Binding SQL worker and kernel guard until its cancelled sent inspection actually finishes', async () => {
    const f = await controlled(), host = await createStartupTestContext(false)
    try {
      const target = await ownedTarget(host, 'meter-active-owner')
      let operation!: MeterOperation<unknown>
      const execution = target.binding.run(signal => {
        operation = f.meter.inspect(inspect, signal)
        return operation.actual
      })
      const result = outcome(operation), close = vi.spyOn(target.binding.store, 'close')
      await expect.poll(f.inputs).toHaveLength(1)
      const cause = new Error('detach caller'), drain = target.binding.drain(cause), drained = pending(drain)
      expect(await result).toBe(cause)
      expect(drained.settled).toBe(false)
      expect(close).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(target.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(drained.settled).toBe(false)
      await f.allow(1)
      await execution
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce()
      // Binding retirement closes SQL; only the actual DSH owner close releases the guard.
      await expect(tryAcquireTargetGuard(target.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await target.handle.dispose()
      expect((await target.owner.closed).release).toBe('released')
      const successor = await tryAcquireTargetGuard(target.paths, true)
      expect(successor).toBeDefined()
      await successor!.release()
    } finally { await f.allow(100); await f.dispose(); await host.dispose() }
  })

  it('lets one Binding drain its never-sent work while another Binding still owns the shared meter slot', async () => {
    const f = await controlled(), host = await createStartupTestContext(false)
    let active: MeterOperation<number> | undefined, queued: MeterOperation<number> | undefined
    let firstExecution: Promise<void> | undefined, secondExecution: Promise<void> | undefined
    try {
      const first = await ownedTarget(host, 'meter-first-owner'), second = await ownedTarget(host, 'meter-queued-owner')
      firstExecution = first.binding.run(signal => {
        active = f.meter.countRequest(context, signal)
        return active.actual
      })
      await expect.poll(f.inputs).toHaveLength(1)
      secondExecution = second.binding.run(signal => {
        queued = f.meter.countPrefix({ messages: [], tools: [] }, signal)
        return queued.actual
      })
      if (active === undefined || queued === undefined) throw new Error('Binding did not synchronously issue its real meter operation')
      const queuedResult = outcome(queued), firstClose = vi.spyOn(first.binding.store, 'close')
      const cause = new Error('queued binding left'), drain = second.binding.drain(cause)
      expect(await queuedResult).toBe(cause)
      await secondExecution
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(firstClose).not.toHaveBeenCalled()
      // The other A resource remains owned/usable privately; no business runtime was published.
      first.binding.assertCurrent()
      expect(first.binding.signal.aborted).toBe(false)
      expect(first.owner.readRuntime()).toBeUndefined()
      expect(await f.inputs()).toHaveLength(1)
      f.meter.assertUsable()
      await f.allow(1)
      expect(await active).toBe(11)
      await firstExecution
      await first.binding.drain()
      await Promise.all([first.handle.dispose(), second.handle.dispose()])
      expect((await first.owner.closed).release).toBe('released')
      expect((await second.owner.closed).release).toBe('released')
    } finally {
      // Assertion failure must not orphan the active waiter's later disposal rejection.
      // Subscribe before disposing, then join both caller results and actual exits.
      const settled = Promise.allSettled([active, active?.actual, queued, queued?.actual, firstExecution, secondExecution])
      try { await f.allow(100); await f.dispose() } finally { await settled; await host.dispose() }
    }
  })
})
