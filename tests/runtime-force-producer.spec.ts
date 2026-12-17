import { testSession } from './test-session.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { createStartupTestContext } from './startup-context.js'

describe('actual public force-intent admission', () => {
  it('rejects pre-initialization and foreign/closed occurrences while accepted empty clicks start no IO and survive until the first real input', async () => {
    const f = await createStartupTestContext(true, { ui: false })
    let early: unknown
    const stop = f.ctx.on('agent/created', ({ agent }) => {
      try { f.ctx.shutter.requestRollover(agent.session) } catch (cause) { early = cause }
    }, { prepend: true })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-force-producer'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
    try {
      expect(early).toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      expect(f.ctx.shutter.readAdmissionStatus(handle.agent.session)).toEqual({ kind: 'pending', enabled: true })
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'), seq = handle.agent.session.seq
      f.ctx.shutter.requestRollover(handle.agent.session)
      f.ctx.shutter.requestRollover(handle.agent.session)
      expect(handle.agent.session.seq).toBe(seq)
      expect(open).not.toHaveBeenCalled()
      expect(f.adapter.requests).toEqual([]); expect(f.adapter.maintenanceRequests).toEqual([])
      expect(() => f.ctx.shutter.requestRollover(testSession(handle.agent.id))).toThrow()
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual first input after coalesced accepted empty intent' }] }))
      await handle.agent.whenIdle()
      const overview = await f.settleForeground(handle.agent)
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.adapter.maintenanceRequests).toEqual([])
      expect(f.events.filter(event => event.type === 'request/header')).toHaveLength(1)
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
      await handle.dispose()
      expect(() => f.ctx.shutter.requestRollover(handle.agent.session)).toThrow()
    } finally { vi.restoreAllMocks(); await stop(); await handle.dispose(); await f.dispose() }
  }, 40_000)

  it('delegates to the captured published Runtime and observes its real manual actual without poisoning a normal-mode rejection', async () => {
    const f = await createStartupTestContext(true, { ui: false })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('actual-retry-producer'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
    try {
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Actual managed input before an explicit invalid-mode retry' }] }))
      await handle.agent.whenIdle(); await f.ctx.shutter.readOverview(handle.agent.id)
      const actual = f.ctx.get('shutter')
      if (actual === null || typeof actual !== 'object' || !('readExecutionStatus' in actual)
        || typeof actual.readExecutionStatus !== 'function') throw new Error('Public Loader did not provide its actual execution observation')
      expect(actual.readExecutionStatus(handle.agent.session)).toEqual({ failure: null, retryActive: false, retryWaitingForRequest: false, retryFailure: null })
      const operation = f.ctx.shutter.retryMaintenance(handle.agent.id)
      expect(actual.readExecutionStatus(handle.agent.session)?.retryActive).toBe(true)
      await expect(operation).rejects.toThrow('requires the current explicit silence')
      expect(actual.readExecutionStatus(handle.agent.session)).toEqual({ failure: null, retryActive: false, retryWaitingForRequest: false, retryFailure: null })
      const stop = new AbortController(), A = new Error('Caller was already cancelled')
      stop.abort(A)
      expect(() => f.ctx.shutter.retryMaintenance(handle.agent.id, stop.signal)).toThrow(A)
      expect(actual.readExecutionStatus(handle.agent.session)?.retryActive).toBe(false)
      expect(f.adapter.requests).toHaveLength(1); expect(f.adapter.maintenanceRequests).toEqual([])
      expect(() => f.ctx.shutter.retryMaintenance('actual-missing-session')).toThrow()
    } finally { await handle.dispose(); await f.dispose() }
  }, 40_000)
})
