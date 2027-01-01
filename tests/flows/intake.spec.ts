import { expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { lifecycleFixture, lifecyclePrefix } from '../lifecycle-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'

const route = { provider: 'startup-test', model: 'fixed' }

it('retires only the affected runtime on an orphaned tool result notification', async () => {
  const f = await lifecycleFixture('orphan-result')
  try {
    const { agent } = await f.ctx.agents.create({
      sessionId: SessionId('orphan-result'),
      agentOptions: route,
    })
    agent.followup(maintenanceInput('managed turn'))
    await agent.whenIdle()
    await f.settleForeground(agent)
    const message = createToolResultMessage({
      callId: ToolCallId('missing-source'),
      content: [{ type: 'text', text: 'orphaned' }],
      isError: false,
    })
    agent.session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
    expect(f.ctx.shutterUI.snapshot().footers).toContainEqual(
      expect.objectContaining({
        owner: agent.id,
        state: 'disabled',
        message: expect.stringContaining('lost its real earlier call body'),
      }),
    )
    const { agent: other } = await f.ctx.agents.create({
      sessionId: SessionId('healthy'),
      agentOptions: route,
    })
    other.followup(maintenanceInput('independent turn'))
    await other.whenIdle()
    expect((await f.settleForeground(other)).acceptedRawEnd).toBe(other.session.seq)
  } finally {
    await f.dispose()
  }
})

it('reproduces a late system head rejection without the plugin', async () => {
  const f = await lifecycleFixture('direct-control', false)
  try {
    const { agent } = await f.ctx.agents.create({
      sessionId: SessionId('direct-control'),
      agentOptions: route,
    })
    agent.session.append('user/message', maintenanceInput('host provided content'), {
      surfaceOp: 'append',
    })
    agent.followup(maintenanceInput('continue after public Session event'))
    await agent.whenIdle()
    expect(f.adapter.requests).toHaveLength(1)
    await expect(lifecyclePrefix(f, agent)).rejects.toThrow(
      'requires a protected first surface head',
    )
  } finally {
    await f.dispose()
  }
})

it('reopens direct ordinary history without inserting a management tag', async () => {
  const f = await lifecycleFixture('direct-history')
  let restored: typeof f | undefined
  try {
    const { agent } = await f.ctx.agents.create({
      sessionId: SessionId('direct-history'),
      agentOptions: route,
    })
    const event = agent.session.append('user/message', maintenanceInput('already committed'), {
      surfaceOp: 'append',
    })
    expect(f.ctx.shutter.readAdmissionStatus(agent.session)?.kind).toBe('ordinary')
    const raw = await lifecyclePrefix(f, agent)
    await f.dispose()
    restored = await lifecycleFixture('direct-restored', true, f.options)
    const { agent: resumed } = await restored.ctx.agents.resume({
      resumeSessionId: agent.id,
      agentOptions: route,
    })
    expect(restored.ctx.shutter.readAdmissionStatus(resumed.session)?.kind).toBe('ordinary')
    expect((await lifecyclePrefix(restored, resumed)).slice(0, raw.length)).toEqual(raw)
    expect(raw.at(-1)).toEqual(event)
  } finally {
    await restored?.dispose()
    await f.dispose()
  }
})
it.each(['first input', 'queued input', 'replace with source', 'replace without source'])(
  'observes the official Session boundary and continues after %s',
  async (scenario) => {
    const f = await lifecycleFixture('surface')
    try {
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId('surface'),
        agentOptions: route,
      })
      const session = agent.session
      const marker = 'host provided content'
      if (scenario === 'first input') {
        session.append('user/message', maintenanceInput(marker), { surfaceOp: 'append' })
      } else if (scenario !== 'queued input') {
        agent.followup(maintenanceInput('make an assistant response'))
        await agent.whenIdle()
        await f.settleForeground(agent)
        const original = (await lifecyclePrefix(f, agent)).findLast(
          (event) => event.type === 'assistant/message',
        )!
        const withSource = scenario === 'replace with source'
        const seq = session.seq
        // JS plugins can submit a source list even though the typed API forbids it.
        expect(() =>
          Reflect.apply(session.append, session, [
            'assistant/message',
            {
              turn: 1,
              step: 1,
              stream: [],
              message: createAssistantMessage({
                source: route,
                content: [{ type: 'text', text: marker }],
              }),
            },
            {
              surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
              ...(withSource ? { sourceEventSeqs: [original.seq] } : {}),
            },
          ]),
        ).toThrow(withSource ? /cannot carry sourceEvent/ : /must include every shadowed/)
        expect(session.seq).toBe(seq)
      }
      agent.followup(maintenanceInput('continue after public Session event'))
      await agent.whenIdle()
      if (scenario === 'first input') {
        expect(f.ctx.shutter.readAdmissionStatus(session)?.kind).toBe('ordinary')
        expect(f.ctx.shutterUI.snapshot().footers.filter((v) => v.state === 'disabled')).toEqual([])
        expect(f.adapter.requests).toHaveLength(1)
        const sent = JSON.stringify(f.adapter.requests[0]!.messages)
        expect(sent).toContain(marker)
        expect(sent).toContain('continue after public Session event')
        expect(f.adapter.requests[0]?.tools?.some((t) => t.name === 'fetch_block')).not.toBe(true)
        expect(
          f.events.some(
            (e) => e.type === 'user/message' && e.data.source.kind === 'shutter-block-start',
          ),
        ).toBe(false)
        // The v4 reader rejects a late system head even without Shutter.
        await expect(lifecyclePrefix(f, agent)).rejects.toThrow(
          'requires a protected first surface head',
        )
        return
      }
      const raw = await lifecyclePrefix(f, agent)
      expect(JSON.stringify(raw)).not.toContain(marker)
      expect(f.ctx.shutterUI.snapshot().footers.filter((v) => v.state === 'disabled')).toEqual([])
      const sent = JSON.stringify(f.adapter.requests.at(-1)?.messages)
      expect(sent).not.toContain(marker)
      expect(sent).toContain('continue after public Session event')
      const starts = raw.filter(
        (e) => e.type === 'user/message' && e.data.source.kind === 'shutter-block-start',
      )
      expect(f.ctx.shutter.readAdmissionStatus(session)?.kind).toBe('managed')
      expect(starts).toHaveLength(1)
      expect(starts[0]!.seq).toBeLessThan(
        raw.find((e) => e.type === 'user/message' && e.data.source.kind === 'user')!.seq,
      )
      const overview = await f.settleForeground(agent)
      expect(overview.acceptedRawEnd).toBe(raw.length)
      expect(overview.counts.find((c) => c.purpose === 'foreground')?.calls).toBe(
        scenario === 'queued input' ? 1 : 2,
      )
    } finally {
      await f.dispose()
    }
  },
)

it.each(['valid', 'storageRoot', 'tolerance', 'lower'])(
  'Loader accepts only supported Shutter configuration: %s',
  async (key) => {
    const f = await lifecycleFixture('config', false)
    try {
      const config = {
        ui: false,
        rolloverPrices: f.options.rolloverPrices,
        meter: nativeArtifacts.meter,
        search: nativeArtifacts.search,
        rolloverTolerance: key === 'lower' ? { upper: 0.2, lower: 0.1 } : { upper: 0.2 },
        ...(key === 'valid' || key === 'lower' ? {} : { [key]: key === 'storageRoot' ? f.directory : 0.1 }),
      }
      const load = async () => {
        await f.ctx.loader.root.update([
          ...f.ctx.loader.root.data,
          { id: 'shutter', name: new URL('../../dist/index.js', import.meta.url).href, config },
        ])
        await f.ctx.loader.await()
      }
      if (key !== 'valid') {
        await load()
        expect(
          f.ctx.get('shutter') !== undefined,
          'Loader activated Shutter with unknown key ' + key,
        ).toBe(false)
        return
      }
      await load()
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId('config-control'),
        agentOptions: route,
      })
      agent.followup(maintenanceInput('verify a clean install'))
      await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)?.kind).toBe('managed')
    } finally {
      await f.dispose()
    }
  },
)
