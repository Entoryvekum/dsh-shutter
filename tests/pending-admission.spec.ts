import { fixtureDirectory } from './fixture-directory.js'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { lifecycleFixture, lifecyclePrefix } from './lifecycle-fixture.js'
import { materializeStorageRoot, readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { shutterSystemPrompt } from '../src/authored-prompts.js'
import { ownerPeer } from './gateway-fixture.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
const managementTools = new Set(['fetch_block', 'search_block'])
const sqlRoot = join(await mkdtemp(join(fixtureDirectory, 'admission-sql-')), 'shutter')
const sql = new RuntimeSqlWorkerFixture(sqlRoot, ['pending-sql-write-failure'])
afterAll(async () => { await sql.close() })

/** Gate one actually issued initialization read result; keep its real handle/close and
 * original owning initialization intact while only the foreground waiter is cancelled. */
function holdEnrollmentRead(f: Awaited<ReturnType<typeof lifecycleFixture>>, id: string) {
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
  const reading = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...input) => {
    if (input[0] !== id || input[1] !== 'read') throw new Error('Unexpected initialization source in the enrollment test')
    const handle = await open(...input), read = handle.read.bind(handle)
    handle.read = async (...range) => { const value = await read(...range); entered.resolve(); await permit.promise; return value }
    return handle
  })
  return { entered: entered.promise, release: () => permit.resolve(), reading }
}

describe('first input admission over real sessions', () => {
  it('rebuilds the host choice on reconnect without writing history or storage, and admits the first request', async () => {
    const f = await lifecycleFixture('pending-choice')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-enable'), agentOptions: route })
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
      expect(f.ctx.tools.getAll(agent).some(tool => managementTools.has(tool.name))).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      const history = await lifecyclePrefix(f, agent)
      f.ctx.shutterUI.setEnabled(agent.id, false)
      f.ctx.shutterUI.setEnabled(agent.id, false) // The command assigns intent; retrying it never toggles twice.
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: false })
      const cancellation = new AbortController(), reconnected = f.ctx.shutterUI.watch(cancellation.signal)
      try { expect((await reconnected.next()).value!.admissions).toEqual([{ owner: agent.id, enabled: false }]) }
      finally { cancellation.abort(); await reconnected.return() }
      expect(await lifecyclePrefix(f, agent)).toEqual(history)
      f.ctx.shutterUI.setEnabled(agent.id, true)
      expect((await f.ctx.shutterUI.snapshot()).footers).toMatchObject([{ state: 'waiting', statistics: null }])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
      agent.followup(input())
      expect(() => f.ctx.shutterUI.setEnabled(agent.id, false)).toThrow('Only an empty pending occurrence')
      await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      const request = f.adapter.requests[0]!
      expect(request.tools!.map(tool => tool.name)).toEqual(expect.arrayContaining([...managementTools]))
      expect(request.messages.filter(message => message.role === 'system').flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))).toContain(shutterSystemPrompt.trim())
      expect(f.events.some(event => event.type === 'user/message' && event.data.source.kind === 'shutter-block-start')).toBe(true)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      expect((await f.ctx.shutterUI.snapshot()).admissions).toEqual([])
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toContain(agent.id)
      expect((await f.ctx.shutter.readOverview(agent.id)).statistics.sealedBlocks).toBe(0)
    } finally { await f.dispose() }
  })

  it.each([
    { model: 'fixed', disabled: true, warnings: 0 },
    { model: 'encrypted-cot', disabled: true, warnings: 0 },
    { model: 'encrypted-cot', disabled: false, warnings: 1 },
  ])('keeps ordinary history after restarting with a priced model ($model, disabled=$disabled)', async ({ model, disabled, warnings }) => {
    type Host = Awaited<ReturnType<typeof lifecycleFixture>>
    async function expectOrdinary(host: Host, agent: Agent) {
      expect(host.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      expect(() => host.ctx.shutterUI.setEnabled(agent.id, true)).toThrow('Only an empty pending occurrence')
      expect(host.ctx.shutterUI.snapshot().admissions).toEqual([])
      expect(host.adapter.requests).toHaveLength(1)
      expect(host.ctx.tools.getAll(agent).some(tool => managementTools.has(tool.name))).toBe(false)
      expect(JSON.stringify(host.adapter.requests[0]!.messages)).not.toContain('treat these tags as metadata')
      expect(host.events.some(event => event.type === 'user/message'
        && event.data.source.kind.startsWith('shutter-'))).toBe(false)
      expect(await readStorageRoot(host.storageRoot)).toBeUndefined()
    }

    const first = await lifecycleFixture('pending-ordinary')
    const sessionId = SessionId(`ordinary-${model}-${disabled}`)
    try {
      const { agent } = await first.ctx.agents.create({ sessionId, agentOptions: { ...route, model } })
      if (disabled) first.ctx.shutterUI.setEnabled(agent.id, false)
      agent.followup(input())
      await agent.whenIdle()
      await expectOrdinary(first, agent)
      const snapshot = first.ctx.shutterUI.snapshot()
      expect(snapshot.priceWarnings).toHaveLength(warnings)
      expect(snapshot.footers).toMatchObject([{ state: 'unavailable', statistics: null }])
      expect(await first.ctx.sessions.flush(agent.session)).toBe(true)
    } finally { await first.dispose() }

    const next = await lifecycleFixture('pending-ordinary-restored', true, first.options)
    try {
      const { agent } = await next.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
      expect(next.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      agent.followup(input())
      await agent.whenIdle()
      await expectOrdinary(next, agent)
    } finally { await next.dispose() }
  })

  it('isolates choices by session and validates malformed commands at the Remote boundary', async () => {
    const f = await lifecycleFixture('pending-remote', true, { uiTransport: true })
    try {
      const a = (await f.ctx.agents.create({ sessionId: SessionId('choice-a'), agentOptions: route })).agent
      const b = (await f.ctx.agents.create({ sessionId: SessionId('choice-b'), agentOptions: route })).agent
      await expect(f.ctx.typertGateway.invoke({ namespace: 'shutterUI', method: 'setEnabled',
        args: { sessionId: a.id, enabled: 'false' }, peer: ownerPeer(f.ctx) })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
      expect(() => f.ctx.shutterUI.setEnabled('missing', false)).toThrow('live session')
      expect(() => f.ctx.shutterUI.setEnabled(a.id, 'false' as unknown as boolean)).toThrow('boolean')
      expect(await f.ctx.typertGateway.invoke({ namespace: 'shutterUI', method: 'setEnabled',
        args: { sessionId: a.id, enabled: false }, peer: ownerPeer(f.ctx) })).toBe(true)
      expect((await f.ctx.shutterUI.snapshot()).admissions).toEqual([
        { owner: a.id, enabled: false }, { owner: b.id, enabled: true },
      ])
      expect(f.ctx.shutterUI.snapshot().admissions.filter(value => value.owner === b.id)).toEqual([{ owner: b.id, enabled: true }])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('checks the selected model when the first input arrives, and bypasses an unpriced route', async () => {
    const f = await lifecycleFixture('pending-route')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-route'), agentOptions: route })
      agent.model.select({ ...route, model: 'encrypted-cot' })
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
      agent.followup(input()); await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      const snapshot = await f.ctx.shutterUI.snapshot()
      expect(snapshot.priceWarnings).toHaveLength(1)
      expect(snapshot.footers).toMatchObject([{ state: 'unavailable', statistics: null }])
      expect(f.adapter.requests).toHaveLength(1)
      expect((f.adapter.requests[0]!.tools ?? []).some(tool => managementTools.has(tool.name))).toBe(false)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('holds the first request behind enrollment IO', async () => {
    const f = await lifecycleFixture('pending-enrollment-gate')
    let gate: ReturnType<typeof holdEnrollmentRead> | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-race'), agentOptions: route })
      gate = holdEnrollmentRead(f, agent.id)
      agent.followup(input()); await gate.entered
      expect((await f.ctx.shutterUI.snapshot()).footers).toMatchObject([{ state: 'enrolling', statistics: null }])
      expect((await f.ctx.shutterUI.snapshot()).admissions).toEqual([])
      expect(() => f.ctx.shutterUI.setEnabled(agent.id, false)).toThrow('Only an empty pending occurrence')
      expect(f.adapter.requests).toEqual([])
      expect(f.events.some(event => event.type === 'user/message')).toBe(false)
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
      gate.release(); await agent.whenIdle()
      expect(f.adapter.requests).toHaveLength(1)
      await f.ctx.shutter.readOverview(agent.id)
    } finally { gate?.release(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('keeps an issued enrollment when its foreground waiter is cancelled', async () => {
    const f = await lifecycleFixture('pending-cancelled-waiter')
    let gate: ReturnType<typeof holdEnrollmentRead> | undefined
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-cancel'), agentOptions: route })
      gate = holdEnrollmentRead(f, agent.id)
      agent.followup(input()); await gate.entered
      agent.cancel({ kind: 'user' }); await agent.whenIdle()
      expect(f.adapter.requests).toEqual([])
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'enrolling' })
      agent.followup(input())
      gate.release(); await agent.whenIdle()
      expect(gate.reading).toHaveBeenCalledTimes(1)
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'managed' })
      await f.ctx.shutter.readOverview(agent.id)
    } finally { gate?.release(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('latches a real enrollment source failure and never sends a partially admitted request', async () => {
    const f = await lifecycleFixture('pending-source-failure')
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('pending-failure'), agentOptions: route })
      const cause = new Error('Actual enrollment source could not be opened')
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockRejectedValueOnce(cause)
      agent.followup(input()); await agent.whenIdle()
      expect(f.adapter.requests).toEqual([])
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(status, f.ctx.shutter, [agent.session])?.failure?.cause).toBe(cause)
      expect(f.ctx.shutterUI.snapshot().footers).toMatchObject([{ state: 'disabled', statistics: null, stale: false, message: cause.message }])
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(agent.id)
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('rejects a genuinely locked initialization write before the first provider call and publication', async () => {
    const f = await lifecycleFixture('pending-sql-write-failure', true, { storageRoot: sqlRoot })
    const handle = await f.ctx.agents.create({ sessionId: SessionId('pending-sql-write-failure'), agentOptions: route })
    const root = await materializeStorageRoot(f.storageRoot), paths = sessionPaths(root, handle.agent.id)
    const locked = new DatabaseSync(paths.databasePath), exit = Promise.withResolvers<number>()
    let holding = false, lockClosed = false, observedWorker = false // Finite test connection ownership only.
    const stop = sql.watch({ beforeMessage(response, worker) {
      if (response.kind === 'open-failed') {
        if (observedWorker) throw new Error('The exact initialization target opened more than one failed writer')
        observedWorker = true; worker.once('exit', exit.resolve)
      }
    } })
    const source = vi.spyOn(f.ctx.sessionPersistence, 'open')
    try {
      locked.exec('BEGIN IMMEDIATE'); holding = true
      handle.agent.followup(input()); await handle.agent.whenIdle()
      const status: import('../src/runtime/startup.js').ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      const cause = Reflect.apply(status, f.ctx.shutter, [handle.agent.session])?.failure?.cause
      await writeFile(join(f.directory, 'sql-write-held.json'), JSON.stringify({ observedWorker,
        sourceReads: source.mock.calls, requests: f.adapter.requests.length, snapshot: f.ctx.shutterUI.snapshot(),
        failure: cause instanceof Error ? { message: cause.message, stack: cause.stack } : String(cause), events: f.events }, null, 2))
      expect(cause).toMatchObject({ message: expect.stringContaining('database is locked') })
      expect(observedWorker).toBe(true)
      expect(source.mock.calls).toEqual([[handle.agent.id, 'read']])
      expect(f.adapter.requests).toEqual([])
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).not.toContain(handle.agent.id)
      expect(f.ctx.tools.getAll(handle.agent).some(tool => managementTools.has(tool.name))).toBe(false)
      await expect(f.ctx.shutter.readOverview(handle.agent.id)).rejects.toMatchObject({ code: 'SESSION_SOURCE_NOT_READY' })
      const owner = findStorageOwnerForAgent(handle.agent)
      if (owner === undefined) throw new Error('Actual initialization writer did not transfer its guard to the real Owner')
      locked.exec('ROLLBACK'); holding = false; locked.close(); lockClosed = true
      await handle.dispose()
      expect((await owner.closed).release).toBe('released'); expect(await exit.promise).toBe(0)
      const cold = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(cold.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([])
        expect(cold.prepare('PRAGMA user_version').get()!.user_version).toBe(0)
      } finally { cold.close() }
    } finally {
      if (!lockClosed) { try { if (holding) locked.exec('ROLLBACK') } finally { locked.close() } }
      await handle.dispose(); await f.dispose(); stop(); vi.restoreAllMocks()
    }
  })
})
