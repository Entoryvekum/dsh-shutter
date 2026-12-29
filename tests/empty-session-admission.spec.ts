import { testSession } from './test-session.js'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first input' }] })

describe('admission of every empty session', () => {
  it('hides the choice and refuses enrollment after a pending-session core fault', async () => {
    const f = await lifecycleFixture('empty-read-fault')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-fault'), agentOptions: route })
      const cause = new Error('pending core fault')
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'shutter')!
      await entry.update({ disabled: true }); await f.ctx.loader.await()
      const read = vi.spyOn(f.ctx.sessionPersistence, 'open').mockRejectedValueOnce(cause)
      await entry.update({ disabled: false }); await f.ctx.loader.await(); read.mockRestore()
      // This real failed read never reached pending admission. Its command is invalid,
      // while the actual original source failure remains visible through the live status.
      expect(() => f.ctx.shutterUI.setEnabled(agent.id, false)).toThrow('Only an empty pending occurrence')
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(status, f.ctx.shutter, [agent.session])?.failure?.cause).toBe(cause)
      expect(f.ctx.shutterUI.snapshot()).toMatchObject({ admissions: [], footers: [{ state: 'disabled', message: cause.message }] })
      agent.followup(input()); await agent.whenIdle()
      expect(f.adapter.requests).toEqual([])
      expect(f.ctx.tools.getAll(agent).some(tool => tool.name === 'fetch_block')).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it.each([false, true])('bypasses pre-existing inbox history even without accepted messages (canceled: %s)', async canceled => {
    const f = await lifecycleFixture('existing-inbox')
    try {
      const seed = testSession(SessionId('ordinary-queued-source'))
      const events = [seed.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [input()] })]
      if (canceled) events.push(seed.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
      }))
      const { agent } = await f.ctx.agents.createFromData(await f.ctx.sessionData.create(SessionId('ordinary-queued'), {}, { seed: events }), { agentOptions: route })
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      await agent.whenIdle()
      agent.followup(input()); await agent.whenIdle()
      // The first wake-up drains the saved next-turn input before the new input.
      expect(f.adapter.requests).toHaveLength(canceled ? 1 : 2)
      expect(f.events.some(event => event.type === 'user/message'
        && event.data.source.kind.startsWith('shutter-'))).toBe(false)
      expect(f.ctx.shutterUI.snapshot().admissions).toEqual([])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined(); expect(findStorageOwnerForAgent(agent)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it.each([true, false])('retains enabled=%s across real Session replacements in the same plugin instance', async enabled => {
    const f = await lifecycleFixture('empty-session-replacement')
    try {
      let handle = await f.ctx.agents.create({ sessionId: SessionId(`reopen-${enabled}`), agentOptions: route,
        meta: { cwd: process.cwd(), agentPreset: 'standard' },
        setup: (_ctx, agent) => {
          agent.session.append('agent-preset/selected', { agentPreset: 'standard' })
          agent.session.append('permission/preset', { preset: 'workspace-write' })
          agent.session.append('sandbox/mode', { mode: 'workspace-write' })
          agent.session.append('approval/policy', { policy: 'ask' })
          agent.model.select(route)
        },
      })
      const other = (await f.ctx.agents.create({ sessionId: SessionId('other-empty'), agentOptions: route })).agent
      f.ctx.shutterUI.setEnabled(handle.agent.id, enabled)
      for (let pass = 0; pass < 2; pass++) {
        const previous = handle.agent.session
        await f.ctx.sessions.flush(previous)
        await handle.dispose()
        handle = await f.ctx.agents.resume({ resumeSessionId: previous.id, agentOptions: route })
        const { agent } = handle
        expect(agent.session).not.toBe(previous)
        expect(agent.session.header.cwd).toBe(process.cwd())
        expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled })
        expect(f.ctx.shutterUI.snapshot().admissions.filter(value => value.owner === agent.id)).toEqual([{ owner: agent.id, enabled }])
        expect(f.ctx.shutter.readAdmissionStatus(other.session)).toEqual({ kind: 'pending', enabled: true })
        expect(await readStorageRoot(f.storageRoot)).toBeUndefined(); expect(findStorageOwnerForAgent(agent)).toBeUndefined()
      }
      const { agent } = handle
      agent.followup(input()); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: enabled ? 'managed' : 'ordinary' })
      expect(f.events.some(event => event.type === 'user/message'
        && event.data.source.kind === 'shutter-block-start')).toBe(enabled)
      if (!enabled) expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it.each([true, false])('defaults a restored empty session to enabled after restart (previous Shutter: %s)', async withShutter => {
    let f: Awaited<ReturnType<typeof lifecycleFixture>> | undefined
    try {
      f = await lifecycleFixture('empty-restart', withShutter)
      const options = f.options
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('old-empty'), agentOptions: route,
        meta: { cwd: process.cwd() },
        setup: (_ctx, current) => { current.session.append('agent-preset/selected', { agentPreset: 'standard' }) },
      })
      if (withShutter) f.ctx.shutterUI.setEnabled(agent.id, false)
      const history = await lifecyclePrefix(f, agent)
      await f.ctx.sessions.flush(agent.session)
      await f.dispose(); f = undefined

      f = await lifecycleFixture('empty-restored', true, options)
      const restored = (await f.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: route })).agent
      expect((await lifecyclePrefix(f, restored)).slice(0, history.length)).toEqual(history)
      expect(f.ctx.shutter.readAdmissionStatus(restored.session)).toEqual({ kind: 'pending', enabled: true })
      expect(f.ctx.shutterUI.snapshot().admissions).toEqual([{ owner: restored.id, enabled: true }])
      expect(f.ctx.tools.getAll(restored).some(tool => tool.name === 'fetch_block')).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      restored.followup(input()); await restored.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(restored.session)).toEqual({ kind: 'managed' })
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toContain(restored.id)
      expect((await f.ctx.shutter.readOverview(restored.id)).maintenance.mode).toBe('normal')
    } finally { await f?.dispose() }
  })
})
