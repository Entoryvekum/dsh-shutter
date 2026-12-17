import { fork } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { createFoundationFixture } from './fixture.js'
import { createStartupTestContext } from '../startup-context.js'

// These are the actual packed JavaScript entries and their real sibling worker URL.
const ownerModule = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
type Fixture = Awaited<ReturnType<typeof createStartupTestContext>>
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}
async function target(f: Fixture, id: string) {
  const root = await materializeStorageRoot(join(f.storageRoot, 'owner-real'))
  const paths = sessionPaths(root, id), guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicitly created guard disappeared')
  createFoundationFixture(paths)
  return { root, paths, guard }
}
async function busy(paths: ReturnType<typeof sessionPaths>) {
  await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
}
async function successor(paths: ReturnType<typeof sessionPaths>) {
  const guard = await tryAcquireTargetGuard(paths, true)
  if (guard === undefined) throw new Error('Stable guard file disappeared')
  await guard.release()
}

/** Two real Shutter module instances share the actual host SDK graph, not old business state. */
async function secondModule() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-second-module-'))
  await writeFile(join(directory, 'package.json'), '{"type":"module"}')
  // A second installed plugin has the complete built module graph, including domain siblings
  // imported by its SQL worker. Copying only storage accidentally depended on the old graph shape.
  await cp(new URL('../../dist/', import.meta.url), join(directory, 'dist'), { recursive: true })
  // Explicit peer sharing models two plugins in one host. No installed package or host is edited.
  await symlink(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(directory, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir')
  const ownerUrl = pathToFileURL(join(directory, 'dist/storage/core/owner.js')).href
  const storeUrl = pathToFileURL(join(directory, 'dist/storage/session-store.js')).href
  const owner = await import(ownerUrl) as typeof ownerModule
  const store = await import(storeUrl) as typeof import('../../src/storage/session-store.js')
  return { owner, store, ownerUrl, storeUrl, dispose: () => rm(directory, { recursive: true, force: true }) }
}

/** Existing IPC fixture is a genuine independent process, using the same built guard module. */
async function guardPeer(paths: ReturnType<typeof sessionPaths>) {
  const child = fork(new URL('../fixtures/storage-target-guard-child.mjs', import.meta.url), [paths.canonicalRoot, paths.sessionId],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  const [ready] = await once(child, 'message')
  expect(ready).toMatchObject({ status: 'ready' })
  let id = 0
  return {
    async command(op: string) {
      const reply = once(child, 'message')
      child.send({ id: ++id, op, existingOnly: true })
      return (await reply)[0] as { status: string; name?: string }
    },
    async dispose() { child.kill('SIGKILL'); await exited },
  }
}

describe('real DSH owner, kernel guard and SQLite worker composition (A resource fixtures)', () => {
  it('checkpointed instruction transactions survive detach/rebind while the true owner keeps both process arbiters busy', async () => {
    const f = await createStartupTestContext(false)
    let peer: Awaited<ReturnType<typeof guardPeer>> | undefined
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-vertical') }), t = await target(f, handle.agent.id)
      const owner = ownerModule.installStorageOwner({ agent: handle.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
      const binding = await handle.agent.runMaintenance(async () => {
        const value = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
        expect((await value.ready).enrollmentActivityId).toBeNull()
        expect(owner.readRuntime()).toBeUndefined()
        await value.prepareResources()
        return value
      })
      peer = await guardPeer(t.paths)
      expect(await peer.command('acquire')).toMatchObject({ status: 'error', name: 'TargetGuardBusyError' })
      // One actual raw fact is checkpointed and read back before the SQL user choice exists.
      const raw = handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
        content: [{ type: 'text', text: 'request maintenance silence' }] }), { surfaceOp: 'append' })
      const rawHash = canonicalJsonHash(raw).hash
      await binding.run(async signal => {
        await f.ctx.sessionPersistence.flush()
        const reader = await f.ctx.sessionPersistence.open(handle.agent.id, 'read', { signal })
        try {
          const material = await reader.read(0, undefined, { signal })
          const stored = material.events.find(event => event.seq === raw.seq)
          expect(stored).toBeDefined()
          expect(canonicalJsonHash(stored).hash).toBe(rawHash)
        } finally { await reader.close() }
      })
      expect(await binding.store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: null })
      const silence = await binding.ordered.reserve(() => ({ referenceTaskStartActivityId: null, reason: 'actual user silence' }),
        input => binding.store.acceptSilence(input))
      expect(await binding.store.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction: silence })
      const detached = binding.drain()
      expect(await detached).toEqual({ release: 'released', errors: [] })
      expect(await binding.store.closed).toEqual({ release: 'released', errors: [] })
      expect(owner.readRuntime()).toBeUndefined()
      expect(owner.signal.aborted).toBe(false)
      await busy(t.paths)
      expect(await peer.command('acquire')).toMatchObject({ status: 'error', name: 'TargetGuardBusyError' })
      const next = await handle.agent.runMaintenance(async () => {
        const value = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
        await value.prepareResources(); return value
      })
      expect(await next.store.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction: silence })
      await next.run(() => f.ctx.sessionPersistence.flush())
      const resume = await next.store.acceptResume({ resumesActivityId: silence.activityId, reason: null })
      expect(await next.store.acceptResume({ resumesActivityId: silence.activityId, reason: null })).toEqual(resume)
      expect(await next.store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: resume })
      await binding.drain()
      expect(owner.readRuntime()).toBeUndefined()
      await handle.dispose()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      expect(await peer.command('acquire')).toEqual(expect.objectContaining({ status: 'held' }))
      expect(await peer.command('release')).toMatchObject({ status: 'released' })
      const writer = await f.ctx.sessionPersistence.open(handle.agent.id, 'write'); await writer.close()
    } finally { await peer?.dispose(); await f.dispose() }
  })

  it('cross-module rebind constructs the new module\'s SQL and queue; old callbacks cannot close them', async () => {
    const f = await createStartupTestContext(false), second = await secondModule()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-cross-module') }), t = await target(f, handle.agent.id)
      await f.ctx.sessionPersistence.flush()
      const identity = { agent: handle.agent, canonicalRoot: t.root, persistenceIdentity: f.ctx.sessionPersistence.identity }
      const owner = ownerModule.installStorageOwner({ ...identity, guard: t.guard })
      const first = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await first.prepareResources()
      const retired = first.drain()
      expect((await retired).release).toBe('released')
      await busy(t.paths)
      expect(second.owner.claimStorageBinding).not.toBe(ownerModule.claimStorageBinding)
      expect(second.owner.findStorageOwner(identity)).toBe(owner)
      expect(second.store.SessionStore).not.toBe(SessionStore)
      const open = vi.fn((guard: Parameters<typeof SessionStore.open>[0]['guard']) => second.store.SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      const next = second.owner.claimStorageBinding(owner, open)
      await next.prepareResources()
      expect(open).toHaveBeenCalledOnce()
      expect(next.store).toBeInstanceOf(second.store.SessionStore)
      expect(next.store).not.toBeInstanceOf(SessionStore)
      expect(next.ordered).not.toBe(first.ordered)
      expect(next.ordered.constructor).not.toBe(first.ordered.constructor)
      const close = vi.spyOn(next.store, 'close')
      expect(first.drain()).toBe(retired)
      await first.drain()
      expect(close).not.toHaveBeenCalled()
      expect(() => first.run(async () => null)).toThrow('token mismatch')
      expect(owner.readRuntime()).toBeUndefined()
      await busy(t.paths)
      await handle.dispose()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce()
      await successor(t.paths)
    } finally { await f.dispose(); await second.dispose() }
  })

  it('cancelled source waiting and detach retain the real SQL generation until fixed read material is delivered', async () => {
    const f = await createStartupTestContext(false), deliver = Promise.withResolvers<void>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-real-source') }), t = await target(f, handle.agent.id)
      handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixed source fact' }] }), { surfaceOp: 'append' })
      await f.ctx.sessionPersistence.flush()
      const owner = ownerModule.installStorageOwner({ agent: handle.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
      const binding = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await binding.prepareResources()
      const pin = binding.borrowInitializationSource(), fixed = Promise.withResolvers<void>()
      const actual = pin.run(async signal => {
        const reader = await f.ctx.sessionPersistence.open(handle.agent.id, 'read', { signal })
        try {
          const material = await reader.read(0, undefined, { signal })
          fixed.resolve()
          // Test-controlled delivery after the real public read, with its actual read handle still owned.
          await deliver.promise
          return material
        } finally { await reader.close() }
      })
      await fixed.promise
      const caller = new AbortController(), waiting = waitForExecution(actual, caller.signal)
      caller.abort(new Error('source waiter left'))
      await expect(waiting).rejects.toThrow('source waiter left')
      const returned = pin.release(), close = vi.spyOn(binding.store, 'close'), drain = binding.drain()
      const drained = pending(drain)
      expect(drained.settled).toBe(false)
      expect(close).not.toHaveBeenCalled()
      expect(() => ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))).toThrow('occupied')
      await busy(t.paths)
      expect(drained.settled).toBe(false)
      expect(close).not.toHaveBeenCalled()
      deliver.resolve()
      expect((await actual).events.length).toBeGreaterThan(0)
      await returned
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(close).toHaveBeenCalledOnce()
      await busy(t.paths)
      await handle.dispose()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      await successor(t.paths)
    } finally { deliver.resolve(); await f.dispose() }
  })

  it('SQL identity initialization failure drains the real worker before an existing owner may rebind', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-real-init-failure') }), t = await target(f, handle.agent.id)
      const owner = ownerModule.installStorageOwner({ agent: handle.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
      const failed = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'wrong' }))
      await expect(failed.prepareResources()).rejects.toThrow('signature')
      expect(owner.readRuntime()).toBeUndefined()
      expect((await failed.drain()).release).toBe('released')
      expect((await failed.store.closed).release).toBe('released')
      await busy(t.paths)
      const next = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await next.prepareResources()
      await handle.dispose()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      await successor(t.paths)
    } finally { await f.dispose() }
  })

  it('an actual committed-notification failure closes SQL, revokes source health and drains its outstanding pin', async () => {
    const f = await createStartupTestContext(false)
    let pinned: import('../../src/storage/core/owner.js').SourcePin | undefined
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-real-store-fault') }), t = await target(f, handle.agent.id)
      const owner = ownerModule.installStorageOwner({ agent: handle.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
      const failure = new Error('committed notification failed')
      const binding = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter',
        onCommitted() { throw failure } }))
      await binding.prepareResources()
      const pin = binding.borrowInitializationSource(); pinned = pin
      await expect(binding.store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })).rejects.toBe(failure)
      const closed = await binding.store.closed
      expect(closed).toEqual({ release: 'released', errors: [failure] })
      expect(owner.readRuntime()).toBeUndefined()
      expect(binding.signal.aborted).toBe(true)
      expect(() => binding.borrowSource()).toThrow('draining')
      const issue = vi.fn(async () => null)
      await expect(pin.run(issue)).rejects.toThrow('draining')
      expect(issue).not.toHaveBeenCalled()
      const draining = binding.draining!, drained = pending(draining)
      expect(drained.settled).toBe(false)
      expect(() => ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))).toThrow('occupied')
      await busy(t.paths)
      expect(drained.settled).toBe(false)
      await pin.release()
      expect(await draining).toEqual(closed)
      // The real committed instruction remains authoritative despite the failed notification.
      const next = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await next.prepareResources()
      expect((await next.store.readMaintenanceMode()).mode).toBe('silenced')
      await handle.dispose()
      expect((await owner.closed).release).toBe('released')
      await successor(t.paths)
    } finally { await pinned?.release(); await f.dispose() }
  })

  it('real Loader disable/enable drains the independent plugin scope twice while the agent Owner and guard survive', async () => {
    const f = await createStartupTestContext(false, { hmr: true }), second = await secondModule()
    const deliver = Promise.withResolvers<void>()
    let pin: import('../../src/storage/core/owner.js').SourcePin | undefined
    let peer: Awaited<ReturnType<typeof guardPeer>> | undefined
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-real-plugin-scope') }), t = await target(f, handle.agent.id)
      handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
        content: [{ type: 'text', text: 'scope detach source' }] }), { surfaceOp: 'append' })
      await f.ctx.sessionPersistence.flush()
      const identity = { agent: handle.agent, canonicalRoot: t.root, persistenceIdentity: f.ctx.sessionPersistence.identity }
      const owner = ownerModule.installStorageOwner({ ...identity, guard: t.guard }), ownerClosed = pending(owner.closed)
      const config = { sessionId: handle.agent.id, canonicalRoot: t.root,
        ownerModule: new URL('../../dist/storage/core/owner.js', import.meta.url).href,
        storeModule: new URL('../../dist/storage/session-store.js', import.meta.url).href }
      await f.ctx.hmr.runExclusive(async () => {
        await f.ctx.loader.root.update([...f.ctx.loader.root.data, { id: 'storage-a-consumer',
          name: new URL('../fixtures/storage-owner-consumer.mjs', import.meta.url).href, config }])
        await f.ctx.loader.await()
      })
      const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'storage-a-consumer')
      if (entry === undefined) throw new Error('Formal consumer Loader entry is missing')
      const consumer = () => {
        const value = f.ctx.get('shutterStorageAConsumer') as {
          binding: import('../../src/storage/core/owner.js').Binding<import('../../src/storage/session-store.js').SessionStore>
          ownerModule: typeof ownerModule; storeModule: typeof import('../../src/storage/session-store.js')
          ownerUrl: string; storeUrl: string
        } | undefined
        if (value === undefined) throw new Error('Formal consumer did not publish its test resource')
        return value
      }
      const firstConsumer = consumer(), first = firstConsumer.binding
      expect(firstConsumer.storeUrl).toBe(config.storeModule)
      expect(first.store).toBeInstanceOf(firstConsumer.storeModule.SessionStore)
      expect(owner.readRuntime()).toBeUndefined()
      expect(first.ordered.constructor).not.toBeUndefined()
      peer = await guardPeer(t.paths)
      const readFixed = Promise.withResolvers<void>(), cleanupEntered = Promise.withResolvers<void>()
      first.addCleanup(() => { cleanupEntered.resolve() })
      pin = first.borrowInitializationSource()
      const actualRead = pin.run(async signal => {
        const reader = await f.ctx.sessionPersistence.open(handle.agent.id, 'read', { signal })
        try {
          const material = await reader.read(0, undefined, { signal })
          readFixed.resolve(); await deliver.promise
          return material
        } finally { await reader.close() }
      })
      await readFixed.promise
      const returned = pin.release(), closeFirst = vi.spyOn(first.store, 'close')
      const disabling = f.ctx.hmr.runExclusive(async () => { await entry.update({ disabled: true }); await f.ctx.loader.await() })
      await cleanupEntered.promise
      const disabled = pending(disabling)
      expect(first.signal.aborted).toBe(true)
      expect(owner.bindingDrain).toBe(first.draining)
      expect(owner.readRuntime()).toBeUndefined()
      expect(closeFirst).not.toHaveBeenCalled()
      expect(disabled.settled).toBe(false)
      expect(()=>handle.agent.ctx.fiber.assertActive()).not.toThrow()
      expect(ownerClosed.settled).toBe(false)
      expect(f.ctx.agents.get(handle.agent.id)).toBe(handle.agent)
      expect(second.owner.findStorageOwner(identity)).toBe(owner)
      await busy(t.paths)
      expect(await peer.command('acquire')).toMatchObject({ status: 'error', name: 'TargetGuardBusyError' })
      const attempted = vi.fn((guard: Parameters<typeof SessionStore.open>[0]['guard']) => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      expect(() => second.owner.claimStorageBinding(owner, attempted)).toThrow('occupied')
      expect(attempted).not.toHaveBeenCalled()
      // The actual IPC round has completed; both disposal and SQL close must still wait for this read.
      expect(disabled.settled).toBe(false)
      expect(closeFirst).not.toHaveBeenCalled()
      expect(ownerClosed.settled).toBe(false)
      deliver.resolve()
      expect((await actualRead).events.length).toBeGreaterThan(0)
      await returned; await disabling
      expect((await first.store.closed).release).toBe('released')
      expect(closeFirst).toHaveBeenCalledOnce()
      expect(f.ctx.get('shutterStorageAConsumer')).toBeUndefined()
      expect(ownerModule.findStorageOwner(identity)).toBe(owner)
      await busy(t.paths)
      expect(await peer.command('acquire')).toMatchObject({ status: 'error', name: 'TargetGuardBusyError' })
      await f.ctx.hmr.runExclusive(async () => { await entry.update({ disabled: false }); await f.ctx.loader.await() })
      const nextConsumer = consumer(), next = nextConsumer.binding, closeNext = vi.spyOn(next.store, 'close')
      expect(nextConsumer.storeModule.SessionStore).toBe(firstConsumer.storeModule.SessionStore)
      expect(next.store).not.toBe(first.store)
      expect(next.ordered).not.toBe(first.ordered)
      expect(owner.readRuntime()).toBeUndefined()
      const originalDrain = first.draining
      expect(first.drain()).toBe(originalDrain)
      await first.drain()
      expect(closeNext).not.toHaveBeenCalled()
      await f.ctx.hmr.runExclusive(async () => { await entry.update({ disabled: true }); await f.ctx.loader.await() })
      expect(closeNext).toHaveBeenCalledOnce()
      expect(ownerModule.findStorageOwner(identity)).toBe(owner)
      expect(owner.readRuntime()).toBeUndefined()
      expect(()=>handle.agent.ctx.fiber.assertActive()).not.toThrow()
      await busy(t.paths)
      expect(await peer.command('acquire')).toMatchObject({ status: 'error', name: 'TargetGuardBusyError' })
      await f.ctx.hmr.runExclusive(async () => {
        await entry.update({ disabled: false, config: { ...config, ownerModule: second.ownerUrl, storeModule: second.storeUrl } })
        await f.ctx.loader.await()
      })
      const latestConsumer = consumer(), latest = latestConsumer.binding, closeLatest = vi.spyOn(latest.store, 'close')
      expect(latestConsumer.ownerUrl).toBe(second.ownerUrl)
      expect(latestConsumer.storeUrl).toBe(second.storeUrl)
      expect(latestConsumer.ownerModule.findStorageOwner(identity)).toBe(owner)
      expect(latestConsumer.storeModule.SessionStore).not.toBe(nextConsumer.storeModule.SessionStore)
      expect(latest.store).toBeInstanceOf(latestConsumer.storeModule.SessionStore)
      expect(latest.store).not.toBeInstanceOf(nextConsumer.storeModule.SessionStore)
      expect(latest.ordered.constructor).not.toBe(next.ordered.constructor)
      await first.drain(); await next.drain()
      expect(closeLatest).not.toHaveBeenCalled()
      expect(owner.readRuntime()).toBeUndefined()
      expect(second.owner.findStorageOwner(identity)).toBe(owner)
      await handle.dispose()
      expect(await owner.closed).toEqual({ release: 'released', errors: [] })
      expect(closeLatest).toHaveBeenCalledOnce()
      expect(await peer.command('acquire')).toMatchObject({ status: 'held' })
      expect(await peer.command('release')).toMatchObject({ status: 'released' })
      expect(f.adapter.requests).toHaveLength(0)
    } finally { deliver.resolve(); await pin?.release(); await peer?.dispose(); await f.dispose(); await second.dispose() }
  })

  it('ordinary public resume setup installs a new exact Owner and reads the same persisted instruction', async () => {
    const f = await createStartupTestContext(false)
    let resumedOwner: ReturnType<typeof ownerModule.installStorageOwner> | undefined
    let resumedGuard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const id = SessionId('owner-ordinary-resume'), first = await f.ctx.agents.create({ sessionId: id }), t = await target(f, id)
      first.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
        content: [{ type: 'text', text: 'ordinary resume source' }] }), { surfaceOp: 'append' })
      await f.ctx.sessionPersistence.flush()
      const owner = ownerModule.installStorageOwner({ agent: first.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
      const binding = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
      await binding.prepareResources()
      const instruction = await binding.store.acceptSilence({ referenceTaskStartActivityId: null, reason: 'keep this exact instruction' })
      await first.dispose()
      expect((await owner.closed).release).toBe('released')
      const resumed = await f.ctx.agents.resume({ resumeSessionId: id,
        setup: async (_ctx, agent) => {
          // Ordinary resume already owns DSH; this setup performs one immediate target acquisition.
          resumedGuard = await tryAcquireTargetGuard(t.paths, true)
          if (resumedGuard === undefined) throw new Error('Existing guard disappeared during ordinary resume')
          resumedOwner = ownerModule.installStorageOwner({ agent, canonicalRoot: t.root,
            persistenceIdentity: f.ctx.sessionPersistence.identity, guard: resumedGuard })
          expect(resumedOwner.agent).toBe(agent)
          const sql = ownerModule.claimStorageBinding(resumedOwner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
          expect((await sql.ready).enrollmentActivityId).toBeNull()
          expect(await sql.store.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction })
          await sql.prepareResources()
        } })
      expect(resumedOwner).toBeDefined()
      expect(resumedOwner).not.toBe(owner)
      expect(resumed.agent).not.toBe(first.agent)
      expect(resumed.agent.session).not.toBe(first.agent.session)
      expect(ownerModule.findStorageOwner({ agent: resumed.agent, canonicalRoot: t.root,
        persistenceIdentity: f.ctx.sessionPersistence.identity })).toBe(resumedOwner)
      expect(f.ctx.agents.get(id)).toBe(resumed.agent)
      await busy(t.paths)
      await resumed.dispose()
      expect(await resumedOwner!.closed).toEqual({ release: 'released', errors: [] })
      await successor(t.paths)
      expect(f.adapter.requests).toHaveLength(0)
    } finally {
      await f.dispose()
      if (resumedOwner === undefined) await resumedGuard?.release()
    }
  })

  it('creation cancellation joins real setup IO, SQL and owner settlement before returning', async () => {
    const f = await createStartupTestContext(false), deliver = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
    const controller = new AbortController(), cause = new Error('creation caller cancelled')
    let owner: ReturnType<typeof ownerModule.installStorageOwner> | undefined
    try {
      const id = SessionId('owner-real-cancel-setup'), t = await target(f, id), disposed=Promise.withResolvers<void>()
      f.ctx.on('session/disposed',session=>{if(session.id===id)disposed.resolve()})
      const creation = f.ctx.agents.create({ sessionId: id, signal: controller.signal,
        setup: async (_ctx, agent) => {
          owner = ownerModule.installStorageOwner({ agent, canonicalRoot: t.root, persistenceIdentity: f.ctx.sessionPersistence.identity, guard: t.guard })
          const binding = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
          await binding.prepareResources()
          await binding.run(async signal => {
            await f.ctx.sessionPersistence.flush()
            const reader = await f.ctx.sessionPersistence.open(id, 'read', { signal })
            try { await reader.read(0, undefined, { signal }); entered.resolve(); await deliver.promise }
            finally { await reader.close() }
          })
        } })
      const rejected = expect(creation).rejects.toBe(cause)
      await entered.promise
      const settled=pending(disposed.promise),ownerClosed=pending(owner!.closed)
      const caller = pending(creation)
      controller.abort(cause)
      await new Promise<void>(resolve=>{if(owner!.signal.aborted)resolve();else owner!.signal.addEventListener('abort',()=>resolve(),{once:true})})
      // The original SDK's cancellation waits for its scope, which joins this actual setup IO.
      expect(caller.settled).toBe(false)
      expect(settled.settled).toBe(false)
      expect(ownerClosed.settled).toBe(false)
      await busy(t.paths)
      expect(settled.settled).toBe(false)
      expect(ownerClosed.settled).toBe(false)
      deliver.resolve()
      await rejected
      expect(await owner!.closed).toEqual({ release: 'released', errors: [] })
      await successor(t.paths)
      await disposed.promise // SDK registry/file reuse is separate from Shutter guard release.
      const writer = await f.ctx.sessionPersistence.open(id, 'write'); await writer.close()
      expect(f.adapter.requests).toHaveLength(0)
    } finally { deliver.resolve(); await f.dispose() }
  })
})
