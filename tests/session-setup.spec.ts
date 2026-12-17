import { setImmediate } from 'node:timers/promises'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { shutterSystemPrompt } from '../src/authored-prompts.js'

const route = { provider: 'startup-test', model: 'fixed' }
const managementTools = ['fetch_block', 'search_block']

/** Test input only; the real inbox triggers automatic admission and durable delivery. */
function input() {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello after setup' }] })
}

/** Real setup writes remain authoritative DSH log facts, never Shutter facts. */
function configure(agent: Agent): void {
  agent.model.select({ ...route, model: 'before-setup' })
  agent.model.select(route)
}

describe('DSH setup before Shutter history initialization', () => {
  it('keeps an already committed setup message ordinary even with a queued followup', async () => {
    const f = await lifecycleFixture('setup-direct')
    try {
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId('setup-direct'), agentOptions: route,
        setup: (_ctx, agent) => {
          agent.session.append('user/message', input(), { surfaceOp: 'append' })
          agent.followup(input())
        },
      })
      await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.adapter.requests[0]!.messages.filter(m => m.role === 'user')).toHaveLength(2)
    } finally { await f.dispose() }
  })

  it.each([
    { asynchronous: false, priced: true }, { asynchronous: true, priced: true },
    { asynchronous: false, priced: false }, { asynchronous: true, priced: false },
  ])('automatically admits the selected model after setup: %j', async ({ asynchronous, priced }) => {
    const f = await lifecycleFixture('setup-selection')
    try {
      let prefix: readonly SessionEvent[] = []
      const rejected: Promise<unknown>[] = []
      const setup = (agent: Agent): void => {
        configure(agent)
        if (!priced) agent.model.select({ ...route, model: 'encrypted-cot' })
        expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toBeUndefined()
        expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
        rejected.push(expect(f.ctx.shutter.readOverview(agent.id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' }))
        prefix = [...f.events]
      }
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId(`setup-admission-${asynchronous}-${priced}`),
        setup: (_ctx, agent) => asynchronous ? setImmediate().then(() => setup(agent)) : setup(agent),
      })
      await Promise.all(rejected)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      expect(f.ctx.shutterUI.snapshot().footers).toMatchObject([{ state: 'waiting', statistics: null }])
      expect((await lifecyclePrefix(f, agent)).slice(0, prefix.length)).toEqual(prefix)
      expect(f.ctx.tools.getAll(agent).some(tool => managementTools.includes(tool.name))).toBe(false)
      agent.followup(input())
      await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      const request = f.adapter.requests[0]!
      expect(request.tools?.some(tool => managementTools.includes(tool.name)) ?? false).toBe(priced)
      expect(request.messages.filter(message => message.role === 'system').flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])).includes(shutterSystemPrompt.trim())).toBe(priced)
      expect(f.events.some(event => event.type === 'user/message'
        && event.data.source.kind === 'shutter-block-start')).toBe(priced)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: priced ? 'managed' : 'ordinary' })
      expect((await lifecyclePrefix(f, agent)).slice(0, prefix.length)).toEqual(prefix)
      if (!priced) expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it.each([true, false])('restores ownership and immutable history after setup, priced=%s', async priced => {
    let f: Awaited<ReturnType<typeof lifecycleFixture>> | undefined
    try {
      f = await lifecycleFixture('setup-resume')
      const options = f.options
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId(`setup-resume-${priced}`), setup: (_ctx, agent) => {
        configure(agent)
        if (!priced) agent.model.select({ ...route, model: 'encrypted-cot' })
      } })
      agent.followup(input()); await agent.whenIdle()
      const prefix = await lifecyclePrefix(f, agent)
      const history = priced ? (await f.ctx.shutter.readOverview(agent.id)).foregroundHistory : undefined
      await f.ctx.sessions.flush(agent.session)
      await f.dispose(); f = undefined
      f = await lifecycleFixture('setup-restored', true, options)
      const restored = (await f.ctx.agents.resume({ resumeSessionId: agent.id, setup: (_ctx, agent) => configure(agent) })).agent
      expect(f.ctx.shutter.readAdmissionStatus(restored.session)).toEqual({ kind: priced ? 'managed' : 'ordinary' })
      expect((await lifecyclePrefix(f, restored)).slice(0, prefix.length)).toEqual(prefix)
      if (priced) expect((await f.ctx.shutter.readOverview(restored.id)).foregroundHistory).toEqual(history)
      restored.followup(input()); await restored.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.adapter.requests[0]!.tools?.some(tool => managementTools.includes(tool.name)) ?? false).toBe(priced)
      expect((await lifecyclePrefix(f, restored)).filter(event => event.type === 'user/message'
        && event.data.source.kind === 'shutter-block-start')).toHaveLength(priced ? 1 : 0)
      if (!priced) expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f?.dispose() }
  })

  it('admits input queued during setup before publishing the agent to later creation listeners', async () => {
    const f = await lifecycleFixture('setup-queued-input')
    let announced: ReturnType<typeof f.ctx.shutter.readAdmissionStatus>, requestsAtAnnouncement: number | undefined
    try {
      f.ctx.on('agent/created', ({ agent }) => {
        // Keep the original hard requirement below, after observing the real first wire:
        // an early assertion here would abort SDK creation and hide missing tools/prompt.
        announced = f.ctx.shutter.readAdmissionStatus(agent.session)
        requestsAtAnnouncement = f.adapter.requests.length
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('setup-queued-input'), setup: async (_ctx, agent) => {
        configure(agent)
        agent.followup(input())
        await setImmediate()
        expect(f.adapter.requests).toEqual([])
      } })
      await agent.whenIdle()
      const overview = await f.ctx.shutter.readOverview(agent.id)
      await writeFile(join(f.directory, 'setup-input-announcement.json'), JSON.stringify({ announced, requestsAtAnnouncement,
        overview, events: f.events, requests: f.adapter.requests.map(({ signal: _signal, ...request }) => request) }, null, 2))
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.adapter.requests[0]!.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(managementTools))
      expect(f.adapter.requests[0]!.messages.filter(message => message.role === 'system').flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))).toContain(shutterSystemPrompt.trim())
      expect(announced).toEqual({ kind: 'managed' }); expect(requestsAtAnnouncement).toBe(0)
      expect(f.events.filter(event => event.type === 'user/message'
        && event.data.source.kind === 'shutter-block-start')).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('bypasses an unpriced model chosen with an input during setup', async () => {
    const f = await lifecycleFixture('setup-queued-unpriced')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('setup-unpriced'), setup: (_ctx, agent) => {
        configure(agent)
        agent.model.select({ ...route, model: 'encrypted-cot' })
        agent.followup(input())
      } })
      await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ctx.shutterUI.snapshot().priceWarnings).toHaveLength(1)
      expect(f.ctx.tools.getAll(agent).some(tool => managementTools.includes(tool.name))).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it.each(['failure', 'cancellation'] as const)('rolls back setup %s without admitting or generating', async outcome => {
    const f = await lifecycleFixture('setup-rollback')
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const controller = new AbortController(), cause = new Error(`setup ${outcome}`)
    const id = SessionId(`setup-${outcome}`)
    const disposed=Promise.withResolvers<void>(),setupDone=Promise.withResolvers<void>()
    f.ctx.on('session/disposed',session=>{if(session.id===id)disposed.resolve()})
    try {
      const creation = f.ctx.agents.create({ sessionId: id, signal: controller.signal,
        setup: async (_ctx, agent) => {
        try {
        configure(agent)
        agent.followup(input())
        entered.resolve()
        await release.promise
        if (outcome === 'failure') throw cause
        } finally {setupDone.resolve()}
      } })
      const rejection = expect(creation).rejects.toBe(cause)
      await entered.promise
      if (outcome === 'cancellation') controller.abort(cause)
      else release.resolve()
      await rejection
      // Caller cancellation is not completion of the original setup or cleanup.
      release.resolve()
      await setupDone.promise;await disposed.promise
      expect(f.ctx.agents.get(id)).toBeUndefined()
      expect(f.ctx.sessions.get(id)).toBeUndefined()
      expect(f.adapter.requests).toEqual([])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { release.resolve(); await f.dispose() }
  })

  it('connects model selection appended while replay is in progress', async () => {
    const f = await lifecycleFixture('setup-read-selection')
    try {
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      const observe = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...input) => {
        const handle = await open(...input), read = handle.read.bind(handle)
        handle.read = async (...range) => {
          const result = await read(...range)
          f.ctx.sessions.get(input[0])!.append('model/selection', { ...route, model: 'selected-during-replay' })
          return result
        }
        return handle
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('setup-replay-race'), setup: (_ctx, agent) => configure(agent) })
      expect(agent.model.current()?.model).toBe('selected-during-replay')
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
      expect(f.adapter.requests).toEqual([])
      expect(observe).toHaveBeenCalledTimes(1)
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })
})
