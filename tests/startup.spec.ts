import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { waitForExecution } from '../src/runtime/execution.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text = 'first genuine startup input') => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

describe('startup through the actual public DSH source and ownership', () => {
  it('holds its creation through fixed B and notification tail while fixing the first input synchronously and leaving another session usable', async () => {
    const f = await lifecycleFixture('startup-fixed-B'), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const id = SessionId('startup-fixed-prefix'), observed: SessionEvent[] = []
    let target: Agent | undefined, running: Promise<unknown> | undefined, prefix: readonly SessionEvent[] = [], closed = 0
    try {
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      f.ctx.on('session/event', (session, event) => { if (session.id === id) observed.push(event) })
      const opening = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        expect(args).toEqual([id, 'read'])
        const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); prefix = structuredClone(result.events); entered.resolve(); await release.promise; return result }
        handle.close = async () => { closed++; await close() }
        return handle
      })
      let delivered = false
      const creation = f.ctx.agents.create({ sessionId: id, agentOptions: route, setup: (_ctx, agent) => { target = agent; agent.model.select(route) } })
      running = creation.then(async ({ agent }) => { delivered = true; await agent.whenIdle() })
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      expect(delivered).toBe(false); expect(closed).toBe(0)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(id)
      await expect(f.ctx.shutter.readOverview(id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      // These are genuine Agent/Session notifications after B, not replayed subscription
      // events or a replacement read. The inbox pins intent, but the source and model must
      // qualify before the host may expose tools or capture its first declaration set.
      target!.model.select({ ...route, model: 'metadata-during-fixed-read' }); target!.model.select(route)
      target!.followup(input())
      expect(f.ctx.tools.getAll(target!).map(tool => tool.name)).not.toContain('fetch_block')
      expect(f.ctx.shutter.readAdmissionStatus(target!.session)).toEqual({ kind: 'enrolling' })
      const other = (await f.ctx.agents.create({ sessionId: SessionId('independent-startup'), agentOptions: route })).agent
      other.followup(input('the other actual session remains usable')); await other.whenIdle()
      await f.ctx.shutter.readOverview(other.id)
      expect(f.adapter.requests.filter(request => request.sessionId === id)).toEqual([])
      expect(delivered).toBe(false)
      release.resolve(); await running
      await f.settleForeground(target!)
      expect(closed).toBe(1)
      expect(f.adapter.requests.filter(request => request.sessionId === id)).toHaveLength(1)
      expect(f.adapter.requests.find(request => request.sessionId === id)!.tools?.map(tool => tool.name))
        .toEqual(expect.arrayContaining(['fetch_block', 'search_block']))
      expect(opening.mock.calls.filter(args => args[0] === id && args[1] === 'read')).toHaveLength(2) // Empty probe, then serialized real enrollment.
      const current = await lifecyclePrefix(f, target!)
      expect(current.slice(0, prefix.length)).toEqual(prefix)
      expect(new Set(observed.map(event => event.seq)).size).toBe(observed.length)
      expect(current.filter(event => event.type === 'model/selection' && event.data.model === 'metadata-during-fixed-read')).toHaveLength(1)
      expect(current.filter(event => event.type === 'user/message' && event.data.source.kind === 'shutter-block-start')).toHaveLength(1)
      expect(current.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
      expect((await f.ctx.shutter.readOverview(id)).acceptedRawEnd).toBe(current.length)
    } finally { release.resolve(); await Promise.allSettled(running === undefined ? [] : [running]); vi.restoreAllMocks(); await f.dispose() }
  })

  it.each(['id', 'header', 'inherited-prefix', 'sequence'] as const)('rejects an actual public read with mismatched %s, closes its real handle once and never publishes or delivers input', async mode => {
    const f = await lifecycleFixture('startup-bad-source'), id = SessionId(`bad-public-${mode}`)
    const disposed=Promise.withResolvers<void>()
    f.ctx.on('session/disposed',session=>{if(session.id===id)disposed.resolve()})
    let reads=0,closes=0
    try {
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...range) => {
          reads++; const result = await read(...range)
          if (mode !== 'sequence') return result
          expect(result.events.length).toBeGreaterThan(0)
          return { ...result, events: result.events.map((event, index) => index === 0 ? { ...event, seq: SessionSeq(event.seq + 1) } : event) }
        }
        handle.close = async () => { closes++; await close() }
        // Only the public metadata view is corrupted. Original read/close methods stay
        // bound to the actual acquired handle, so cleanup never depends on the wrong id.
        return new Proxy(handle, { get(target, key) {
          if (mode === 'id' && key === 'id') return SessionId('another-real-source')
          if (mode === 'header' && key === 'header') return { ...target.header, isSeeded: !target.header.isSeeded }
          if (mode === 'inherited-prefix' && key === 'inheritedEventCount') return SessionLogOffset(target.inheritedEventCount + 1)
          const value: unknown = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      })
      const deliver = vi.fn()
      const creation = f.ctx.agents.create({ sessionId: id, agentOptions: route, setup: (_ctx, agent) => agent.model.select(route) })
      await expect(creation.then(deliver)).rejects.toThrow(mode === 'sequence' ? 'not a contiguous prefix' : 'public metadata or lineage mismatch')
      await disposed.promise
      expect(reads).toBe(mode === 'sequence' ? 1 : 0); expect(closes).toBe(1)
      expect(deliver).not.toHaveBeenCalled(); expect(f.adapter.requests).toEqual([])
      expect(f.ctx.agents.get(id)).toBeUndefined(); expect(f.ctx.sessions.get(id)).toBeUndefined()
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(id)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('preserves the original read rejection and cleans only that creation while a later real session can enroll', async () => {
    const f = await lifecycleFixture('startup-read-A'), A = new Error('actual startup public read A'), id = SessionId('startup-read-failed')
    const disposed=Promise.withResolvers<void>()
    f.ctx.on('session/disposed',session=>{if(session.id===id)disposed.resolve()})
    let closes=0
    try {
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...range) => { await read(...range); throw A }
        handle.close = async () => { closes++; await close() }; return handle
      })
      const deliver = vi.fn()
      const creation = f.ctx.agents.create({ sessionId: id })
      await expect(creation.then(deliver)).rejects.toBe(A)
      await disposed.promise
      expect(closes).toBe(1); expect(deliver).not.toHaveBeenCalled(); expect(f.adapter.requests).toEqual([])
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(id)
      const other = (await f.ctx.agents.create({ sessionId: SessionId('startup-after-read-A'), agentOptions: route })).agent
      other.followup(input()); await other.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect((await f.ctx.shutter.readOverview(other.id)).enrollmentActivityId).not.toBeNull()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('joins its issued read and real close before the original SDK reports cancelled creation or permits Session identity reuse', async () => {
    const f = await lifecycleFixture('startup-cancel-actual'), id = SessionId('startup-cancel-actual'), controller = new AbortController(), A = new Error('cancel this creation waiter')
    const reading = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>(), exit = Promise.withResolvers<void>()
    let creation: Promise<unknown> | undefined, settled = false, closes = 0, actual: Agent | undefined
    const disposed=Promise.withResolvers<void>()
    f.ctx.on('session/disposed',session=>{if(session.id===id){settled=true;disposed.resolve()}})
    try {
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); reading.resolve(); await deliver.promise; return result }
        handle.close = async () => { closes++; closing.resolve(); await exit.promise; await close() }; return handle
      })
      creation = f.ctx.agents.create({ sessionId: id, signal: controller.signal, setup: (_ctx, agent) => { actual = agent } }).then(value => ({ value }), cause => ({ cause }))
      await waitForExecution(reading.promise, AbortSignal.timeout(10000)); controller.abort(A)
      let returned=false
      void creation.then(()=>{returned=true})
      await setImmediate()
      expect(returned).toBe(false)
      expect(settled).toBe(false); expect(closes).toBe(0)
      expect(f.adapter.requests).toEqual([])
      expect(await f.ctx.sessionPersistence.stat(id)).toBeDefined()
      await expect(f.ctx.agents.resume({ resumeSessionId: id })).rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })
      deliver.resolve(); await waitForExecution(closing.promise, AbortSignal.timeout(10000))
      await setImmediate(); expect(settled).toBe(false); expect(closes).toBe(1)
      exit.resolve()
      await disposed.promise
      const result=await creation
      expect(result).toHaveProperty('cause')
      const cause=(result as {cause:unknown}).cause
      expect(cause instanceof AggregateError ? cause.errors : [cause]).toEqual(expect.arrayContaining([A]))
      expect(f.ctx.agents.get(id)).toBeUndefined(); expect(f.ctx.sessions.get(id)).toBeUndefined()
      const fresh = (await f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })).agent
      expect(fresh.session).not.toBe(actual!.session)
      expect(f.ctx.shutter.readAdmissionStatus(fresh.session)).toEqual({ kind: 'pending', enabled: true })
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined(); expect(f.adapter.requests).toEqual([])
    } finally { deliver.resolve(); exit.resolve(); await creation; vi.restoreAllMocks(); await f.dispose() }
  })
})
