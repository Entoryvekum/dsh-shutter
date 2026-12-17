import { stat } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ActivityId } from '../../src/storage/primitives.js'
import { readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { defineContentToolFixture } from '../tool-fixture.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceInput,
  maintenanceReadDatabase,
  maintenanceFaultDatabase,
  pauseMaintenanceCommit,
} from '../maintenance-public-fixture.js'

it('checks every real step before certifying a foreground turn and only new calls on the next invocation', async () => {
  const f = await fixture({ setup: host => host.ctx.tools.register(defineContentToolFixture({
    name: 'settlement_step', description: 'Continue the real Agent tool loop', parameters: {},
    async execute() { return [{ type: 'text', text: 'actual tool result' }] },
  })) })
  const starts: ActivityId[] = []
  const stop = f.ctx.on('shutter/runtime-read-change', notice => {
    if (notice.kind === 'committed' && notice.sessionId === f.agent.id && notice.change.kind === 'foreground-request-start')
      starts.push(notice.change.activityId)
  })
  const read = vi.spyOn(f.ctx.shutter, 'readCallDetails')
  let step = 0
  f.setHook(async (_request, kind) => {
    if (kind !== 'foreground' || step++ >= 2) return
    return (async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`settlement-${step}`), name: 'settlement_step', arguments: '{}' } } as const
      yield { type: 'finish', reason: { kind: 'tool-calls' } } as const
    })()
  })
  try {
    await f.generate('perform two actual tool steps and a final response')
    expect(starts).toHaveLength(3)
    read.mockClear()
    const overview = await f.settleForeground(f.agent)
    expect(new Set(read.mock.calls.filter(([id]) => id === f.agent.id).map(([, selection]) =>
      selection.kind === 'call' ? selection.startActivityId : null))).toEqual(new Set(starts))
    expect(overview.counts.find(count => count.purpose === 'foreground')).toMatchObject({ calls: 3, openCalls: 0 })
    const db = await maintenanceReadDatabase(f)
    try {
      const calls = db.prepare(`SELECT startActivityId,endActivityId,
        (SELECT COUNT(*) FROM local_measurements WHERE kind='call' AND dependsOnActivityId=call.endActivityId) AS localEntries,
        (SELECT COUNT(*) FROM provider_measurements WHERE dependsOnActivityId=call.endActivityId) AS providerEntries
        FROM foreground_requests AS call ORDER BY startActivityId`).all()
      expect(calls.map(call => Number(call.startActivityId))).toEqual(starts)
      for (const call of calls) {
        expect(call.endActivityId).not.toBeNull()
        expect(call).toMatchObject({ localEntries: 1n, providerEntries: 1n })
      }
      expect(db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
    } finally { db.close() }
    read.mockClear()
    await f.settleForeground(f.agent)
    expect(read).not.toHaveBeenCalled()
    await f.generate('a later turn has one new obligation')
    await f.settleForeground(f.agent)
    expect(new Set(read.mock.calls.filter(([id]) => id === f.agent.id).map(([, selection]) =>
      selection.kind === 'call' ? selection.startActivityId : null))).toEqual(new Set([starts[3]]))
  } finally { read.mockRestore(); stop(); await f.dispose() }
})

it('propagates cancellation while actual local settlement is held, then verifies its real completion', async () => {
  const f = await fixture(), gate = pauseMaintenanceCommit(f, 'accept-local-call-entry')
  let running: Promise<void> | undefined
  try {
    running = f.generate('the real end is accepted before its local calculator')
    await waitForExecution(gate.entered, AbortSignal.timeout(10_000))
    const db = await maintenanceReadDatabase(f)
    try {
      expect(db.prepare("SELECT calculator FROM pending_call_calculations WHERE calculator='local'").all()).toEqual([{ calculator: 'local' }])
    } finally { db.close() }
    const { agent: other } = await f.ctx.agents.create({
      sessionId: SessionId('independent-settlement'), agentOptions: { provider: 'startup-test', model: 'fixed' },
    })
    other.followup(maintenanceInput('independent session must not wait for the held calculator'))
    await other.whenIdle()
    expect((await f.settleForeground(other)).counts.find(count => count.purpose === 'foreground')).toMatchObject({ calls: 1, openCalls: 0 })
    const caller = new AbortController(), reason = new Error('stop only the settlement assertion')
    const waiting = f.settleForeground(f.agent, caller.signal)
    const rejected = expect(waiting).rejects.toBe(reason)
    caller.abort(reason)
    await rejected
    await expect(f.settleForeground(f.agent, AbortSignal.timeout(25))).rejects.toMatchObject({ name: 'TimeoutError' })
    gate.release()
    await running
    expect((await f.settleForeground(f.agent)).counts.find(count => count.purpose === 'foreground')).toMatchObject({ calls: 1, openCalls: 0 })
  } finally { await gate.close(); try { await running } finally { await f.dispose() } }
})

it('isolates observed calls by real Session across hot remount, cold reopen and same-id recreation', async () => {
  const f = await fixture()
  let reopened: typeof f | undefined
  try {
    await f.generate('original managed occurrence')
    const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')!
    await entry.update({ disabled: true }); await f.ctx.loader.await()
    await entry.update({ disabled: false }); await f.ctx.loader.await()
    await f.settleForeground(f.agent)
    await f.ctx.sessions.flush(f.agent.session)
    await f.dispose()
    reopened = await fixture({ root: f.root, resume: true })
    await expect(reopened.settleForeground(reopened.agent)).rejects.toThrow('No real foreground start')
    await reopened.generate('only this new real call is observed by the reopened host')
    await reopened.settleForeground(reopened.agent)
    const previous = reopened.agent
    await reopened.handle.dispose()
    const { agent: recreated } = await reopened.ctx.agents.resume({
      resumeSessionId: previous.id, agentOptions: { provider: 'startup-test', model: 'fixed' },
    })
    expect(recreated.session).not.toBe(previous.session)
    await expect(reopened.settleForeground(previous)).rejects.toThrow('current public Agent')
    await expect(reopened.settleForeground(recreated)).rejects.toThrow('No real foreground start')
    const { agent: other } = await reopened.ctx.agents.create({ sessionId: SessionId('no-observed-start'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
    await expect(reopened.settleForeground(other)).rejects.toThrow('No real foreground start')
  } finally { try { await reopened?.dispose() } finally { await f.dispose() } }
})

it('enforces read-only assertions while retaining explicit finite fault injection and never creates a missing database', async () => {
  const f = await fixture()
  try {
    await f.generate('materialize the actual managed database')
    await f.settleForeground(f.agent)
    const read = await maintenanceReadDatabase(f)
    try {
      expect(read.prepare('PRAGMA busy_timeout').get()!.timeout).toBe(5000n)
      expect(() => read.exec('CREATE TABLE forbidden_assertion_write(value INTEGER)')).toThrow(/readonly/)
    } finally { read.close() }
    const fault = await maintenanceFaultDatabase(f)
    try {
      // The test owns this no-op DDL, creates it once, and drops it before host progress.
      fault.exec('CREATE TRIGGER fixture_write_probe AFTER INSERT ON activities BEGIN SELECT 1; END')
      expect(fault.prepare("SELECT name FROM sqlite_schema WHERE name='fixture_write_probe'").get()).toBeDefined()
    } finally { fault.exec('DROP TRIGGER IF EXISTS fixture_write_probe'); fault.close() }
    const root = await readStorageRoot(f.config.storageRoot)
    if (root === undefined) throw new Error('Expected the actual materialized storage root')
    const missing = 'nonexistent-assertion-target'
    await expect(maintenanceReadDatabase(f, SessionId(missing))).rejects.toThrow()
    await expect(stat(sessionPaths(root, missing).databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await f.dispose() }
})
