import { join } from 'node:path'
import { once } from 'node:events'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { claimStorageBinding, findStorageOwner, installStorageOwner } from '../../src/storage/core/owner.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import type { SessionIdentity, SessionStoreResource, TargetGuardHandle } from '../../src/storage/core/store-types.js'
import type { StoreClosure } from '../../src/storage/core/file-resource.js'
import { createStartupTestContext } from '../startup-context.js'

type Fixture = Awaited<ReturnType<typeof createStartupTestContext>>
function pending(promise: Promise<unknown>) {
  const result = { settled: false }
  void promise.then(() => { result.settled = true }, () => { result.settled = true })
  return result
}

/** Controlled resource proofs test the protocol; owner-integration separately uses real flock/SQLite. */
async function controlledOwner(f: Fixture, agent: Agent) {
  const root = await materializeStorageRoot(join(f.storageRoot, 'owner-unit'))
  const paths = sessionPaths(root, agent.id)
  let held = true
  const guard: TargetGuardHandle = { paths,
    assertHeld() { if (!held) throw new Error('guard no longer held') },
    release: vi.fn(async () => { held = false }) }
  const identity = { agent, canonicalRoot: root, persistenceIdentity: f.ctx.sessionPersistence.identity }
  const owner = installStorageOwner({ ...identity, guard })
  return { owner, guard, identity, paths, isHeld: () => held }
}
function resource(paths: SessionStoreResource['paths'], ready?: Promise<SessionIdentity>, closeResult?: Promise<StoreClosure>) {
  const closure = Promise.withResolvers<StoreClosure>()
  const value: SessionStoreResource = {
    paths, ready: ready ?? Promise.resolve({ sessionId: paths.sessionId, meterSignature: 'unit', parentSessionId: null, enrollmentActivityId: null }),
    closed: closure.promise,
    close: vi.fn(() => {
      const actual = closeResult ?? Promise.resolve<StoreClosure>({ release: 'released', errors: [] })
      void actual.then(closure.resolve, closure.reject)
      return closure.promise
    }),
  }
  return value
}

describe('Binding ownership with real DSH scopes and controlled SQL release proofs', () => {
  it('lends only private bootstrap access for A resources and verifies exact owner identities', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-identity') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths)
      const binding = claimStorageBinding(c.owner, held => {
        expect(Reflect.ownKeys(held).sort()).toEqual(['assertHeld', 'paths'])
        expect(Object.isFrozen(held)).toBe(true)
        held.assertHeld()
        return sql
      })
      await binding.ready
      expect(c.owner.readRuntime()).toBeUndefined()
      expect(() => binding.borrowSource()).toThrow('not published')
      const identity = await binding.prepareResources()
      expect(identity).toBe(await binding.ready)
      expect(identity.enrollmentActivityId).toBeNull()
      expect(await binding.prepareResources()).toBe(identity)
      binding.assertCurrent()
      expect(() => binding.assertPublished()).toThrow('not published')
      expect(() => binding.borrowSource()).toThrow('not published')
      expect(c.owner.readRuntime()).toBeUndefined()
      expect(findStorageOwner(c.identity)).toBe(c.owner)
      expect(() => findStorageOwner({ ...c.identity, persistenceIdentity: Symbol('another backend') })).toThrow('identity mismatch')
      const otherRoot = await materializeStorageRoot(join(f.storageRoot, 'another-root'))
      expect(() => findStorageOwner({ ...c.identity, canonicalRoot: otherRoot })).toThrow('identity mismatch')
      expect(() => installStorageOwner({ ...c.identity, guard: c.guard })).toThrow('already installed')
      await handle.dispose()
      expect(await c.owner.closed).toEqual({ release: 'released', errors: [] })
      expect(c.guard.release).toHaveBeenCalledOnce()
    } finally { await f.dispose() }
  })

  it('caller cancellation and early pin return cannot let detach close SQL or admit a successor', async () => {
    const f = await createStartupTestContext(false), finish = Promise.withResolvers<void>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-source') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths)
      const binding = claimStorageBinding(c.owner, () => sql)
      await binding.prepareResources()
      const pin = binding.borrowInitializationSource(), entered = Promise.withResolvers<void>()
      const actual = pin.run(async () => { entered.resolve(); await finish.promise; return 'fixed source material' })
      const caller = new AbortController(), waiting = waitForExecution(actual, caller.signal)
      await entered.promise
      caller.abort(new Error('source caller cancelled'))
      await expect(waiting).rejects.toThrow('source caller cancelled')
      const returned = pin.release(), drain = binding.drain(), drained = pending(drain)
      expect(pin.release()).toBe(returned)
      expect(binding.drain()).toBe(drain)
      expect(binding.signal.aborted).toBe(true)
      expect(c.owner.signal.aborted).toBe(false)
      expect(c.owner.readRuntime()).toBeUndefined()
      expect(() => claimStorageBinding(c.owner, () => resource(c.paths))).toThrow('occupied')
      await Promise.resolve()
      expect(drained.settled).toBe(false)
      expect(sql.close).not.toHaveBeenCalled()
      expect(c.isHeld()).toBe(true)
      finish.resolve()
      expect(await actual).toBe('fixed source material')
      await returned
      expect(await drain).toEqual({ release: 'released', errors: [] })
      expect(sql.close).toHaveBeenCalledOnce()
      expect(c.isHeld()).toBe(true)
      const nextSql = resource(c.paths), next = claimStorageBinding(c.owner, () => nextSql)
      await next.prepareResources()
      expect(binding.drain()).toBe(drain)
      await binding.drain()
      expect(nextSql.close).not.toHaveBeenCalled()
      expect(() => binding.run(async () => 'late old callback')).toThrow('token mismatch')
      expect(c.owner.readRuntime()).toBeUndefined()
      await handle.dispose()
      expect(await c.owner.closed).toEqual({ release: 'released', errors: [] })
    } finally { finish.resolve(); await f.dispose() }
  })

  it('keeps SQL readiness distinct from bootstrap failure and closes the returned owner before rebinding', async () => {
    const f = await createStartupTestContext(false), ready = Promise.withResolvers<SessionIdentity>(), close = Promise.withResolvers<StoreClosure>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-open-failure') })
      const c = await controlledOwner(f, handle.agent), failure = new Error('SQL initialization failed')
      const sql = resource(c.paths, ready.promise, close.promise), binding = claimStorageBinding(c.owner, () => sql)
      const activation = binding.prepareResources()
      ready.reject(failure)
      await expect(activation).rejects.toBe(failure)
      const drain = binding.drain(failure), drained = pending(drain)
      await Promise.resolve(); await Promise.resolve()
      expect(drained.settled).toBe(false)
      expect(c.owner.readRuntime()).toBeUndefined()
      expect(() => claimStorageBinding(c.owner, () => resource(c.paths))).toThrow('occupied')
      close.resolve({ release: 'released', errors: [] })
      await drain
      const next = claimStorageBinding(c.owner, () => resource(c.paths))
      await next.prepareResources()
      await handle.dispose()
      expect((await c.owner.closed).release).toBe('released')
    } finally { ready.resolve({ sessionId: 'unused', meterSignature: 'unit', parentSessionId: null, enrollmentActivityId: null }); close.resolve({ release: 'released', errors: [] }); await f.dispose() }
  })

  it('cleanup errors preserve diagnostics yet permit rebind after proven resource exit', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-cleanup-error') })
      const c = await controlledOwner(f, handle.agent), binding = claimStorageBinding(c.owner, () => resource(c.paths))
      const failure = new Error('listener cleanup failed'), other = vi.fn()
      binding.addCleanup(() => { throw failure }); binding.addCleanup(other)
      expect(await binding.drain()).toEqual({ release: 'released', errors: [failure] })
      expect(other).toHaveBeenCalledOnce()
      expect(getStorageFaultRetention().read({ canonicalRoot: c.paths.canonicalRoot })).toEqual([])
      const next = claimStorageBinding(c.owner, () => resource(c.paths))
      await next.prepareResources()
      await handle.dispose()
      expect((await c.owner.closed).release).toBe('released')
    } finally { await f.dispose() }
  })

  it.each(['released','next-error','return-error'] as const)('joins only issued public operations before SQL close (%s)',async mode=>{
    const f=await createStartupTestContext(false),entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>()
    const failure=new Error(`Public operation ${mode}`)
    let release:(()=>unknown)|undefined
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId(`owner-public-${mode}`)})
      const c=await controlledOwner(f,handle.agent),sql=resource(c.paths),binding=claimStorageBinding(c.owner,()=>sql)
      await binding.prepareResources()
      release=f.ctx.on('llm/stream',()=>({async *[Symbol.asyncIterator]():AsyncGenerator<StreamChunk>{
        try {
          yield {type:'text-delta',index:0,text:'ordinary public response'}
          entered.resolve();await gate.promise
          if(mode==='next-error') throw failure
        } finally {
          entered.resolve();await gate.promise
          if(mode==='return-error') throw failure
        }
      }}))
      const actual=binding.run(async()=>{
        const iterator=f.ctx.llm.stream({provider:'unused',model:'fixed',
          messages:[createUserMessage({source:{kind:'user'},content:[{type:'text',text:'fixed input'}]})],
        })[Symbol.asyncIterator]()
        try {
          await iterator.next()
          if(mode!=='return-error') await iterator.next()
        } finally {await iterator.return?.()}
      })
      void actual.catch(()=>{})
      await entered.promise
      const drain=binding.drain(),state=pending(drain)
      await Promise.resolve()
      expect(state.settled).toBe(false);expect(sql.close).not.toHaveBeenCalled();expect(c.isHeld()).toBe(true)
      expect(()=>claimStorageBinding(c.owner,()=>resource(c.paths))).toThrow('occupied')
      gate.resolve()
      const result=await Promise.allSettled([actual]),closure=await drain
      expect(result[0]!.status).toBe(mode==='released' ? 'fulfilled' : 'rejected')
      expect(closure).toEqual({release:'released',errors:result[0]!.status==='rejected' ? [result[0]!.reason] : []})
      if(result[0]!.status==='rejected') expect(String(result[0]!.reason instanceof Error ? result[0]!.reason.cause ?? result[0]!.reason : result[0]!.reason)).toContain(failure.message)
      expect(sql.close).toHaveBeenCalledOnce()
      await handle.dispose();expect((await c.owner.closed).release).toBe('released')
      expect(c.guard.release).toHaveBeenCalledOnce()
      expect(getStorageFaultRetention().read({canonicalRoot:c.paths.canonicalRoot})).toEqual([])
    } finally {gate.resolve();release?.();await f.dispose()}
  })

  it('unproven SQL exit retains the token and guard through true DSH closure', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-unproven') })
      const c = await controlledOwner(f, handle.agent), failure = new Error('DB close acknowledgement missing')
      const binding = claimStorageBinding(c.owner, () => resource(c.paths, undefined,
        Promise.resolve({ release: 'unproven', errors: [failure] })))
      expect(await binding.drain()).toEqual({ release: 'unproven', errors: [failure] })
      expect(() => claimStorageBinding(c.owner, () => resource(c.paths))).toThrow('unproven')
      await handle.dispose()
      expect(await c.owner.closed).toMatchObject({ release: 'unproven', errors: [failure] })
      expect(c.isHeld()).toBe(true)
      expect(c.guard.release).not.toHaveBeenCalled()
      expect(getStorageFaultRetention().read({ canonicalRoot: c.paths.canonicalRoot }).map(fault => fault.source).sort())
        .toEqual(['binding-drain', 'owner-finalization'])
      // This fake unit guard owns no OS handle. Real retention is covered by the integration fixture.
    } finally { await f.dispose() }
  })

  it('retains an unexpected drain and finalizer rejection before propagating the same original error', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-rejected-drain') })
      const c = await controlledOwner(f, handle.agent), failure = new Error('unexpected SQL cleanup rejection')
      const sql = resource(c.paths)
      vi.spyOn(sql, 'close').mockRejectedValue(failure)
      const binding = claimStorageBinding(c.owner, () => sql)
      await expect(binding.drain()).rejects.toBe(failure)
      expect(getStorageFaultRetention().read({ canonicalRoot: c.paths.canonicalRoot, source: 'binding-drain' }))
        .toEqual([expect.objectContaining({ outcome: 'rejected', errors: [expect.objectContaining({ message: failure.message })] })])
      const finalizer = expect(c.owner.closed).rejects.toBe(failure)
      await handle.dispose()
      await finalizer
      expect(getStorageFaultRetention().read({ canonicalRoot: c.paths.canonicalRoot, source: 'owner-finalization' }))
        .toEqual([expect.objectContaining({ outcome: 'rejected', errors: [expect.objectContaining({ message: failure.message })] })])
      expect(c.guard.release).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  })

  it('retains final guard release failure without replacing its cause or retrying cleanup', async () => {
    const f = await createStartupTestContext(false)
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-rejected-guard-release') })
      const c = await controlledOwner(f, handle.agent), failure = new Error('actual guard release failed')
      vi.mocked(c.guard.release).mockRejectedValue(failure)
      const binding = claimStorageBinding(c.owner, () => resource(c.paths))
      await binding.prepareResources()
      await handle.dispose()
      expect(await c.owner.closed).toEqual({ release: 'unproven', errors: [failure] })
      expect(getStorageFaultRetention().read({ canonicalRoot: c.paths.canonicalRoot }))
        .toEqual([expect.objectContaining({ source: 'owner-finalization', outcome: 'unproven',
          errors: [expect.objectContaining({ message: failure.message })] })])
      expect(c.guard.release).toHaveBeenCalledOnce()
    } finally { await f.dispose() }
  })

  it('rejects async factories before invocation and drains an illegal late resource instead of abandoning it', async () => {
    const f = await createStartupTestContext(false), acquire = Promise.withResolvers<SessionStoreResource>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-late-invalid-factory') })
      const c = await controlledOwner(f, handle.agent)
      const illegalAsync = vi.fn(async () => resource(c.paths))
      expect(() => claimStorageBinding(c.owner, illegalAsync as never)).toThrow('synchronous')
      expect(illegalAsync).not.toHaveBeenCalled()
      expect(() => claimStorageBinding(c.owner, () => acquire.promise as unknown as SessionStoreResource)).toThrow('synchronous')
      const draining = c.owner.bindingDrain!, drained = pending(draining)
      await Promise.resolve()
      expect(drained.settled).toBe(false)
      expect(() => claimStorageBinding(c.owner, () => resource(c.paths))).toThrow('occupied')
      const late = resource(c.paths)
      acquire.resolve(late)
      expect(await draining).toMatchObject({ release: 'released', errors: [expect.any(TypeError)] })
      expect(late.close).toHaveBeenCalledOnce()
      expect(c.guard.release).not.toHaveBeenCalled()
      await handle.dispose()
      expect((await c.owner.closed).release).toBe('released')
    } finally { await f.dispose() }
  })

  it('a synchronous closing callback inside open still drains the returned resource owner', async () => {
    const f = await createStartupTestContext(false), close = Promise.withResolvers<StoreClosure>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-closing-during-open') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths, undefined, close.promise)
      let disposed: Promise<void> | undefined
      const binding = claimStorageBinding(c.owner, () => { disposed = handle.dispose(); return sql })
      if (!c.owner.signal.aborted) await once(c.owner.signal, 'abort')
      expect(c.owner.signal.aborted).toBe(true)
      const draining = binding.draining!, drained = pending(draining)
      await expect(binding.prepareResources()).rejects.toThrow('closing')
      expect(drained.settled).toBe(false)
      expect(c.guard.release).not.toHaveBeenCalled()
      close.resolve({ release: 'released', errors: [] })
      expect((await draining).release).toBe('released')
      await disposed
      expect((await c.owner.closed).release).toBe('released')
      expect(sql.close).toHaveBeenCalledOnce()
    } finally { close.resolve({ release: 'released', errors: [] }); await f.dispose() }
  })

  it("reports a cancelled waiter's still-issued read failure at drain instead of dropping its cause", async () => {
    const f = await createStartupTestContext(false), finish = Promise.withResolvers<void>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-late-read-error') })
      const c = await controlledOwner(f, handle.agent), binding = claimStorageBinding(c.owner, () => resource(c.paths))
      await binding.prepareResources()
      const pin = binding.borrowInitializationSource(), failure = new Error('actual source read failed')
      const actual = pin.run(async () => { await finish.promise; throw failure })
      const caller = new AbortController(), waiting = waitForExecution(actual, caller.signal)
      caller.abort(new Error('waiting stopped'))
      await expect(waiting).rejects.toThrow('waiting stopped')
      const returned = pin.release(), drain = binding.drain()
      finish.resolve()
      await expect(actual).rejects.toBe(failure)
      await returned
      expect(await drain).toEqual({ release: 'released', errors: [failure] })
      await handle.dispose()
      expect((await c.owner.closed).release).toBe('released')
    } finally { finish.resolve(); await f.dispose() }
  })

  it('owner closing inside an ordered action seals admission and joins that actual action from outside its ALS', async () => {
    const f = await createStartupTestContext(false), finish = Promise.withResolvers<void>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-close-in-action') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths)
      const binding = claimStorageBinding(c.owner, () => sql)
      await binding.prepareResources()
      await binding.ordered.reserve(() => undefined, async () => {
        expect(() => binding.drain()).toThrow('own queue')
      })
      expect(binding.draining).toBeUndefined()
      const entered = Promise.withResolvers<void>()
      let disposing: Promise<void> | undefined
      const actual = binding.ordered.reserve(() => undefined, async () => {
        disposing = handle.dispose()
        entered.resolve()
        await finish.promise
      })
      await entered.promise
      if (!c.owner.signal.aborted) await once(c.owner.signal, 'abort')
      expect(binding.signal.aborted).toBe(true)
      const disposed = pending(disposing!)
      expect(c.owner.signal.aborted).toBe(true)
      expect(disposed.settled).toBe(false)
      expect(sql.close).not.toHaveBeenCalled()
      finish.resolve()
      await actual; await disposing
      expect(await c.owner.closed).toEqual({ release: 'released', errors: [] })
    } finally { finish.resolve(); await f.dispose() }
  })

  it('joins reentrant scope cleanup without issuing a second SQL close or guard release', async () => {
    const f = await createStartupTestContext(false), close = Promise.withResolvers<StoreClosure>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-reentrant-close') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths, undefined, close.promise)
      await claimStorageBinding(c.owner, () => sql).prepareResources()
      let joined: Promise<void> | undefined
      c.owner.signal.addEventListener('abort', () => { joined = c.owner.drainForScope() }, { once: true })
      const first = c.owner.drainForScope(), exited = pending(c.owner.closed)
      expect(joined).toBeDefined()
      expect(exited.settled).toBe(false)
      expect(c.guard.release).not.toHaveBeenCalled()
      close.resolve({ release: 'released', errors: [] })
      await first; await joined; await handle.dispose()
      expect(await c.owner.closed).toEqual({ release: 'released', errors: [] })
      expect(sql.close).toHaveBeenCalledOnce()
      expect(c.guard.release).toHaveBeenCalledOnce()
    } finally { close.resolve({ release: 'released', errors: [] }); await f.dispose() }
  })

  it('scope drains actual Shutter resources and releases guard before returning to DSH', async () => {
    const f = await createStartupTestContext(false), close = Promise.withResolvers<StoreClosure>()
    try {
      const handle = await f.ctx.agents.create({ sessionId: SessionId('owner-scope-order') })
      const c = await controlledOwner(f, handle.agent), sql = resource(c.paths, undefined, close.promise)
      const binding = claimStorageBinding(c.owner, () => sql)
      await binding.prepareResources()
      const cleanupEntered = Promise.withResolvers<void>()
      binding.addCleanup(() => { cleanupEntered.resolve() })
      const disposing = handle.dispose(), disposed = pending(disposing), ownerClosed = pending(c.owner.closed)
      await cleanupEntered.promise
      expect(c.owner.signal.aborted).toBe(true)
      expect(() => claimStorageBinding(c.owner, () => resource(c.paths))).toThrow('closing')
      expect(disposed.settled).toBe(false)
      expect(ownerClosed.settled).toBe(false)
      expect(c.guard.release).not.toHaveBeenCalled()
      close.resolve({ release: 'released', errors: [] })
      await disposing
      expect(await c.owner.closed).toEqual({ release: 'released', errors: [] })
      expect(c.guard.release).toHaveBeenCalledOnce()
    } finally { close.resolve({ release: 'released', errors: [] }); await f.dispose() }
  })
})
