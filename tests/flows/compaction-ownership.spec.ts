import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { nativeLifecycleFixture, toggleShutter } from '../native-lifecycle-fixture.js'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'

type Host = Awaited<ReturnType<typeof nativeLifecycleFixture>>

async function mount(f: Host) {
  await f.ctx.loader.root.update([
    ...f.ctx.loader.root.data,
    { id: 'native-meter', name: import.meta.resolve('@deepseek-ai/dsh-token-meter') },
    {
      id: 'native',
      name: import.meta.resolve('@deepseek-ai/dsh-compaction-basic'),
      config: { headroomTokens: 1024, maxTokens: 512, auto: true },
    },
  ])
  await f.ctx.loader.await()
}

it('only managed agents override /compact and unloading restores the official handler', async () => {
  const f = await nativeLifecycleFixture('compact-command', true, { hmr: true })
  try {
    await mount(f)
    await f.ctx.loader.root.update([
      ...f.ctx.loader.root.data,
      { id: 'commands', name: import.meta.resolve('@deepseek-ai/dsh-commands') },
      { id: 'compact', name: import.meta.resolve('@deepseek-ai/dsh-command-compact') },
    ])
    await f.ctx.loader.await()
    const commands = f.ctx.get('commands')!
    const create = async (name: string) =>
      (
        await f.ctx.agents.create({
          sessionId: SessionId(name),
          agentOptions: { provider: 'startup-test', model: 'fixed' },
        })
      ).agent
    const managed = await create('compact-managed')
    const ordinary = await create('compact-ordinary')
    f.ctx.shutter.setAdmissionEnabled(ordinary.session, false)
    const native = commands.find(ordinary, 'compact')!
    expect(native.definitionId).toBe('@deepseek-ai/dsh-command-compact')
    const run = async (agent: typeof managed, line = '/compact') =>
      (await commands.execute(agent, line, [], new AbortController().signal))?.result
    for (const agent of [ordinary, managed]) {
      agent.followup(maintenanceInput('evidence '.repeat(8000)))
      await agent.whenIdle()
    }
    await f.settleForeground(managed)
    expect(commands.find(ordinary, 'compact')).toBe(native)
    expect(await run(managed, '/compact now')).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('不接受参数'),
    })
    managed.followup(maintenanceInput('No force after invalid arguments'))
    await managed.whenIdle()
    await f.settleForeground(managed)
    expect(f.adapter.maintenanceRequests).toHaveLength(0)
    const stream = f.adapter.stream.bind(f.adapter)
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      if (request.purpose !== 'compaction' || request.sessionId === managed.id)
        return yield* stream(request)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    expect(await run(ordinary)).toMatchObject({
      kind: 'success',
      text: expect.stringContaining('Compacted'),
    })
    ordinary.followup(maintenanceInput('Ordinary chat continues'))
    await ordinary.whenIdle()
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain(summary)
    expect(await run(managed)).toMatchObject({
      kind: 'success',
      text: expect.stringContaining('下次模型请求'),
    })
    expect(managed.session.snapshotEvents().some((e) => e.type.startsWith('compaction/'))).toBe(
      false,
    )
    expect(f.adapter.maintenanceRequests).toHaveLength(0)
    await toggleShutter(f, false)
    // The Loader may recreate the official command when its backend restarts.
    expect(commands.find(managed, 'compact')?.definitionId).toBe(native.definitionId)
    expect(await run(managed, '/compact now')).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('Usage:'),
    })
    await toggleShutter(f, true)
    expect(await run(managed, '/compact now')).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('不接受参数'),
    })
    expect(commands.find(ordinary, 'compact')?.definitionId).toBe(native.definitionId)
    managed.followup(maintenanceInput('Reload cannot retain a transient intent'))
    await managed.whenIdle()
    await f.settleForeground(managed)
    expect(f.adapter.maintenanceRequests).toHaveLength(0)
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('Reload cannot retain')
  } finally {
    await f.dispose()
  }
})

// Make the first turn large enough to summarize and the second large enough
// to cross the native pressure threshold. Neither reaches Shutter's 64K trigger.
const inputs = ['anchor '.repeat(2500), 'evidence '.repeat(8000), 'third', 'fourth', 'fifth']
const summary = 'Native checkpoint for the earlier exchange.'

async function conversation(f: Host, managed: boolean, afterUnload = false) {
  const sessionId = SessionId(managed ? 'managed-pressure' : afterUnload ? 'unloaded' : 'native-pressure')
  const handle = await f.ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'startup-test', model: 'fixed' },
  })
  const { agent } = handle
  try {
    if (!managed && !afterUnload) f.ctx.shutter.setAdmissionEnabled(agent.session, false)
    for (const text of inputs) {
      const offset = f.adapter.requests.length
      agent.followup(maintenanceInput(text))
      await agent.whenIdle()
      const sent = f.adapter.requests.slice(offset)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.sessionId).toBe(sessionId)
      expect(JSON.stringify(sent[0]!.messages)).toContain(text.trim())
      if (managed) {
        const view = await f.settleForeground(agent)
        expect(view.acceptedRawEnd).toBe(agent.session.seq)
      }
    }
    const events = await lifecyclePrefix(f, agent)
    const last = JSON.stringify(f.adapter.requests.at(-1)!.messages)
    if (managed) {
      expect(events.some((e) => e.type === 'compaction/start')).toBe(false)
      expect(last).toContain('shutter-block-start')
      expect(last).toContain('shutter-block-end')
      expect(last).toContain('anchor anchor')
      expect(last).not.toContain(summary)
    } else {
      expect(events.some((e) => e.type === 'compaction/summary')).toBe(true)
      expect(last).toContain(summary)
      expect(last).not.toContain('anchor anchor')
    }
  } finally {
    await handle.dispose()
  }
}

it.for(['before', 'after'] as const)(
  'keeps block boundaries under pressure when Loader mounts native compaction %s Shutter and restores it on unload',
  async (order) => {
    const f = await nativeLifecycleFixture('compaction-ownership', true, { hmr: true })
    try {
      if (order === 'before') await toggleShutter(f, false)
      await mount(f)
      if (order === 'before') await toggleShutter(f, true)
      vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, id) => ({
        provider,
        id,
        name: id,
        context: { contextWindow: 8192 },
        defaultMaxTokens: 128,
      }))
      const stream = f.adapter.stream.bind(f.adapter)
      let calls = 0
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        if (request.purpose !== 'compaction') return yield* stream(request)
        calls++
        yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      await conversation(f, true)
      expect(calls).toBe(0)
      await conversation(f, false)
      expect(calls).toBeGreaterThan(0)
      const prior = calls
      await toggleShutter(f, false)
      await conversation(f, false, true)
      expect(calls).toBeGreaterThan(prior)
    } finally {
      await f.dispose()
    }
  },
)
