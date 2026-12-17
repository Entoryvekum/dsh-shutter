import { expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { MountReader } from './reader-contract.js'
import type { UISnapshot } from '../../src/ui/protocol.js'
import { createUIRemoteClient } from '../ui-remote-client-fixture.js'
import { maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'

type Host = Awaited<ReturnType<typeof fixture>>

async function compactCommand(f: Host) {
  await f.ctx.loader.root.update([
    ...f.ctx.loader.root.data,
    { id: 'commands', name: import.meta.resolve('@deepseek-ai/dsh-commands') },
  ])
  await f.ctx.loader.await()
  const commands = f.ctx.get('commands')!
  return async () =>
    (await commands.execute(f.agent, '/compact', [], new AbortController().signal))?.result
}

it('two /compact commands coalesce into one forced decision, then ordinary scheduling resumes', async () => {
  const f = await fixture({ fixedCost: 1_000_000 })
  try {
    await f.seed()
    await f.settleForeground(f.agent)
    const compact = await compactCommand(f)
    const before = f.trace.slice()
    for (let i = 0; i < 2; i++)
      expect(await compact()).toMatchObject({ kind: 'success', text: expect.stringContaining('下次模型请求') })
    expect(f.trace).toEqual(before)
    expect(f.replacements()).toHaveLength(0)
    await f.generate('apply requested compression')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(before.length)).toEqual(['preparation', 'decision', 'foreground'])
    expect(f.replacements()).toHaveLength(1)
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
    await f.generate('continue after command')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(before.length + 3)).toEqual(['foreground'])
    expect(f.agent.session.snapshotEvents().some(e => e.type.startsWith('compaction/'))).toBe(false)
  } finally {
    await f.dispose()
  }
})

it('a stale retry during a healthy foreground request rejects only the retry', async () => {
  const f = await fixture({ uiTransport: true })
  const client = await createUIRemoteClient(f.ctx)
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  let held = false
  const stop = f.sql.watch({
    beforeSend: async (command) => {
      if (command.kind === 'read-maintenance-mode' && !held) {
        held = true
        entered.resolve()
        await release.promise
      }
    },
  })
  try {
    held = true
    await f.generate('ordinary healthy conversation')
    await f.settleForeground(f.agent)
    held = false
    const retry = client.remote.shutterUI.retry(f.agent.id)
    await entered.promise
    const next = f.generate('concurrent request must still reach the model')
    release.resolve()
    const [response] = await Promise.all([retry, next])
    expect(response.ok).toBe(false)
    expect(f.adapter.requests).toHaveLength(2)
    expect(JSON.stringify(f.adapter.requests[1]?.messages)).toContain('concurrent request')
    expect((await f.settleForeground(f.agent)).maintenance.mode).toBe('normal')
  } finally {
    release.resolve()
    stop()
    try {
      await client.fiber.dispose()
    } finally {
      await f.dispose()
    }
  }
})

// The transport and binding stand in for the browser. Both streams come from the loaded plugin.
async function observe(f: Host, fromSeq = 0) {
  const client = await createUIRemoteClient(f.ctx)
  const modulePath = './browser-reader.ts'
  const { mountReader }: { mountReader: MountReader } = await import(modulePath)
  const reader = await mountReader(client, f.agent.id)
  const update = () => reader.update(f.events.slice(fromSeq))
  update()
  const stop = f.ctx.on('session/event', (session) => {
    if (session === f.agent.session) update()
  })
  const { view } = reader
  const changes: ReturnType<typeof view.getSnapshot>[] = []
  const remove = view.subscribe(() => changes.push(view.getSnapshot()))
  const stream = client.remote.$stream<UISnapshot>({
    name: 'flow',
    open: (signal) => client.remote.shutterUI.watch(signal),
    ended: () => new Error('UI stream ended'),
  })
  let frame: UISnapshot | undefined
  const consuming = (async () => {
    for await (const item of stream) {
      frame = item.value
      view.observe(frame, true)
      item.accept()
    }
  })()
  const footer = () => reader.footer(frame!)
  return {
    remote: client.remote.shutterUI,
    loadEarlier() {
      fromSeq = 0
      update()
    },
    view,
    changes,
    footer,
    frame: () => frame,
    async close() {
      stop()
      remove()
      try {
        await stream.dispose()
        await consuming
        await view.close()
      } finally {
        await client.fiber.dispose()
      }
    },
  }
}

it('registers manual compression through Remote and replaces once at the next real request', async () => {
  const f = await fixture({ uiTransport: true, fixedCost: 1_000_000 })
  let ui: Awaited<ReturnType<typeof observe>> | undefined
  try {
    await f.seed()
    await f.settleForeground(f.agent)
    ui = await observe(f)
    const { remote, footer } = ui
    await vi.waitFor(() => expect(footer().canRequestRollover).toBe(true))
    const before = await f.overview()
    const trace = f.trace.slice()
    const seq = f.agent.session.seq
    for (let click = 0; click < 2; click++) {
      expect(await remote.requestRollover(f.agent.id)).toMatchObject({ ok: true })
    }
    expect(await f.overview()).toEqual(before)
    expect(f.trace).toEqual(trace)
    expect(f.agent.session.seq).toBe(seq)
    await f.generate('compress once')
    await f.settleForeground(f.agent)
    expect(f.trace.slice(trace.length)).toEqual([
      'preparation',
      'decision',
      'foreground',
    ])
    expect(f.replacements()).toHaveLength(1)
    expect((await f.blocks())[0]?.representation).toBe('reduced')
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
    await f.generate('ordinary follow-up')
    expect(f.trace.slice(trace.length + 3)).toEqual(['foreground'])
  } finally {
    try {
      await ui?.close()
    } finally {
      await f.dispose()
    }
  }
})

it('keeps a loaded task and pending detail alive while a real foreground turn extends the event range', async () => {
  const f = await fixture({ uiTransport: true })
  let ui: Awaited<ReturnType<typeof observe>> | undefined
  try {
    await f.seed()
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('make a completed summary available')
    await f.settleForeground(f.agent)
    ui = await observe(f)
    const { view, changes } = ui
    await vi.waitFor(() => expect(view.getSnapshot().summaryTasks).toHaveLength(1))
    const initial = view.getSnapshot()
    changes.length = 0
    const task = initial.summaryTasks[0]!
    const signal = AbortSignal.timeout(10000)
    const pending = view.readDetails(
      { kind: 'summary-task', taskStartActivityId: task.startActivityId },
      signal,
    )
    const [detail] = await Promise.all([pending, f.generate('new foreground activity')])
    expect(detail.calls).toHaveLength(1)
    const settled = await f.settleForeground(f.agent)
    await vi.waitFor(() =>
      expect(view.getSnapshot().overview?.acceptedRawEnd).toBe(settled.acceptedRawEnd),
    )
    expect(view.getSnapshot().rawRange!.toSeq).toBeGreaterThan(initial.rawRange!.toSeq)
    expect(changes.length).toBeGreaterThan(0)
    expect(
      changes.every(
        (c) =>
          c.sourceSignal === initial.sourceSignal &&
          c.subscription.state === 'ready' &&
          c.overview !== null &&
          c.summaryTasks[0]?.startActivityId === task.startActivityId,
      ),
    ).toBe(true)
    expect(initial.sourceSignal?.aborted).toBe(false)
    expect((await view.readStatus(signal)).blocks.blocks[0]?.summary).toBeTruthy()
  } finally {
    try {
      await ui?.close()
    } finally {
      await f.dispose()
    }
  }
})

it.each(['ordinary', 'silenced', 'recover'])(
  'distinguishes a live retry from read-only history: %s',
  async (scenario) => {
    const f = await fixture({ uiTransport: true })
    let ui: Awaited<ReturnType<typeof observe>> | undefined
    try {
      ui = await observe(f)
      const { remote, frame, footer } = ui
      if (scenario === 'ordinary') {
        expect(await remote.setEnabled(f.agent.id, false)).toMatchObject({ ok: true })
        await f.generate('ordinary message')
        expect(await remote.requestRollover(f.agent.id)).toMatchObject({ ok: false })
      } else {
        const compact = await compactCommand(f)
        await f.seed()
        f.setHook(async (_request, kind) => {
          if (kind === 'preparation') throw new LlmError('summary provider failed', 'AUTH')
        })
        f.ctx.shutter.requestRollover(f.agent.session)
        const pending = f.generate('fail during preparation')
        try {
          await vi.waitFor(() => expect(frame()?.errors).toHaveLength(1), { timeout: 5000 })
          const error = frame()!.errors[0]!
          expect(error.message).toContain('summary provider failed')
          expect(await remote.requestRollover(f.agent.id)).toMatchObject({ ok: false })
          expect(await compact()).toMatchObject({ kind: 'error', text: expect.stringContaining('维护错误') })
          expect(error.reference).toMatchObject({
            kind: 'summary',
            taskStartActivityId: (await f.summaries())[0]!.startActivityId,
          })
          expect(await remote.respond(f.agent.id, error.id, 'silence')).toMatchObject({ ok: true })
          expect(await remote.respond(f.agent.id, error.id, 'retry')).toMatchObject({
            ok: false, error: { code: 'gateway/bad-request' },
          })
        } finally {
          if (frame()?.errors.length) f.agent.cancel({ kind: 'user' })
          await pending
        }
        f.setHook(undefined)
        expect((await f.overview()).maintenance.mode).toBe('silenced')
        expect(await remote.requestRollover(f.agent.id)).toMatchObject({ ok: false })
        if (scenario === 'recover') {
          const muted = f.trace.length
          await f.generate('ordinary work while silenced')
          await f.settleForeground(f.agent)
          expect(f.trace.slice(muted)).toEqual(['foreground'])
          const count = f.trace.length
          expect(await remote.retry(f.agent.id)).toMatchObject({ ok: true })
          await vi.waitFor(() => expect(footer().state).toBe('retrying'))
          expect(await compact()).toMatchObject({ kind: 'error', text: expect.stringContaining('恢复') })
          expect(f.trace).toHaveLength(count)
          await f.generate('recover on a real request')
          await f.settleForeground(f.agent)
          await vi.waitFor(() => expect(footer().state).toBe('normal'))
          expect(footer().message).toBeUndefined()
          expect((await f.blocks())[0]?.summary).toBeTruthy()
          await f.generate('first ordinary turn after recovery')
          await f.settleForeground(f.agent)
          expect(f.trace.slice(count)).toEqual(['preparation', 'foreground', 'foreground'])
          expect(await f.decisions()).toHaveLength(0)
          expect(await remote.requestRollover(f.agent.id)).toMatchObject({ ok: true })
          await f.generate('new explicit compression after recovery')
          await f.settleForeground(f.agent)
          expect(f.trace.slice(-2)).toEqual(['decision', 'foreground'])
        }
      }
      await ui.close()
      ui = undefined
      await f.handle.dispose()
      const count = f.trace.length
      ui = await observe(f)
      const offline = ui
      await vi.waitFor(
        () =>
          expect(offline.view.getSnapshot().subscription.state).toBe(
            scenario === 'ordinary' ? 'unavailable' : 'ready',
          ),
        { timeout: 8000 },
      )
      expect(offline.footer()).toMatchObject({
        state:
          scenario === 'ordinary' ? 'unavailable' : scenario === 'recover' ? 'normal' : 'silenced',
        retryable: false,
      })
      if (scenario !== 'ordinary') expect(offline.view.getSnapshot().offline).toBe(true)
      expect(offline.footer().canRequestRollover).not.toBe(true)
      expect(await offline.remote.requestRollover(f.agent.id)).toMatchObject({ ok: false })
      expect(f.trace).toHaveLength(count)
    } finally {
      try {
        await ui?.close()
      } finally {
        await f.dispose()
      }
    }
  },
)

it('reopening waits for an in-flight offline reader to release the same target', async () => {
  const f = await fixture({ uiTransport: true })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const persistence = f.ctx.sessionPersistence
  const open = persistence.open.bind(persistence)
  let opening: { mockRestore(): void } | undefined
  let resuming: ReturnType<typeof f.ctx.agents.resume> | undefined
  try {
    await f.generate('saved before reopening')
    await f.settleForeground(f.agent)
    const id = f.agent.session.id
    await f.handle.dispose()
    // Hold the real persistence read while the offline scope owns its SQL
    // reader and file guard. No timing assumption about SQLite or the UI.
    opening = vi.spyOn(persistence, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      const read = handle.read.bind(handle)
      handle.read = async (...range) => {
        const result = await read(...range)
        entered.resolve()
        await release.promise
        return result
      }
      return handle
    })
    const offline = expect(f.ctx.shutter.readOverview(id)).rejects.toMatchObject({
      code: 'SESSION_SOURCE_NOT_READY',
    })
    await entered.promise
    resuming = f.ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: { provider: 'startup-test', model: 'fixed' },
    })
    await vi.waitFor(() => expect(f.ctx.sessions.get(id)).toBeDefined())
    await expect(f.ctx.shutter.readOverview(id)).rejects.toMatchObject({
      code: 'SESSION_SOURCE_NOT_READY',
    })
    release.resolve()
    await offline
    const { agent } = await resuming
    expect((await f.ctx.shutter.readOverview(id)).sessionId).toBe(id)
    expect(agent.session.id).toBe(id)
    expect(f.trace).toEqual(['foreground'])
  } finally {
    release.resolve()
    opening?.mockRestore()
    try {
      await (await resuming)?.dispose()
    } finally {
      await f.dispose()
    }
  }
})

it('loading earlier conversation history recovers old anchors and pages the same committed blocks and tasks', async () => {
  const f = await fixture({ uiTransport: true })
  let ui: Awaited<ReturnType<typeof observe>> | undefined
  try {
    for (let batch = 1; batch <= 2; batch++) {
      await f.seed()
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('compress batch ' + batch)
      await f.settleForeground(f.agent)
    }
    const summaries = await f.summaries()
    const decisions = await f.decisions()
    expect(summaries).toHaveLength(2)
    expect(decisions).toHaveLength(2)
    const before = f.trace.slice()
    const start = summaries[1]!.anchor.seq
    ui = await observe(f, start)
    const { view, remote } = ui
    await vi.waitFor(() => expect(view.getSnapshot().summaryTasks).toEqual([summaries[1]]))
    const reader = view.getSnapshot().sourceSignal
    expect(reader).toBeDefined()
    ui.loadEarlier()
    await vi.waitFor(() => {
      const state = view.getSnapshot()
      expect(state.summaryTasks).toHaveLength(2)
      expect(state.decisionTasks).toHaveLength(2)
      expect(state.summaryTasks).toEqual(expect.arrayContaining([...summaries]))
      expect(state.decisionTasks).toEqual(expect.arrayContaining([...decisions]))
      expect(state.sourceSignal).toBe(reader)
    })
    const id = f.agent.id
    const rawRange = view.getSnapshot().rawRange!
    expect(rawRange).toEqual({ fromSeq: 0, toSeq: f.agent.session.seq })
    // Force actual continuation requests through the gateway with small pages.
    const selection = {
      rawRange,
      afterStartActivityId: null,
      limit: 1,
      openTaskStartActivityIds: [],
    }
    for (const method of ['readSummaryTasks', 'readDecisionTasks'] as const) {
      const tasks = method === 'readSummaryTasks' ? summaries : decisions
      const first = await remote[method](id, selection)
      if (!first.ok) throw first.error
      expect(first.value.items).toEqual([tasks[0]])
      expect(first.value.hasMore).toBe(true)
      expect(first.value.nextCursor).toBe(tasks[0]!.startActivityId)
      const second = await remote[method](id, {
        ...selection,
        afterStartActivityId: first.value.nextCursor,
      })
      if (!second.ok) throw second.error
      expect(second.value.items).toEqual([tasks[1]])
      expect(second.value.hasMore).toBe(false)
    }
    const blocks = await f.blocks()
    expect(blocks.length).toBeGreaterThan(1)
    const first = await remote.readBlocks(id, { afterNumber: null, limit: 1 })
    if (!first.ok) throw first.error
    expect(first.value.nextAfterNumber).toBe(1)
    const rest = await remote.readBlocks(id, {
      afterNumber: first.value.nextAfterNumber,
      limit: 100,
    })
    if (!rest.ok) throw rest.error
    expect(rest.value.nextAfterNumber).toBeNull()
    expect([...first.value.blocks, ...rest.value.blocks]).toEqual(blocks)
    expect(f.trace).toEqual(before)
  } finally {
    try {
      await ui?.close()
    } finally {
      await f.dispose()
    }
  }
})
