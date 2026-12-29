import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { lifecycleFixture, lifecyclePrefix } from '../lifecycle-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'
import { readStorageRoot } from '../../src/storage/core/paths.js'
import { shutterSystemPrompt } from '../../src/authored-prompts.js'

const route = { provider: 'startup-test', model: 'fixed' }

it.each([undefined, 999_999, 1_000_000, 1_048_576])(
  'uses the exact DSH context window %s at first input, and preserves the result after reopening',
  async (window) => {
    let f = await lifecycleFixture('context-window')
    try {
      const qualified = window !== undefined && window >= 1_000_000
      vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, model) => ({
        provider, id: model, name: model,
        ...(window === undefined ? {} : { context: { contextWindow: window } }),
      }))
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId('window-boundary'), agentOptions: route,
      })
      agent.followup(maintenanceInput('first context-window input'))
      await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: qualified ? 'managed' : 'ordinary' })
      expect(f.adapter.requests).toHaveLength(1)
      const request = f.adapter.requests[0]!
      expect(request.tools?.some(tool => tool.name === 'fetch_block') ?? false).toBe(qualified)
      const systemTexts = request.messages.filter(message => message.role === 'system').flatMap(message =>
        message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
      expect(systemTexts.includes(shutterSystemPrompt.trim())).toBe(qualified)
      expect((await lifecyclePrefix(f, agent)).some(e => e.type === 'user/message' && e.data.source.kind === 'shutter-block-start')).toBe(qualified)
      expect(f.adapter.maintenanceRequests).toHaveLength(0)
      if (qualified) await f.settleForeground(agent)
      else {
        expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
        expect(f.ctx.shutterUI.snapshot().priceWarnings).toMatchObject([{
          owner: agent.id, message: expect.stringContaining('1,000,000'),
        }])
      }
      const options = f.options
      await f.ctx.sessions.flush(agent.session)
      await f.dispose()
      f = await lifecycleFixture('context-window-reopened', true, options)
      const restored = (await f.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: route })).agent
      restored.followup(maintenanceInput('continue after reopening with a qualified model'))
      await restored.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(restored.session)).toEqual({ kind: qualified ? 'managed' : 'ordinary' })
      expect(f.adapter.requests).toHaveLength(1)
      if (qualified) await f.settleForeground(restored)
      else expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  },
)

it('rejects only the managed request on a small or missing window before maintenance, then accepts a switch back', async () => {
  const f = await lifecycleFixture('context-window-switch')
  try {
    const { agent } = await f.ctx.agents.create({ sessionId: SessionId('window-switch'), agentOptions: route })
    agent.followup(maintenanceInput('evidence '.repeat(8000)))
    await agent.whenIdle()
    await f.settleForeground(agent)
    const before = await f.ctx.shutter.readOverview(agent.id)
    const history = await lifecyclePrefix(f, agent)
    const requests = f.adapter.requests.length
    const failures: unknown[] = []
    const stop = f.ctx.on('agent/error', ({ error }) => { failures.push(error) })
    vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, model) => ({
      provider, id: model, name: model,
      ...(model === 'missing-window' ? {} : { context: { contextWindow: model === 'small-window' ? 999_999 : 1_000_000 } }),
    }))
    f.ctx.shutter.requestRollover(agent.session)
    for (const model of ['small-window', 'missing-window']) {
      agent.model.select({ ...route, model })
      agent.followup(maintenanceInput('must wait for a qualified model'))
      await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(requests)
      expect(f.adapter.maintenanceRequests).toHaveLength(0)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      const after = await f.ctx.shutter.readOverview(agent.id)
      expect(after.maintenance).toEqual(before.maintenance)
      expect(after.statistics).toEqual(before.statistics)
      expect((await lifecyclePrefix(f, agent)).slice(0, history.length)).toEqual(history)
    }
    expect(failures).toHaveLength(2)
    expect(failures.every(error => error instanceof Error && error.message.includes('1,000,000'))).toBe(true)
    agent.model.select(route)
    agent.followup(maintenanceInput('qualified again'))
    await agent.whenIdle()
    await f.settleForeground(agent)
    expect(f.adapter.requests.length).toBeGreaterThan(requests)
    expect(f.adapter.requests.at(-1)!.model).toBe('fixed')
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('qualified again')
    expect(f.ctx.shutterUI.snapshot().footers.some(value => value.state === 'disabled')).toBe(false)
    stop()
  } finally { vi.restoreAllMocks(); await f.dispose() }
})

it('holds the first driver until the exact model window resolves, without offering Shutter tools early', async () => {
  const f = await lifecycleFixture('context-window-delayed')
  const permit = Promise.withResolvers<void>()
  try {
    const { agent } = await f.ctx.agents.create({ sessionId: SessionId('delayed-window'), agentOptions: route })
    const entered = Promise.withResolvers<void>()
    vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, model) => {
      entered.resolve()
      await permit.promise
      return { provider, id: model, name: model, context: { contextWindow: 999_999 } }
    })
    agent.followup(maintenanceInput('resolve before declarations'))
    await entered.promise
    expect(f.adapter.requests).toHaveLength(0)
    expect(f.ctx.tools.getAll(agent).some(tool => tool.name === 'fetch_block')).toBe(false)
    expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    permit.resolve()
    await agent.whenIdle()
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
  } finally { permit.resolve(); vi.restoreAllMocks(); await f.dispose() }
})
