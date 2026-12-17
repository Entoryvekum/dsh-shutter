import { testSession } from './test-session.js'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { readBlockTag } from '../src/source/block-tag.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { readFileSync } from 'node:fs'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'
import { createStartupTestContext } from './startup-context.js'

interface Probe {
  agents: { agent: Agent; source: string; session: Session; shutter: unknown }[]
  requests: { request: GenerateOptions; shutter: unknown; boundary?: boolean }[]
  failures: unknown[]
  events: unknown[]
  created: Promise<Agent>
  requested: Promise<GenerateOptions>
  agentsBeforeLoop: readonly Agent[]
  loopBeforeLoop:unknown
  shutterBeforeLoop: unknown
}
const agentOptions = { provider: 'configured-test', model: 'fixed' }
const beforeAgentLoop = new URL('./fixtures/dsh-configured-observer.mjs', import.meta.url).href
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>
/** Only the actual existing Loader probe's observations, never a business port/health cache. */
const probeOf = (f: Fixture) => f.ctx.get('dshV3Probe') as unknown as Probe
async function save(f: Fixture, probe: Probe, agent: Agent, extra: unknown = {}) {
  await writeFile(join(f.directory, 'configured-observations.json'), JSON.stringify({
    agent: {id:agent.id,session:agent.session.id},
    agents: probe.agents.map(value => ({ id: value.agent.id, source: value.source, shutter: value.shutter !== undefined, sameSession:value.session===value.agent.session })),
    requests: probe.requests.map(({ request: { signal: _signal, ...request }, shutter, boundary }) => ({ request, shutter: shutter !== undefined, boundary })),
    failures: probe.failures, events: probe.events, extra,
  }, null, 2))
}

describe('configured DSH lifecycles through the real Loader', () => {
  it.each(['/native/observer.mjs', 'D:\\native\\observer.mjs'])('rejects native observer path %s before host setup on every platform', async path => {
    await expect(createStartupTestContext(false, { beforeAgentLoop: path })).rejects.toBeInstanceOf(TypeError)
  })

  it('rejects the required Loader graph before configured agents start when persistence is absent', async () => {
    // Current Shutter explicitly requires the official public persistence service. The
    // Loader owns rollback of a failed required graph; no Agent/half-managed page exists.
    await expect(lifecycleFixture('configured-no-persistence', true, { persistenceRoot: false, beforeAgentLoop, loopRequiresShutter: true }))
      .rejects.toThrow(/startup failed:[\s\S]*shutter\s+sessionPersistence/)
  })

  it('installs Shutter before input queued during agent creation reaches LOOP', async () => {
    const f = await lifecycleFixture('configured-pending', true, { beforeAgentLoop, loopRequiresShutter: true })
    try {
      const probe = probeOf(f)
      expect(probe.agentsBeforeLoop).toEqual([]);expect(probe.loopBeforeLoop).toBeUndefined(); expect(probe.shutterBeforeLoop !== undefined).toBe(true)
      const handle = await f.ctx.agents.create({ sessionId: SessionId('configured-pending'), agentOptions })
      const agent = await probe.created
      expect(agent).toBe(handle.agent)
      await probe.requested
      await agent.whenIdle()
      expect(probe.failures).toEqual([]); expect(agent.session).toBe(probe.agents[0]!.session)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      const overview = await readCommittedView(f.ctx, agent.id, () => f.ctx.shutter.readOverview(agent.id),
        view => view.counts.some(count => count.purpose === 'foreground' && count.calls === 1 && count.openCalls === 0))
      expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
      expect(probe.requests.length).toBeGreaterThan(0)
      const shutterSystemPrompt = readFileSync(new URL('../prompt/system.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
      for (const call of probe.requests) {
        expect(call.shutter !== undefined).toBe(true)
        expect(call.request.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['fetch_block', 'search_block']))
        expect(call.request.messages.filter(message => message.role === 'system').flatMap(message =>
          message.content.flatMap(part => part.type === 'text' ? [part.text] : []))).toContain(shutterSystemPrompt.trim())
      }
      expect((await lifecyclePrefix(f, agent)).filter(event => event.type === 'user/message' && readBlockTag(event.data)?.kind === 'shutter-block-start')).toHaveLength(1)
      await save(f, probe, agent, { overview })
    } finally { await f.dispose() }
  })

  it('restores persisted pending inbox before the first configured-resume request and retains the exact public Agent and Session', async () => {
    const source = await lifecycleFixture('configured-inbox-source', false), id = SessionId('configured-restored')
    let resumed: Fixture | undefined
    try {
      const session = testSession(id), original = input('persisted pending input')
      const event = session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [original] })
      const writer = await source.ctx.sessionPersistence.create(session.header)
      try { await writer.append([event]); await writer.flush() } finally { await writer.close() }
      await source.dispose()
      resumed = await lifecycleFixture('configured-inbox-resumed', true, { ...source.options, beforeAgentLoop, loopRequiresShutter: true })
      const handle = await resumed.ctx.agents.resume({resumeSessionId:id, agentOptions})
      const probe = probeOf(resumed), agent = await probe.created
      expect(agent).toBe(handle.agent)
      await probe.requested
      await agent.whenIdle()
      expect(probe.failures).toEqual([]); expect(probe.agents[0]!.source).toBe('resume'); expect(probe.agents[0]!.session).toBe(agent.session)
      expect(probe.requests.length).toBeGreaterThan(0)
      for (const call of probe.requests) expect(call.shutter !== undefined).toBe(true)
      expect(JSON.stringify(probe.requests[0]!.request.messages)).toContain('persisted pending input')
      expect(JSON.stringify(probe.requests.at(-1)!.request.messages)).toContain('configured pending input')
      const prefix = await lifecyclePrefix(resumed, agent)
      expect(prefix[0]).toEqual(event)
      expect(resumed.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' }) // Earlier real inbox history is not retroactively enrolled.
      expect(prefix.filter(event => event.type === 'user/message' && readBlockTag(event.data) !== undefined)).toEqual([])
      await save(resumed, probe, agent)
    } finally { await resumed?.dispose(); await source.dispose() }
  })

  it('continues a configured managed session through real Summary, Decision, receipt and ordinary accounting', async () => {
    const f = await lifecycleFixture('configured-maintenance', true, { beforeAgentLoop, loopRequiresShutter: true })
    try {
      const handle = await f.ctx.agents.create({sessionId:SessionId('configured-maintenance'), agentOptions})
      const probe = probeOf(f), agent = await probe.created
      expect(agent).toBe(handle.agent)
      await probe.requested; await agent.whenIdle()
      agent.model.select({ provider: 'startup-test', model: 'fixed' })
      const large = 'alpha beta gamma delta '.repeat(1_400)
      for (const text of [large, 'release the first complete original block']) { agent.followup(input(text)); await agent.whenIdle() }
      f.ctx.shutter.requestRollover(agent.session)
      agent.followup(input('accept the real prepared result before aging')); await agent.whenIdle()
      const prepared = (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks[0]!
      expect(prepared.summary).not.toBeNull(); expect(prepared.representation).toBe('raw')
      agent.followup(input(large)); await agent.whenIdle()
      f.ctx.shutter.requestRollover(agent.session)
      agent.followup(input('apply the old original block')); await agent.whenIdle()
      const overview = await f.ctx.shutter.readOverview(agent.id), first = (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks[0]!
      expect(first.representation).toBe('reduced'); expect(first.summary).toEqual(prepared.summary)
      expect(overview.statistics.completedCompressions).toBe(1)
      expect(overview.counts).toEqual(expect.arrayContaining([expect.objectContaining({ purpose: 'summary', openCalls: 0 }), expect.objectContaining({ purpose: 'decision', openCalls: 0 })]))
      expect(f.adapter.maintenanceRequests.length).toBeGreaterThanOrEqual(2)
      const prefix = await lifecyclePrefix(f, agent)
      expect(prefix.filter(event => readShutterReplacement(event)?.marker.number === 1)).toHaveLength(1)
      const selection = { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(agent.session.seq) }, afterStartActivityId: null, limit: 100, openTaskStartActivityIds: [] }
      const summaries = await f.ctx.shutter.readSummaryTasks(agent.id, selection), decisions = await f.ctx.shutter.readDecisionTasks(agent.id, selection)
      expect(summaries.items.length).toBeGreaterThan(0)
      expect(summaries.items.every(task => task.endActivityId !== null)).toBe(true)
      const adopted = decisions.items.find(task => task.compression !== null && task.compression.completion !== null)?.compression
      if (adopted === undefined || adopted === null || adopted.before === null || adopted.completion === null) throw new Error('Configured real decision lacks its sole before/receipt/last-after')
      expect(adopted.decisionActivityId).toBeLessThan(adopted.before.measurementActivityId)
      expect(adopted.before.measurementActivityId).toBeLessThan(adopted.before.adoptionActivityId)
      expect(adopted.before.adoptionActivityId).toBeLessThan(adopted.completion.receipt.activityId)
      expect(adopted.receivedTargets).toBe(adopted.authorizedTargets)
      expect(overview.quality.current!.activityId).toBe(adopted.completion.afterMeasurementActivityId)
      expect(probe.failures).toEqual([])
      await save(f, probe, agent, { overview, first, prefix, summaries, decisions })
    } finally { await f.dispose() }
  })
})
