import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenancePublicFixture as fixture, pauseMaintenanceCommit, maintenanceFaultDatabase, maintenanceReadDatabase } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Only the real post-C model is declined: C remains the Runtime/Runner's complete batch.
 * Its source task/end and instruction transactions, not this listener, prove completion. */
function stopAfterSummary(f: Fixture) {
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('leave the completed summary visible', 'AUTH') })
  return () => { f.setHook(undefined); remove() }
}

describe('real complete preparation transactions and source lifecycle', () => {
  it('publishes both summaries and their common original rating clock only after the one complete transaction', async () => {
    const f = await fixture(), command = pauseMaintenanceCommit(f, 'complete-summary'), stop = stopAfterSummary(f)
    const actuals: Promise<unknown>[] = []
    try {
      await f.seed(2)
      const before = f.agent.session.snapshotEvents(), original = (await f.blocks()).filter(block => block.sealActivityId !== null)
      f.ctx.shutter.requestRollover(f.agent.session)
      const running = f.generate('complete this actual frozen two-target batch'); actuals.push(running)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      // Public product reads honor the original Ordered slot; awaiting one here would
      // wait on our own deliberately unforwarded C. Observe its wait, and inspect only
      // the real finite SQL snapshot before allowing the pending transaction to run.
      let delivered = false
      const queued = f.summaries().then(value => { delivered = true; return value }); actuals.push(queued)
      await setImmediate(); expect(delivered).toBe(false)
      const db = await maintenanceReadDatabase(f)
      try {
        expect(db.prepare('SELECT number,summaryActivityId,currentRatingActivityId FROM blocks WHERE sealActivityId IS NOT NULL ORDER BY number').all())
          .toEqual(original.map(block => ({ number: BigInt(block.blockNumber), summaryActivityId: null, currentRatingActivityId: null })))
        expect(db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull()
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n).toBeGreaterThan(0n)
      } finally { db.close() }
      command.release(); await running
      const completed = (await queued)[0]!, blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(completed.blockNumbers).toEqual(original.map(block => block.blockNumber))
      expect(completed.endActivityId).not.toBeNull()
      const calls = (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'summary-task', taskStartActivityId: completed.startActivityId })).calls
      expect(calls).toHaveLength(1); expect(calls[0]!.end!.kind).toBe('complete'); expect(calls[0]!.localBill.status).toBe('known')
      for (const block of blocks) {
        expect(block.summary!.completionActivityId).toBe(completed.endActivityId)
        expect(block.rating!.activityId).toBe(completed.endActivityId)
        expect(block.rating!.foregroundHistoryMeasurementActivityId).toBe(original.at(-1)!.foregroundHistoryMeasurementActivityId)
      }
      expect(f.agent.session.snapshotEvents().slice(0, before.length)).toEqual(before)
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
    } finally { stop(); try { await command.close(); await Promise.allSettled(actuals) } finally { await f.dispose() } }
  })

  it('reopens the same complete preparation without model regeneration or resetting original summaries and ratings', async () => {
    const f = await fixture(), stop = stopAfterSummary(f)
    let restored: Fixture | undefined
    try {
      await f.seed(2); f.ctx.shutter.requestRollover(f.agent.session); await f.generate('accept the complete original preparation')
      const completed = (await f.summaries()).filter(task => task.endActivityId !== null), blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(completed).toHaveLength(1)
      await f.generate('ordinary work after the completed C does not prepare it again')
      expect((await f.summaries()).filter(task => task.endActivityId !== null)).toEqual(completed)
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      await f.stop()
      restored = await fixture({ root: f.root, resume: true })
      expect((await restored.summaries()).filter(task => task.endActivityId !== null)).toEqual(completed)
      for (const block of blocks) {
        const same = (await restored.blocks()).find(value => value.blockNumber === block.blockNumber)!
        expect(same.summary).toEqual(block.summary); expect(same.rating).toEqual(block.rating)
      }
      expect(restored.trace).toEqual([])
    } finally { stop(); try { await restored?.dispose() } finally { await f.dispose() } }
  })

  it('keeps an issued complete preparation through caller cancellation and does not request that completed set again', async () => {
    const f = await fixture(), command = pauseMaintenanceCommit(f, 'complete-summary'), caller = new AbortController()
    const actuals: Promise<unknown>[] = []
    try {
      await f.seed(); f.ctx.shutter.requestRollover(f.agent.session)
      const running = f.generate('the caller stops after this exact summary was issued'); actuals.push(running)
      const waited = waitForExecution(running, caller.signal).then(value => ({ value }), cause => ({ cause })); actuals.push(waited)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      const reason = new Error('only the preparation caller stopped'); caller.abort(reason)
      expect(await waited).toEqual({ cause: reason })
      const db = await maintenanceReadDatabase(f)
      try { expect(db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull() } finally { db.close() }
      await command.close(); await running
      expect((await f.summaries())[0]!.endActivityId).not.toBeNull()
      await f.generate('new foreground work after the original summary actual retired')
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      expect((await f.summaries()).filter(task => task.endActivityId !== null)).toHaveLength(1)
    } finally { try { await command.close(); await Promise.allSettled(actuals) } finally { await f.dispose() } }
  })

  it('preserves the actual late summary SQL failure after caller cancellation and rolls back all complete-batch facts', async () => {
    const f = await fixture(), command = pauseMaintenanceCommit(f, 'complete-summary')
    const trigger = "CREATE TRIGGER public_summary_failure BEFORE UPDATE OF endActivityId ON summary_batches WHEN NEW.endActivityId IS NOT NULL BEGIN SELECT RAISE(ABORT,'summary write failed');END"
    let db: Awaited<ReturnType<typeof maintenanceFaultDatabase>> | undefined, installed = false, failure: { cause: unknown } | undefined
    const actuals: Promise<unknown>[] = []
    try {
      await f.seed(2); f.ctx.shutter.requestRollover(f.agent.session)
      const running = f.generate('issued C will fail after its caller has already canceled'); actuals.push(running)
      const caller = new AbortController(), waited = waitForExecution(running, caller.signal).then(value => ({ value }), cause => ({ cause })); actuals.push(waited)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      db = await maintenanceFaultDatabase(f)
      const bills = db.prepare(`SELECT call.endActivityId,call.endKind,local.activityId AS localEntry,provider.activityId AS providerEntry
        FROM maintenance_calls AS call LEFT JOIN local_measurements AS local ON local.dependsOnActivityId=call.endActivityId AND local.kind='call'
        LEFT JOIN provider_measurements AS provider ON provider.dependsOnActivityId=call.endActivityId`).all()
      expect(bills).toHaveLength(1); expect(bills[0]).toMatchObject({ endKind: 'complete', localEntry: expect.any(BigInt), providerEntry: expect.any(BigInt) })
      db.exec(trigger); installed = true
      const reason = new Error('leave the pending summary waiter'); caller.abort(reason)
      expect(await waited).toEqual({ cause: reason })
      const trace = f.trace.slice(), foregroundCalls = f.adapter.requests.length, maintenanceCalls = f.adapter.maintenanceRequests.length
      const batches = db.prepare('SELECT COUNT(*) n FROM summary_batches').get()!.n, decisions = db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n
      command.release(); await command.close(); await running
      await f.generate('next entry must preserve the original late summary SQL cause')
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('summary write failed')
      expect(f.trace).toEqual(trace); expect(f.adapter.requests).toHaveLength(foregroundCalls)
      expect(f.adapter.maintenanceRequests).toHaveLength(maintenanceCalls)
      expect(db.prepare('SELECT COUNT(*) n FROM summary_batches').get()!.n).toBe(batches)
      expect(db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(decisions)
      expect(db.prepare('SELECT COUNT(*) n FROM summary_results').get()!.n).toBe(0n)
      expect(db.prepare("SELECT COUNT(*) n FROM activities WHERE kind='summary-batch-end'").get()!.n).toBe(0n)
      expect(db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull()
      expect(db.prepare('SELECT COUNT(*) n FROM summary_validations').get()!.n).toBeGreaterThan(0n)
      expect(db.prepare(`SELECT call.endActivityId,call.endKind,local.activityId AS localEntry,provider.activityId AS providerEntry
        FROM maintenance_calls AS call LEFT JOIN local_measurements AS local ON local.dependsOnActivityId=call.endActivityId AND local.kind='call'
        LEFT JOIN provider_measurements AS provider ON provider.dependsOnActivityId=call.endActivityId`).all()).toEqual(bills)
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      const cleanup: unknown[] = []
      try { await command.close() } catch (cause: unknown) { cleanup.push(cause) }
      for (const result of await Promise.allSettled(actuals)) if (result.status === 'rejected') cleanup.push(result.reason as unknown)
      if (db !== undefined) {
        try { if (installed) {
          if (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='public_summary_failure'").get()?.sql !== trigger) throw new Error('The test-owned summary fault trigger changed or disappeared')
          db.exec('DROP TRIGGER public_summary_failure')
        } } catch (cause: unknown) { cleanup.push(cause) }
        try { db.close() } catch (cause: unknown) { cleanup.push(cause) }
      }
      try { await f.dispose() } catch (cause: unknown) { cleanup.push(cause) }
      if (cleanup.length !== 0) {
        const errors = [...new Set([...(failure === undefined ? [] : [failure.cause]), ...cleanup])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'Preparation test and actual cleanup failed', { cause: failure === undefined ? errors[0] : failure.cause })
      }
    }
  })

  it('retains the late durable preparation while host disposal waits for issued SQL, without publishing a new model call', async () => {
    const f = await fixture(), command = pauseMaintenanceCommit(f, 'complete-summary')
    let restored: Fixture | undefined, closing: Promise<void> | undefined
    const actuals: Promise<unknown>[] = []
    try {
      await f.seed(); f.ctx.shutter.requestRollover(f.agent.session)
      const running = f.generate('close the owning host with a genuine complete C command pending'); actuals.push(running)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      const before = f.trace.slice()
      let closed = false
      closing = f.stop(); void closing.then(() => { closed = true }); actuals.push(closing)
      await setImmediate(); expect(closed).toBe(false)
      command.release(); await closing; await running
      expect(f.trace).toEqual(before)
      restored = await fixture({ root: f.root, resume: true })
      expect((await restored.summaries()).filter(task => task.endActivityId !== null)).toHaveLength(1)
      expect((await restored.blocks()).filter(block => block.sealActivityId !== null).every(block => block.summary !== null)).toBe(true)
      expect(restored.trace).toEqual([])
    } finally { try { await command.close(); await Promise.allSettled(actuals) } finally { try { await restored?.dispose() } finally { await f.dispose() } } }
  })
})
