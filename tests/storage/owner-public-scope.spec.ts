import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { createStartupTestContext } from '../startup-context.js'
import { createFoundationFixture } from './fixture.js'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import { claimStorageBinding, installStorageOwner } from '../../src/storage/core/owner.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')

it.for([false, true])('releases its real SQL/guard before downstream DSH handle closure (failure=%s)', async fails => {
  const f = await createStartupTestContext(false)
  const entering = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const failure = new Error('DSH persistence close failed after Shutter scope exit')
  const create = f.ctx.sessionPersistence.create.bind(f.ctx.sessionPersistence)
  let nativeClosed = false
  vi.spyOn(f.ctx.sessionPersistence, 'create').mockImplementation(async (...args) => {
    const handle = await create(...args), close = handle.close.bind(handle)
    handle.close = async () => {
      entering.resolve()
      await finish.promise
      await close()
      nativeClosed = true
      if (fails) throw failure
    }
    return handle
  })
  try {
    const handle = await f.ctx.agents.create({ sessionId: SessionId(`public-scope-${fails}`) })
    const root = await materializeStorageRoot(join(f.storageRoot, 'public-scope'))
    const paths = sessionPaths(root, handle.agent.id)
    const guard = (await tryAcquireTargetGuard(paths, false))!
    createFoundationFixture(paths)
    const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: root,
      persistenceIdentity: f.ctx.sessionPersistence.identity, guard })
    const binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
    await binding.prepareResources()
    const disposing = handle.dispose().then(() => ({ ok: true as const }), cause => ({ cause: cause as unknown }))
    await entering.promise
    expect(nativeClosed).toBe(false)
    expect(await binding.store.closed).toEqual({ release: 'released', errors: [] })
    expect(await owner.closed).toEqual({ release: 'released', errors: [] })
    expect(owner.signal.aborted).toBe(true)
    expect(() => binding.run(async () => 'late callback')).toThrow('closing')
    const successor = await tryAcquireTargetGuard(paths, true)
    expect(successor).toBeDefined()
    await successor!.release()
    expect(getStorageFaultRetention().read({ canonicalRoot: root })).toEqual([])
    finish.resolve()
    const outcome = await disposing
    expect(nativeClosed).toBe(true)
    if (fails) {
      expect(outcome).toHaveProperty('cause')
      expect(JSON.stringify(outcome, (_key, value) => value instanceof Error
        ? { message: value.message, cause: value.cause, errors: value instanceof AggregateError ? value.errors : undefined }
        : value)).toContain(failure.message)
    } else expect(outcome).toEqual({ ok: true })
    expect(await owner.closed).toEqual({ release: 'released', errors: [] })
    expect(getStorageFaultRetention().read({ canonicalRoot: root })).toEqual([])
  } finally {
    finish.resolve()
    await f.dispose()
  }
})
