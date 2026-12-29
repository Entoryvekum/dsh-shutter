import { access, rename } from 'node:fs/promises'
import { readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { expect, it, vi } from 'vitest'
import { buildForkSeed, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { ownerPeer } from '../gateway-fixture.js'
import { createUIRemoteClient } from '../ui-remote-client-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'
import { webHost, route } from './workspace-host.js'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '../tool-fixture.js'
async function installSubagents(f: Awaited<ReturnType<typeof webHost>>) {
  const extras = ['working-directory', 'subagent', 'subagent-fork-in-process', 'tool-subagent']
  const config: Record<string, unknown> = {
    'working-directory': { defaultDirectory: f.directory },
    'tool-subagent': { provider: 'fork', toolName: 'subagent_fork' },
  }
  await f.ctx.loader.root.update([
    ...f.ctx.loader.root.data,
    ...extras.map((id) => ({
      id,
      name: import.meta.resolve('@deepseek-ai/dsh-' + id),
      config: config[id] ?? {},
    })),
  ])
  await f.ctx.loader.await()
}
it.each([
  [true, 1],
  [true, 2],
  [false, 1],
  [false, 2],
] as const)('tool fork managed=%s step=%s', async (managed, step) => {
  const f = await webHost()
  try {
    await installSubagents(f)
    f.ctx.tools.register(
      defineContentToolFixture({
        name: 'simple_echo',
        description: 'echo',
        parameters: {},
        async execute() {
          return [{ type: 'text', text: 'echo result' }]
        },
      }),
    )
    const starts: string[] = [],
      admissions: unknown[] = []
    f.ctx.on('agent/request', async ({ agent }, next) => {
      if (agent.session.header.origin === 'subagent')
        admissions.push(f.ctx.shutter.readAdmissionStatus(agent.session)?.kind)
      return next()
    })
    f.ctx.on('subagent/start', (s) => {
      starts.push(s.id)
    })
    const client = await createUIRemoteClient(f.ctx)
    try {
      const { sessionId } = (await f.ctx.typertGateway.invoke({
        namespace: 'session',
        method: 'create',
        peer: ownerPeer(f.ctx),
        args: { request: { cwd: f.directory } },
      })) as { sessionId: string }
      const a = f.ctx.agents.get(SessionId(sessionId))!
      expect((await client.remote.shutterUI.setEnabled(a.id, managed)).ok).toBe(true)
      const stream = f.adapter.stream.bind(f.adapter)
      let sent = false,
        calls = 0
      vi.spyOn(f.adapter, 'stream').mockImplementation(
        async function* (request): AsyncGenerator<StreamChunk> {
          calls++
          if (step === 2 && calls === 1) {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: ToolCallId('echo'),
                name: 'simple_echo',
                arguments: '{}',
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (sent) {
            yield* stream(request)
            return
          }
          sent = true
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('fork1'),
              name: 'subagent_fork',
              arguments: JSON.stringify({ description: 'read the code', prompt: 'reply ok' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        },
      )
      a.followup(maintenanceInput('delegate now'))
      await a.whenIdle()
      await f.ctx.subagents.waitForTreeWork(a)
      await a.whenIdle()
      const events = await lifecyclePrefix(f, a)
      const results = events.filter(
        (e) => e.type.includes('tool') && JSON.stringify(e).includes('fork1'),
      )
      const children = (await f.ctx.sessionPersistence.list()).filter(
        (e) => e.header.parentSession === a.id,
      )
      expect(results.length).toBeGreaterThan(0)
      expect(children).toHaveLength(1)
      const id = children[0]!.header.id
      expect(starts, JSON.stringify(results).slice(-500)).toEqual([id])
      expect(admissions).toEqual([managed ? 'managed' : 'ordinary'])
      expect(events.some((e) => e.type === 'subagent/catalog' && e.data.childId === id)).toBe(true)
      const child = await f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
      try {
        expect(f.ctx.shutter.readAdmissionStatus(child.agent.session)?.kind).toBe(
          managed ? 'managed' : 'ordinary',
        )
        const before = await lifecyclePrefix(f, child.agent)
        const C = child.agent.session.inheritedEventCount
        expect(before.slice(0, C)).toEqual(events.slice(0, C))
        expect(before[C]?.type).toBe('session/end-seed')
        const startsAt = before.filter(
          (e) => e.type === 'user/message' && e.data.source.kind === 'shutter-block-start',
        )
        expect(startsAt).toHaveLength(managed ? 1 : 0)
        if (managed) expect(startsAt[0]!.seq < C).toBe(step === 2)
        if (managed) {
          const overview = await f.ctx.shutter.readOverview(id)
          expect(overview.counts.find((c) => c.purpose === 'foreground')?.calls).toBe(step)
        }
        const prior = calls
        child.agent.followup(maintenanceInput('child continuation'))
        await child.agent.whenIdle()
        expect(calls).toBeGreaterThan(prior)
        expect(await lifecyclePrefix(f, a)).toEqual(events)
      } finally {
        await child.dispose()
      }
    } finally {
      await client.fiber.dispose()
    }
  } finally {
    await f.dispose()
  }
})

it('recovers a seeded child interrupted before Shutter startup, but refuses loss of an active child database', async () => {
  const f = await webHost()
  try {
    await installSubagents(f)
    const parent = await f.ctx.agents.create({
      sessionId: SessionId('interrupted-parent'),
      agentOptions: route,
      meta: { cwd: f.directory },
    })
    parent.agent.followup(maintenanceInput('original inherited task'))
    await parent.agent.whenIdle()
    await f.settleForeground(parent.agent)
    const events = await lifecyclePrefix(f, parent.agent)
    const childId = SessionId('interrupted-child')
    const interrupt = f.ctx.on(
      'agent/created',
      async ({ agent }) => {
        if (agent.id === childId) throw new Error('Interrupt after DSH seed')
      },
      { prepend: true },
    )
    await expect(
      f.ctx.subagents.startActivation({
        parent: parent.agent,
        childId,
        provider: 'fork',
        delivery: 'caller',
        signal: new AbortController().signal,
        label: 'resume after crash',
        prompt: [{ type: 'text', text: 'not delivered' }],
      }),
    ).rejects.toThrow('Interrupt after DSH seed')
    interrupt()
    expect(f.ctx.agents.get(childId)).toBeUndefined()
    expect(await f.ctx.sessionPersistence.stat(childId)).toBeDefined()
    parent.agent.followup(maintenanceInput('parent-only later input'))
    await parent.agent.whenIdle()
    await f.settleForeground(parent.agent)
    await parent.dispose()
    const child = await f.ctx.agents.resume({ resumeSessionId: childId, agentOptions: route })
    try {
      expect(f.ctx.shutter.readAdmissionStatus(child.agent.session)?.kind).toBe('managed')
      expect((await lifecyclePrefix(f, child.agent)).slice(0, events.length)).toEqual(events)
      child.agent.followup(maintenanceInput('first real child task'))
      await child.agent.whenIdle()
      await f.settleForeground(child.agent)
      const request = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(request).toContain('first real child task')
      expect(request).not.toContain('parent-only later input')
    } finally {
      await child.dispose()
    }
    const paths = sessionPaths((await readStorageRoot(f.options.storageRoot!))!, childId)
    await rename(paths.databasePath, paths.databasePath + '.detached')
    await expect(
      f.ctx.agents.resume({ resumeSessionId: childId, agentOptions: route }),
    ).rejects.toThrow('no initialized target')
    await rename(paths.databasePath + '.detached', paths.databasePath)
    const reopened = await f.ctx.agents.resume({ resumeSessionId: childId, agentOptions: route })
    try {
      expect(f.ctx.shutter.readAdmissionStatus(reopened.agent.session)?.kind).toBe('managed')
    } finally {
      await reopened.dispose()
    }
    // Only the official workspace decides which descendants are deleted.
    const registry = f.ctx.workspaceRegistry
    const parentPaths = sessionPaths(paths.canonicalRoot, parent.agent.id)
    await expect(registry.deleteSession(childId)).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteOriginError',
    })
    await access(paths.databasePath)
    await access(parentPaths.databasePath)
    expect(await registry.deleteSession(parent.agent.id)).toEqual([parent.agent.id, childId])
    await vi.waitFor(
      async () => {
        for (const target of [paths, parentPaths]) {
          await expect(access(target.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
        }
      },
      { timeout: 5000 },
    )
  } finally {
    await f.dispose()
  }
})

it('refuses an altered inherited prefix even with a real parent and a valid child descriptor', async () => {
  const f = await webHost()
  try {
    await installSubagents(f)
    const parent = await f.ctx.agents.create({
      agentOptions: route,
      sessionId: SessionId('verified-parent'),
    })
    try {
      parent.agent.followup(maintenanceInput('immutable original'))
      await parent.agent.whenIdle()
      await f.settleForeground(parent.agent)
      const original = await lifecyclePrefix(f, parent.agent)
      const boundary = original.findLast((e) => e.type === 'assistant/message')!.seq
      const altered = original.map((e) => (e.seq === boundary ? { ...e, time: e.time + 1 } : e))
      const id = SessionId('different-prefix')
      const data = await f.ctx.sessionData.create(
        id,
        { origin: 'subagent', parentSession: parent.agent.id, isSeeded: true, delegationDepth: 1 },
        {
          seed: buildForkSeed(altered, boundary),
          inheritedEventCount: SessionLogOffset(boundary + 1),
        },
      )
      await expect(
        f.ctx.agents.createFromData(data, {
          agentOptions: route,
          async setup(_ctx, child) {
            child.session.append('subagent/descriptor', {
              version: 3,
              mode: 'continuable',
              provider: 'fork',
              label: 'verify',
            })
            child.session.append('model/selection', route)
          },
        }),
      ).rejects.toThrow('inherited prefix does not match')
      const paths = sessionPaths((await readStorageRoot(f.options.storageRoot!))!, id)
      await expect(access(paths.databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await lifecyclePrefix(f, parent.agent)).toEqual(original)
      parent.agent.followup(maintenanceInput('continue independently'))
      await parent.agent.whenIdle()
      await f.settleForeground(parent.agent)
      expect(f.adapter.requests).toHaveLength(2)
    } finally {
      await parent.dispose()
    }
  } finally {
    await f.dispose()
  }
})
