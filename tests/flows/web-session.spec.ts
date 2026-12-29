import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { ownerPeer } from '../gateway-fixture.js'
import { createUIRemoteClient } from '../ui-remote-client-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'

import { webHost, route } from './workspace-host.js'

it.each([false, true])(
  'Fork keeps exactly the selected history and can continue independently (managed=%s)',
  async (enabled) => {
    const f = await webHost()
    try {
      const client = await createUIRemoteClient(f.ctx)
      try {
        const created = (await f.ctx.typertGateway.invoke({
          namespace: 'session',
          method: 'create',
          peer: ownerPeer(f.ctx),
          args: { request: { cwd: f.directory } },
        })) as { sessionId: string }
        const agent = f.ctx.agents.get(SessionId(created.sessionId))!
        expect(await client.remote.shutterUI.setEnabled(agent.id, enabled)).toMatchObject({
          ok: true,
        })
        const workspace = enabled ? await f.ctx.workspaceRegistry.create(f.directory) : undefined
        // The official Workspace API makes attaching an already accounted session idempotent.
        if (workspace !== undefined) await workspace.attachSession(agent.session.id)
        agent.followup(maintenanceInput('first message to inherit'))
        await agent.whenIdle()
        const cut = (await lifecyclePrefix(f, agent)).findLast(
          (event) => event.type === 'assistant/message',
        )!
        agent.followup(maintenanceInput('parent-only later message'))
        await agent.whenIdle()
        if (enabled) await f.settleForeground(agent)
        const original = await lifecyclePrefix(f, agent)
        expect(f.adapter.requests).toHaveLength(2)
        expect(f.ctx.shutter.readAdmissionStatus(agent.session)?.kind).toBe(
          enabled ? 'managed' : 'ordinary',
        )
        let childSessionId: string
        if (enabled) {
          // Chromium checks which message the real client selects and opens. This test
          // exercises the public Remote with a known cut and checks the full stored prefix.
          const result = await client.remote.shutterUI.forkSession(agent.id, cut.seq)
          if (!result.ok) throw result.error
          childSessionId = result.value.sessionId
        } else {
          const result = (await f.ctx.typertGateway.invoke({
            namespace: 'session',
            method: 'fork',
            peer: ownerPeer(f.ctx),
            args: { request: { sessionId: agent.id, atSeq: cut.seq } },
          })) as { sessionId: string }
          childSessionId = result.sessionId
        }
        const child = f.ctx.agents.get(SessionId(childSessionId))!
        expect(child.id).not.toBe(agent.id)
        expect(f.ctx.shutter.readAdmissionStatus(child.session)?.kind).toBe(
          enabled ? 'managed' : 'ordinary',
        )
        if (workspace !== undefined) {
          expect(workspace.sessionIds).toContain(agent.session.id)
          expect(workspace.sessionIds).toContain(child.session.id)
          expect(f.ctx.workspaceRegistry.get(workspace.id)?.sessionIds).toContain(child.session.id)
        }
        expect((await lifecyclePrefix(f, child)).slice(0, cut.seq + 1)).toEqual(
          original.slice(0, cut.seq + 1),
        )
        child.followup(maintenanceInput('continue the child'))
        await child.whenIdle()
        expect(f.adapter.requests).toHaveLength(3)
        const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
        expect(sent).toContain('first message to inherit')
        expect(sent).not.toContain('parent-only later message')
        expect(sent).toContain('continue the child')
        if (enabled) {
          const overview = await f.settleForeground(child)
          expect(overview.counts.find((c) => c.purpose === 'foreground')?.calls).toBe(2)
        }
        expect(await lifecyclePrefix(f, agent)).toEqual(original)
        const childHistory = await lifecyclePrefix(f, child)
        agent.followup(maintenanceInput('parent after the fork'))
        await agent.whenIdle()
        if (enabled) await f.settleForeground(agent)
        expect(f.adapter.requests).toHaveLength(4)
        const parentSent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
        expect(parentSent).toContain('parent-only later message')
        expect(parentSent).toContain('parent after the fork')
        expect(parentSent).not.toContain('continue the child')
        expect(await lifecyclePrefix(f, child)).toEqual(childHistory)
        if (enabled) {
          // The Shutter UI owns the child handle. Unlike a caller-owned SDK
          // handle it must be released for the official delete reservation.
          expect(await f.ctx.workspaceRegistry.deleteSession(child.id)).toEqual([child.id])
          expect(f.ctx.agents.get(child.id)).toBeUndefined()
          expect(await f.ctx.sessionPersistence.stat(child.id)).toBeUndefined()
          expect(await f.ctx.sessionPersistence.stat(agent.id)).toBeDefined()
        }
      } finally {
        await client.fiber.dispose()
      }
    } finally {
      await f.dispose()
    }
  },
)
