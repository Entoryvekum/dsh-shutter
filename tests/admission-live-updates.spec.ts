import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import type { AdmissionStatus } from '../src/runtime/startup.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { createUIRemoteClient } from './ui-remote-client-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }

/** Observe the real state publisher before waiting for a frame. A missing notification
 * fails a finite assertion; it never leaves the test waiting for a timeout or a fake wake. */
async function fixture(name: string) {
  const host = await lifecycleFixture(name, true, { uiTransport: true })
  const notices: { session: Session; state: AdmissionStatus | undefined }[] = []
  const stop = host.ctx.on('shutter/maintenance-state-changed', session => {
    notices.push({ session, state: host.ctx.shutter.readAdmissionStatus(session) })
  })
  const client = await createUIRemoteClient(host.ctx)
  const stream = client.remote.$stream({ name: 'admission-live', open: signal => client.remote.shutterUI.watch(signal), ended: () => new Error('Admission stream ended') })
  const iterator = stream[Symbol.asyncIterator]()
  return { host, client, stream, iterator, notices,
    async close() { try { await stream.dispose(); await client.fiber.dispose() } finally { stop(); await host.dispose() } },
  }
}

it('publishes newly eligible empty sessions and same-id reopen to an already connected Remote subscriber', async () => {
  const f = await fixture('admission-new-live')
  try {
    const initial = await f.iterator.next()
    expect(initial.value!.value.admissions).toEqual([]); initial.value!.accept()
    let handle = await f.host.ctx.agents.create({ sessionId: SessionId('live-new-empty'), agentOptions: route })
    expect(f.notices.filter(notice => notice.session === handle.agent.session).map(notice => notice.state))
      .toContainEqual({ kind: 'pending', enabled: true })
    const created = await f.iterator.next()
    expect(created.value!.value.admissions).toEqual([{ owner: handle.agent.id, enabled: true }]); created.value!.accept()
    const changed = await f.client.remote.shutterUI.setEnabled(handle.agent.id, false)
    expect(changed.ok).toBe(true)
    expect(f.notices.at(-1)).toEqual({ session: handle.agent.session, state: { kind: 'pending', enabled: false } })
    const disabled = await f.iterator.next()
    expect(disabled.value!.value.admissions).toEqual([{ owner: handle.agent.id, enabled: false }]); disabled.value!.accept()
    const previous = handle.agent.session
    await f.host.ctx.sessions.flush(previous); await handle.dispose()
    const removed = await f.iterator.next()
    expect(removed.value!.value.admissions).toEqual([]); removed.value!.accept()
    handle = await f.host.ctx.agents.resume({ resumeSessionId: previous.id, agentOptions: route })
    expect(handle.agent.session).not.toBe(previous)
    expect(f.notices.filter(notice => notice.session === handle.agent.session).map(notice => notice.state))
      .toContainEqual({ kind: 'pending', enabled: false })
    const restored = await f.iterator.next()
    expect(restored.value!.value.admissions).toEqual([{ owner: handle.agent.id, enabled: false }]); restored.value!.accept()
    expect(await readStorageRoot(f.host.storageRoot)).toBeUndefined()
    expect(f.host.adapter.requests).toEqual([])
  } finally { await f.close() }
})

it('publishes explicit Remote choices and direct assignments without requiring a reconnect, input or SQL', async () => {
  const f = await fixture('admission-choice-live')
  try {
    const a = (await f.host.ctx.agents.create({ sessionId: SessionId('live-choice-a'), agentOptions: route })).agent
    const b = (await f.host.ctx.agents.create({ sessionId: SessionId('live-choice-b'), agentOptions: route })).agent
    const initial = await f.iterator.next(); initial.value!.accept()
    const history = await lifecyclePrefix(f.host, a)
    for (const enabled of [false, true, false]) {
      const result = await f.client.remote.shutterUI.setEnabled(a.id, enabled)
      expect(result.ok).toBe(true)
      expect(f.notices.at(-1)).toEqual({ session: a.session, state: { kind: 'pending', enabled } })
      const change = await f.iterator.next()
      expect(change.value!.value.admissions).toEqual([{ owner: a.id, enabled }, { owner: b.id, enabled: true }]); change.value!.accept()
      const count = f.notices.length
      expect((await f.client.remote.shutterUI.setEnabled(a.id, enabled)).ok).toBe(true)
      expect(f.notices).toHaveLength(count)
    }
    f.host.ctx.shutter.setAdmissionEnabled(a.session, true)
    expect(f.notices.at(-1)).toEqual({ session: a.session, state: { kind: 'pending', enabled: true } })
    const direct = await f.iterator.next()
    expect(direct.value!.value.admissions).toEqual([{ owner: a.id, enabled: true }, { owner: b.id, enabled: true }]); direct.value!.accept()
    expect(await lifecyclePrefix(f.host, a)).toEqual(history)
    expect(await readStorageRoot(f.host.storageRoot)).toBeUndefined()
    expect(f.host.adapter.requests).toEqual([])
  } finally { await f.close() }
})

it.for([true, false])('publishes first-input locking immediately for enabled=%s before any managed initialization can finish', async enabled => {
  const f = await fixture('admission-lock-live'), entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  let read: { mockRestore(): void } | undefined
  try {
    const agent = (await f.host.ctx.agents.create({ sessionId: SessionId('live-lock'), agentOptions: route })).agent
    if (!enabled) f.host.ctx.shutter.setAdmissionEnabled(agent.session, false)
    const initial = await f.iterator.next(); initial.value!.accept()
    if (enabled) {
      const open = f.host.ctx.sessionPersistence.open.bind(f.host.ctx.sessionPersistence)
      read = vi.spyOn(f.host.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), actualRead = handle.read.bind(handle)
        handle.read = async (...range) => { const result = await actualRead(...range); entered.resolve(); await permit.promise; return result }
        return handle
      })
    }
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'First actual input locks admission' }] }))
    expect(f.notices.at(-1)).toEqual({ session: agent.session, state: { kind: enabled ? 'enrolling' : 'ordinary' } })
    const locked = await f.iterator.next()
    expect(locked.value!.value.admissions).toEqual([])
    expect(locked.value!.value.footers).toContainEqual(expect.objectContaining({ owner: agent.id, state: enabled ? 'enrolling' : 'unavailable' })); locked.value!.accept()
    expect(() => f.host.ctx.shutter.setAdmissionEnabled(agent.session, !enabled)).toThrow('Only an empty pending occurrence')
    if (enabled) { await entered.promise; expect(await readStorageRoot(f.host.storageRoot)).toBeUndefined() }
    permit.resolve(); await agent.whenIdle()
    if (enabled) {
      await f.host.settleForeground(agent)
      const published = await f.iterator.next()
      expect(published.value!.value.admissions).toEqual([])
      expect(published.value!.value.publishedSessionIds).toContain(agent.id); published.value!.accept()
    }
    expect(f.host.adapter.requests).toHaveLength(1)
  } finally { permit.resolve(); read?.mockRestore(); await f.close() }
})
