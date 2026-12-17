import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import { join } from 'node:path'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { describe, expect, it, vi } from 'vitest'
import { ForegroundSourceSink } from '../../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../../src/source/session-source-intake.js'
import { SessionArchiveReader } from '../../src/retrieval/context-retrieval.js'
import { SearchIndex } from '../../src/retrieval/search-index.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { OwnerCoordinator, SessionRuntimeReaders } from '../../src/storage/core/owner.js'
import { createStartupTestContext } from '../startup-context.js'

const { claimStorageBinding, installStorageOwner } = await import(
  new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
type Host = Awaited<ReturnType<typeof createStartupTestContext>>
type Handle = Awaited<ReturnType<Host['ctx']['agents']['create']>>
type SecondModule = { owner: typeof import('../../src/storage/core/owner.js'); store: typeof import('../../src/storage/session-store.js') }

async function secondModule() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-publication-module-'))
  await writeFile(join(directory, 'package.json'), '{"type":"module"}')
  await cp(new URL('../../dist/', import.meta.url), join(directory, 'dist'), { recursive: true })
  // Each implementation is copied; only the real host's SDK/dependency objects are shared.
  await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(directory, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir')
  const owner = await import(pathToFileURL(join(directory, 'dist/storage/core/owner.js')).href) as SecondModule['owner']
  const store = await import(pathToFileURL(join(directory, 'dist/storage/session-store.js')).href) as SecondModule['store']
  return { owner, store, dispose: () => rm(directory, { recursive: true, force: true }) }
}

/** A real plugin consumer, not a fake publication proof. SQL is completely initialized from a
 * durable public prefix, the permanent sink/intake is connected, and bootstrap verifies the real
 * SQL/source cut before it can construct its reader port. The startup-wide recovery writer and
 * foreground/model pipeline are outside this fresh, no-pending target's evidence. */
async function fixture(id: string, reuse?: { host: Host; handle: Handle; owner: OwnerCoordinator; modules: SecondModule }) {
  const host = reuse?.host ?? await createStartupTestContext(false)
  const handle = reuse?.handle ?? await host.ctx.agents.create({ sessionId: SessionId(id) })
  if (reuse === undefined) handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'real pre-enrollment source' }] }), { surfaceOp: 'append' })
  await host.ctx.sessions.flush(handle.agent.session)
  const initialReader = await host.ctx.sessionPersistence.open(handle.agent.id, 'read')
  let entry: SessionHandleReadResult
  try { entry = await initialReader.read(0, handle.agent.session.seq) } finally { await initialReader.close() }
  const root = reuse?.owner.canonicalRoot ?? await materializeStorageRoot(join(host.storageRoot, 'published-runtime'))
  const paths = sessionPaths(root, handle.agent.id)
  const owner = reuse?.owner ?? await (async () => {
    const guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Explicit runtime target guard disappeared')
    return installStorageOwner({ agent: handle.agent, canonicalRoot: root,
      persistenceIdentity: host.ctx.sessionPersistence.identity, guard })
  })()
  const claim = reuse?.modules.owner.claimStorageBinding ?? claimStorageBinding
  const binding = claim(owner, held => reuse === undefined ? SessionStore.initialize({ guard: held, meterSignature: 'publication-meter' }, {
    rawEvents: entry.events, routes: [{ provider: 'startup-test', model: 'fixed', price: { fixedCost: 1,
      tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }],
  }) : reuse.modules.store.SessionStore.open({ guard: held, meterSignature: 'publication-meter' }))
  await binding.prepareResources()
  const failures: unknown[] = []
  const sink = new ForegroundSourceSink(handle.agent, binding, cause => { failures.push(cause) })
  const intake = new SessionSourceIntake({ agent: handle.agent, binding, sink,
    persistence: host.ctx.sessionPersistence, entry: { rawEnd: rawCut(handle.agent.session.seq), read: entry, tail: [] },
    loadSummary: async () => { throw new Error('No summary belongs to this fresh target') },
    replacement: async () => { throw new Error('No replacement owner belongs to this fresh target') },
    onFailure: cause => { failures.push(cause) },
  })
  const index = new SearchIndex(nativeArtifacts.search)
  host.ctx.effect(() => () => index.dispose())
  const identity = await binding.store.readIdentity()
  if (identity.enrollmentActivityId === null) throw new Error('Real initialization did not enroll its target')

  function bootstrap(permit: Promise<void> = Promise.resolve(), opened?: () => void): Promise<SessionRuntimeReaders> {
    // Register this real work before opening the extra public read handle or awaiting any gate.
    return binding.run(async signal => {
      const pin = binding.borrowInitializationSource()
      try {
        const rawEnd = handle.agent.session.seq
        await pin.run(async () => {
          const reader = await host.ctx.sessionPersistence.open(handle.agent.id, 'read', { signal })
          try {
            opened?.()
            await permit
            const read = await reader.read(0, rawEnd, { signal })
            const refs = await binding.ordered.reserve(() => rawEnd,
              cut => binding.store.readRawRefs({ fromSeq: rawSeq(0), toSeq: rawCut(cut) }))
            expect(read.events.map(event => canonicalJsonHash(event).hash)).toEqual(refs.map(ref => ref.eventHash))
          } finally { await reader.close() }
        })
        const fixed = await intake.capture({ provider: 'startup-test', model: 'fixed' }, [])
        expect(fixed.capture.rawEnd).toBe(rawEnd)
        expect(fixed.capture.firstManagedRawBoundary).toBe(entry.events.length)
        const readers = new SessionArchiveReader({ binding, intake, index })
        // The actual success path owns these checks; there is no callback/boolean publication proof.
        binding.assertCurrent()
        sink.assertTarget(handle.agent, binding)
        if (handle.agent.session.seq !== rawEnd) throw new Error('Publication source advanced beyond its verified prefix')
        if (failures.length !== 0) throw failures[0]
        return readers
      } finally { await pin.release() }
    })
  }
  return { ...host, handle, owner, binding, sink, intake, paths, bootstrap, failures }
}

describe('private bootstrap and real runtime reader publication', () => {
  it('publishes only its verified initialized/feed-connected reader port and revokes old readers at detach', async () => {
    const f = await fixture('runtime-publish')
    try {
      expect(f.owner.readRuntime()).toBeUndefined()
      expect(() => f.binding.assertPublished()).toThrow('not published')
      expect(() => f.binding.borrowSource()).toThrow('not published')
      const readers = await f.bootstrap()
      expect(f.owner.readRuntime()).toBeUndefined()
      f.binding.assertCurrent()
      f.binding.publishRuntime(readers)
      expect(f.owner.readRuntime()).toBe(readers)
      for (const method of ['readOverview', 'readBlocks', 'readBlock', 'readArchiveSelection', 'readSummaryTasks', 'readDecisionTasks', 'readCallDetails', 'fetchBlock', 'searchBlocks'] as const) {
        expect(typeof readers[method]).toBe('function')
      }
      // The actual published object, not only its TypeScript view, lends exactly these reads.
      // Its Binding/SQL/source/corpus and close/issue callbacks are never public capabilities.
      expect(Reflect.ownKeys(readers)).toEqual([])
      expect(Reflect.ownKeys(Object.getPrototypeOf(readers)).filter(key => key !== 'constructor').sort()).toEqual([
        'fetchBlock', 'readArchiveSelection', 'readBlock', 'readBlocks', 'readCallDetails',
        'readDecisionTasks', 'readOverview', 'readSummaryTasks', 'searchBlocks',
      ])
      expect(await readers.readOverview()).toEqual(await f.binding.store.readOverview())
      expect(await readers.readArchiveSelection({ rawEnd: rawCut(f.handle.agent.session.seq),
        selection: { kind: 'fetch', number: blockNumber(1), detail: 'raw' } })).toMatchObject({ block: null })
      expect(await readers.readBlocks({ afterNumber: null, limit: 2 })).toMatchObject({ blocks: [] })
      expect(await readers.readBlock({ number: blockNumber(1) })).toBeUndefined()
      const window = { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.handle.agent.session.seq) },
        afterStartActivityId: null, limit: 2, openTaskStartActivityIds: [] }
      expect(await readers.readSummaryTasks(window)).toMatchObject({ items: [], refreshed: [], hasMore: false })
      expect(await readers.readDecisionTasks(window)).toMatchObject({ items: [], refreshed: [], hasMore: false })
      await expect(readers.readCallDetails({ kind: 'call', startActivityId: activityId(999_999) })).rejects.toThrow()
      // A valid addressed miss does not fault the source or close its actual SQL reader.
      expect(await readers.readOverview()).toEqual(await f.binding.store.readOverview())
      f.binding.assertPublished()
      f.binding.publishRuntime(readers)
      const different = await f.bootstrap()
      expect(() => f.binding.publishRuntime(different)).toThrow('different runtime')
      const drained = f.binding.drain()
      expect(f.owner.readRuntime()).toBeUndefined()
      expect(() => readers.readOverview()).toThrow('draining')
      expect(() => f.binding.assertCurrent()).toThrow('draining')
      expect((await drained).release).toBe('released')
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
    } finally { await f.dispose() }
  })

  it('fixes task selectors before queued IO and caller cancellation retains the original SQL and Pin', async () => {
    const f = await fixture('runtime-product-cancel'), permit = Promise.withResolvers<void>()
    try {
      const readers = await f.bootstrap()
      f.binding.publishRuntime(readers)
      const caller = new AbortController()
      const blocker = f.binding.ordered.captureCurrent(() => permit.promise)
      const selection = { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.handle.agent.session.seq) },
        afterStartActivityId: null, limit: 2, openTaskStartActivityIds: [] }
      const read = vi.spyOn(f.binding.store, 'readDecisionTasks')
      const waiting = readers.readDecisionTasks(selection, caller.signal)
      selection.limit = 0
      selection.rawRange.toSeq = rawCut(0)
      const cause = new Error('product caller stopped waiting')
      caller.abort(cause)
      await expect(waiting).rejects.toBe(cause)
      const close = vi.spyOn(f.binding.store, 'close'), drained = f.binding.drain()
      expect(close).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      permit.resolve()
      await blocker
      expect((await drained).release).toBe('released')
      expect(read).toHaveBeenCalledOnce()
      expect(read.mock.calls[0]![0]).toEqual({ ...selection, limit: 2,
        rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.handle.agent.session.seq) } })
      expect(close).toHaveBeenCalledOnce()
      expect(f.failures).toEqual([])
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
    } finally { permit.resolve(); await f.dispose() }
  })

  it('keeps a genuine open/read bootstrap unpublished and drains its actual handle before closing', async () => {
    const f = await fixture('runtime-bootstrap-gate'), permit = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    try {
      const actual = f.bootstrap(permit.promise, entered.resolve)
      await entered.promise
      expect(f.owner.readRuntime()).toBeUndefined()
      expect(() => f.binding.assertPublished()).toThrow('not published')
      const close = vi.spyOn(f.binding.store, 'close'), drained = f.binding.drain(), settled = { value: false }
      void drained.then(() => { settled.value = true })
      // A real kernel arbitration round occurs while the bootstrap still owns its real read handle.
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(settled.value).toBe(false)
      expect(close).not.toHaveBeenCalled()
      permit.resolve()
      await expect(actual).rejects.toBeDefined()
      expect((await drained).release).toBe('released')
      expect(close).toHaveBeenCalledOnce()
      expect(f.owner.readRuntime()).toBeUndefined()
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
    } finally { permit.resolve(); await f.dispose() }
  })

  it('caller cancellation never publishes or abandons its registered bootstrap read', async () => {
    const f = await fixture('runtime-caller-cancel'), permit = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    try {
      const actual = f.bootstrap(permit.promise, entered.resolve), caller = new AbortController()
      await entered.promise
      const waiting = waitForExecution(actual, caller.signal), cause = new Error('reader caller stopped waiting')
      caller.abort(cause)
      await expect(waiting).rejects.toBe(cause)
      expect(f.owner.readRuntime()).toBeUndefined()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      permit.resolve()
      const readers = await actual
      expect(f.owner.readRuntime()).toBeUndefined()
      f.binding.assertCurrent()
      f.binding.publishRuntime(readers)
      expect(await readers.readOverview()).toEqual(await f.binding.store.readOverview())
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
    } finally { permit.resolve(); await f.dispose() }
  })

  it('refuses publication when actual DSH closing starts after bootstrap success', async () => {
    const f = await fixture('runtime-closing-before-publication')
    try {
      const readers = await f.bootstrap(), closing = f.handle.dispose()
      // Original SDK dispose first drains its own driver. Observe the real Shutter owner
      // scope boundary; calling dispose alone is not a synchronous lifecycle notification.
      if (!f.owner.signal.aborted) await new Promise<void>(resolve => f.owner.signal.addEventListener('abort', () => resolve(), { once: true }))
      expect(() => f.binding.publishRuntime(readers)).toThrow('closing')
      expect(f.owner.readRuntime()).toBeUndefined()
      await closing
      expect((await f.owner.closed).release).toBe('released')
    } finally { await f.dispose() }
  })

  it('publishes a new module runtime after real detach without lending old readers or queues the new SQL', async () => {
    const f = await fixture('runtime-module-rebind')
    let second: Awaited<ReturnType<typeof secondModule>> | undefined
    try {
      const firstReaders = await f.bootstrap()
      f.binding.publishRuntime(firstReaders)
      const old = f.owner.readRuntime()!
      expect((await f.binding.drain()).release).toBe('released')
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      second = await secondModule()
      const next = await fixture('runtime-module-rebind', { host: f, handle: f.handle, owner: f.owner, modules: second })
      expect(next.binding.ordered).not.toBe(f.binding.ordered)
      expect(next.binding.ordered.constructor).not.toBe(f.binding.ordered.constructor)
      expect(next.binding.store).not.toBe(f.binding.store)
      expect(next.binding.store).toBeInstanceOf(second.store.SessionStore)
      expect(second.owner.findStorageOwner({ agent: f.handle.agent, canonicalRoot: f.paths.canonicalRoot,
        persistenceIdentity: f.ctx.sessionPersistence.identity })).toBe(f.owner)
      expect(f.owner.readRuntime()).toBeUndefined()
      const nextReaders = await next.bootstrap()
      next.binding.publishRuntime(nextReaders)
      expect(f.owner.readRuntime()).toBe(nextReaders)
      expect(() => old.readOverview()).toThrow('token mismatch')
      expect(() => f.binding.borrowInitializationSource()).toThrow('token mismatch')
      const close = vi.spyOn(next.binding.store, 'close')
      await f.binding.drain()
      expect(close).not.toHaveBeenCalled()
      expect(await nextReaders.readOverview()).toEqual(await next.binding.store.readOverview())
      await f.handle.dispose()
      expect((await f.owner.closed).release).toBe('released')
      expect(close).toHaveBeenCalledOnce()
    } finally { await f.dispose(); await second?.dispose() }
  })
})
