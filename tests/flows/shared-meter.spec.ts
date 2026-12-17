import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { it, expect, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { nativeLifecycleFixture, toggleShutter } from '../native-lifecycle-fixture.js'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'
import { waitForExecution } from '../../src/runtime/execution.js'

type Host = Awaited<ReturnType<typeof nativeLifecycleFixture>>
const route = { provider: 'startup-test', model: 'fixed' }

function shared(f: Host) {
  const meters = f.nativeOwners.filter((event) => event.kind === 'meter')
  const meter = meters.at(-1)!.owner
  const child: ChildProcessWithoutNullStreams = Reflect.get(meter, 'child')
  return { meters, meter, child }
}
async function create(f: Host, name: string) {
  const { agent } = await f.ctx.agents.create({ sessionId: SessionId(name), agentOptions: route })
  return agent
}
async function send(agent: Agent, text: string) {
  agent.followup(maintenanceInput(text))
  await agent.whenIdle()
}
async function managed(f: Host, agent: Agent, text: string) {
  const offset = f.adapter.requests.length
  await send(agent, text)
  const after = await f.settleForeground(agent)
  expect(f.adapter.requests.slice(offset)).toHaveLength(1)
  const sent = f.adapter.requests[offset]!
  expect(sent.sessionId).toBe(agent.id)
  expect(JSON.stringify(sent.messages)).toContain(text)
  expect(after.acceptedRawEnd).toBe(agent.session.seq)
  expect(after.local.purposes.foreground.status).toBe('known')
  expect(after.counts).toContainEqual(
    expect.objectContaining({ purpose: 'foreground', openCalls: 0, localIncompleteCalls: 0 }),
  )
  return after
}

async function warm(f: Host) {
  const a = await create(f, 'meter-first'),
    b = await create(f, 'meter-second')
  await managed(f, a, 'private first input')
  await managed(f, b, 'private second input')
  expect(shared(f).meters).toHaveLength(1)
  return { a, b }
}

it('drains a rejected native input while a cancelled and a healthy Agent share the queue', async () => {
  const f = await nativeLifecycleFixture('meter-input')
  try {
    const { a, b } = await warm(f)
    const { meter, child } = shared(f)
    const range = vi.spyOn(meter, 'countRange')
    const writes = vi.spyOn(child.stdin, 'write')
    // DSH refuses duplicate IDs itself. Exercise the real Rust rejection
    // separately on the very same instance that serves both DSH sessions.
    const tool = {
      type: 'tool-call' as const,
      id: ToolCallId('duplicate'),
      name: 'read',
      arguments: '{}',
    }
    const bad = createAssistantMessage({
      source: { ...route, replayState: {} },
      content: [tool, tool],
    })
    child.stdout.pause()
    try {
      const rejected = meter.countRequest({ messages: [bad], tools: [] })
      const failure = rejected.catch((cause: unknown) => cause)
      await vi.waitFor(() => expect(child.stdout.readableLength).toBeGreaterThan(0), {
        timeout: 10000,
      })
      a.followup(maintenanceInput('first waits for the shared meter'))
      await vi.waitFor(() => expect(range).toHaveBeenCalledTimes(1), { timeout: 10000 })
      b.followup(maintenanceInput('second waits for the shared meter'))
      await vi.waitFor(() => expect(range).toHaveBeenCalledTimes(2), { timeout: 10000 })
      a.cancel({ kind: 'user' })
      expect(writes).toHaveBeenCalledTimes(1)
      expect(f.adapter.requests).toHaveLength(2)
      child.stdout.resume()
      expect(await failure).toMatchObject({
        message: expect.stringMatching(/rejected input: .*duplicate call_id/),
      })
      await rejected.actual
      await Promise.all([a.whenIdle(), b.whenIdle()])
      const state = await f.settleForeground(b)
      expect(state.counts).toContainEqual(
        expect.objectContaining({ purpose: 'foreground', calls: 2, localIncompleteCalls: 0 }),
      )
      expect(f.adapter.requests.slice(2).map((req) => req.sessionId)).toEqual([b.id])
      expect(JSON.stringify(f.adapter.requests[2]!.messages)).not.toContain('private first input')
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
    } finally {
      child.stdout.resume()
      range.mockRestore()
      writes.mockRestore()
    }
    await managed(f, a, 'first after cancellation')
    await managed(f, b, 'second after rejection')
    expect(shared(f).child).toBe(child)
    expect(shared(f).meters).toHaveLength(1)
  } finally {
    await f.dispose()
  }
})

it.runIf(process.platform === 'linux')(
  'reports an actual meter crash to both active and queued callers, preserves ordinary chat and recovers on plugin reload',
  async () => {
    const f = await nativeLifecycleFixture('meter-crash', true, { hmr: true })
    try {
      const { a, b } = await warm(f)
      const ordinary = await create(f, 'meter-ordinary')
      f.ctx.shutter.setAdmissionEnabled(ordinary.session, false)
      await send(ordinary, 'outside managed accounting')
      expect(f.ctx.shutter.readAdmissionStatus(ordinary.session)?.kind).toBe('ordinary')
      const before = await Promise.all([a, b].map((agent) => f.ctx.shutter.readOverview(agent.id)))
      const { child, meter } = shared(f)
      const range = vi.spyOn(meter, 'countRange')
      const writes = vi.spyOn(child.stdin, 'write')
      const exit = once(child, 'close')
      const offset = f.adapter.requests.length
      try {
        // Stop only this fixture's private child. Confirm the kernel has
        // suspended it before issuing either job, so no response can race us.
        expect(child.kill('SIGSTOP')).toBe(true)
        await vi.waitFor(
          async () =>
            expect(await readFile('/proc/' + child.pid + '/status', 'utf8')).toMatch(
              /^State:\s+T/m,
            ),
          { timeout: 10000 },
        )
        a.followup(maintenanceInput('first at process exit'))
        await vi.waitFor(() => expect(range).toHaveBeenCalledTimes(1), { timeout: 10000 })
        b.followup(maintenanceInput('second at process exit'))
        await vi.waitFor(() => expect(range).toHaveBeenCalledTimes(2), { timeout: 10000 })
        expect(writes).toHaveBeenCalledTimes(1)
        expect(child.kill('SIGKILL')).toBe(true)
        expect(await waitForExecution(exit, AbortSignal.timeout(10000))).toEqual([null, 'SIGKILL'])
        await Promise.all([a.whenIdle(), b.whenIdle()])
        expect(writes).toHaveBeenCalledTimes(1)
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGCONT')
        range.mockRestore()
        writes.mockRestore()
      }
      expect(f.adapter.requests).toHaveLength(offset)
      for (const agent of [a, b]) {
        const status = f.ctx.shutterUI.snapshot().footers.find((row) => row.owner === agent.id)
        expect(status).toMatchObject({
          state: 'disabled',
          message: expect.stringContaining('context meter exited'),
        })
      }
      await send(ordinary, 'still working after the crash')
      expect(f.adapter.requests.slice(offset).map((r) => r.sessionId)).toEqual([ordinary.id])
      expect(shared(f).meters).toHaveLength(1)
      const prefixes = await Promise.all([a, b].map((agent) => lifecyclePrefix(f, agent)))
      await toggleShutter(f, false)
      await toggleShutter(f, true)
      expect(shared(f).meters).toHaveLength(2)
      expect(shared(f).child).not.toBe(child)
      expect(f.adapter.requests).toHaveLength(offset + 1)
      for (const [i, agent] of [a, b].entries()) {
        const restored = await f.ctx.shutter.readOverview(agent.id)
        expect(restored.local).toEqual(before[i]!.local)
        expect(restored.provider).toEqual(before[i]!.provider)
        expect(restored.counts).toEqual(before[i]!.counts)
        await managed(f, agent, 'reloaded ' + agent.id)
        await managed(f, agent, 'normal continuation ' + agent.id)
        expect((await lifecyclePrefix(f, agent)).slice(0, prefixes[i]!.length)).toEqual(prefixes[i])
      }
    } finally {
      await f.dispose()
    }
  },
  60000,
)
