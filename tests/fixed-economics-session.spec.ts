import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import { maintenanceInput } from './maintenance-public-fixture.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenancePublicFixture as fixture, maintenanceFaultDatabase, maintenanceReadDatabase, pauseMaintenanceCommit } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** The production C/D path installs the sample and interval. Explicit silence keeps ordinary
 * accounting active without replacing that fixed sample with another hypothesis. */
async function prepared(f: Fixture) {
  await f.seed()
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('retain the original fixed interval', 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('complete preparation before observing pending economics') }
  finally { remove(); f.setHook(undefined) }
  const block = (await f.blocks())[0]!
  expect(block.sample).toMatchObject({reducedContextTokens:expect.any(Number),minimalContextTokens:expect.any(Number)}); expect(block.candidateMeasurementActivityId).not.toBeNull()
  expect((await f.overview()).maintenance.mode).toBe('silenced')
  return block
}

describe('fixed economics through actual pending prechecks and independent bill entries', () => {
  it('keeps an issued precheck through turn cancellation and gates the next provider until the original SQL exits', async () => {
    const f = await fixture(), actuals: Promise<unknown>[] = []
    let command: ReturnType<typeof pauseMaintenanceCommit> | undefined
    try {
      const block = await prepared(f), before = await f.overview(), calls = f.adapter.requests.length
      command = pauseMaintenanceCommit(f, 'accept-precheck')
      const first = f.generate('cancel the waiter after this real precheck has been issued'); actuals.push(first)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      f.agent.cancel({ kind: 'user' })
      const caller = new AbortController(), reason = new Error('only the precheck caller stopped')
      const waited = waitForExecution(first, caller.signal).then(value => ({ value }), cause => ({ cause }))
      caller.abort(reason); expect(await waited).toEqual({ cause: reason })
      expect(f.adapter.requests).toHaveLength(calls)
      const db = await maintenanceReadDatabase(f)
      try {
        const contexts = db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='context'").get()!.n
        if (typeof contexts !== 'bigint') throw new Error('The real SQL count did not use the configured BigInt mode')
        const next = f.generate('a later request must wait for the old precheck actual'); actuals.push(next)
        await setImmediate(); expect(f.adapter.requests).toHaveLength(calls)
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='context'").get()!.n).toBe(contexts)
        command.release(); await next
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='context'").get()!.n).toBeGreaterThan(contexts)
      } finally { db.close() }
      expect(f.adapter.requests).toHaveLength(calls + 1)
      const same = (await f.blocks())[0]!, after = await f.overview()
      expect(same.sample).toEqual(block.sample)
      expect(same.candidateMeasurementActivityId).toBe(block.candidateMeasurementActivityId)
      expect(after.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + block.sample!.rawContextTokens - block.sample!.reducedContextTokens! })
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
    } finally { try { await command?.close(); await Promise.allSettled(actuals) } finally { await f.dispose() } }
  })

  it('keeps already settled H and provider entry while a cancelled local-entry waiter still gates later generation', async () => {
    const f = await fixture(), actuals: Promise<unknown>[] = []
    let command: ReturnType<typeof pauseMaintenanceCommit> | undefined
    try {
      const block = await prepared(f), before = await f.overview(), calls = f.adapter.requests.length
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      stream.mockImplementation(async function* (request) {
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield* Reflect.apply(original, f.adapter, [request])
      })
      command = pauseMaintenanceCommit(f, 'accept-local-call-entry')
      const first = f.generate('the real SDK has ended but its local bill is still pending'); actuals.push(first)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      const db = await maintenanceReadDatabase(f)
      try {
        const end = db.prepare('SELECT startActivityId,endActivityId,endKind FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1').get()!
        expect(end.endKind).toBe('committed')
        const provider = db.prepare('SELECT * FROM provider_measurements WHERE dependsOnActivityId=?').get(end.endActivityId!)!
        expect(provider.uncachedInput).toBe(7n)
        expect(db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=?').all(end.startActivityId!)).toEqual([{ calculator: 'local' }])
        const settled = db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId DESC,routeId,priceActivityId,tierOrdinal LIMIT 1').get()!
        f.agent.cancel({ kind: 'user' })
        const caller = new AbortController(), reason = new Error('only the local-entry caller stopped')
        const waited = waitForExecution(first, caller.signal).then(value => ({ value }), cause => ({ cause }))
        caller.abort(reason); expect(await waited).toEqual({ cause: reason })
        const next = f.generate('the original calculator actual must finish before this new provider'); actuals.push(next)
        await setImmediate(); expect(f.adapter.requests).toHaveLength(calls + 1)
        command.release(); await next
        expect(db.prepare('SELECT * FROM provider_measurements WHERE dependsOnActivityId=?').get(end.endActivityId!)).toEqual(provider)
        expect(db.prepare('SELECT * FROM foreground_waiting_history WHERE activityId=? AND routeId=? AND priceActivityId=? AND tierOrdinal=?')
          .get(settled.activityId!, settled.routeId!, settled.priceActivityId!, settled.tierOrdinal!)).toEqual(settled)
        expect(db.prepare('SELECT * FROM pending_call_calculations WHERE callStartActivityId=?').all(end.startActivityId!)).toEqual([])
      } finally { db.close() }
      expect(f.adapter.requests).toHaveLength(calls + 2)
      expect((await f.blocks())[0]!.sample).toEqual(block.sample)
      const after = await f.overview(), weight = block.sample!.rawContextTokens - block.sample!.reducedContextTokens!
      expect(after.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + 2 * weight })
      expect(after.provider.purposes.foreground).toMatchObject({ status: 'unknown', knownSubtotal: 14 })
    } finally { try { await command?.close(); await Promise.allSettled(actuals) } finally { await f.dispose() } }
  })

  it('fixes ordinary I before a real late user append while the subsequent provider sees both that append and the new inbox', async () => {
    const f = await fixture()
    try {
      const block = await prepared(f), lateText = 'UNIQUE_LATE_USER_DURING_ORDINARY_NATIVE', inbox = 'UNIQUE_NEW_INBOX_AFTER_ORDINARY_NATIVE'
      // Observe only the actual Loader-created meter. Returning the original operation
      // preserves Native result/actual ownership; no request, quantity or lifecycle is replaced.
      const meter: ContextMeter = Reflect.get(f.ctx.get('shutter')!, 'meter'), count = meter.countRequest
      let cut: number | undefined, fixedMessages: string | undefined, actual: ReturnType<ContextMeter['countRequest']> | undefined
      const observed = vi.spyOn(meter, 'countRequest').mockImplementationOnce(function (this: ContextMeter, ...args) {
        cut = f.agent.session.seq; fixedMessages = JSON.stringify(args[0].messages)
        f.agent.session.append('user/message', maintenanceInput(lateText), { surfaceOp: 'append' })
        actual = Reflect.apply(count, this, args)
        return actual
      })
      try {
        await f.generate(inbox)
        expect(observed).toHaveBeenCalled()
        expect(cut).toBeDefined(); expect(actual).toBeDefined()
        await actual!.actual
        const after = await f.overview(), same = (await f.blocks())[0]!
        expect(after.quality.current!.inputTokens).toBe(await actual!)
        expect(fixedMessages).not.toContain(lateText); expect(fixedMessages).not.toContain(inbox)
        const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
        expect(sent).toContain(lateText); expect(sent).toContain(inbox)
        expect(JSON.stringify(f.agent.session.deriveMessages())).toContain(lateText)
        const db = await maintenanceReadDatabase(f)
        try {
          const source = db.prepare(`SELECT raw.seq,raw.eventType,measurement.kind FROM local_measurements AS measurement
            JOIN raw_events AS raw ON raw.activityId=measurement.dependsOnActivityId WHERE measurement.activityId=?`).get(after.quality.current!.activityId)!
          expect(source.kind).toBe('context'); expect(source.seq).toBe(BigInt(cut!) - 1n)
          expect(db.prepare('SELECT eventType FROM raw_events WHERE seq=?').get(cut!)!.eventType).toBe('user/message')
        } finally { db.close() }
        expect(same.sample).toEqual(block.sample)
        expect(same.candidateMeasurementActivityId).toBe(block.candidateMeasurementActivityId)
      } finally { observed.mockRestore() }
    } finally { await f.dispose() }
  })

  it.each(['precheck', 'local-entry'] as const)('preserves the original late %s SQL failure, prior facts and pending responsibility, and blocks every later model', async kind => {
    const f = await fixture(), actuals: Promise<unknown>[] = []
    const name = kind === 'precheck' ? 'public_context_failure' : 'public_entry_failure'
    const message = kind === 'precheck' ? 'fixed precheck storage refused' : 'fixed local entry storage refused'
    const sql = `CREATE TRIGGER ${name} BEFORE INSERT ON local_measurements WHEN NEW.kind='${kind === 'precheck' ? 'context' : 'call'}' BEGIN SELECT RAISE(ABORT,'${message}');END`
    let command: ReturnType<typeof pauseMaintenanceCommit> | undefined, db: Awaited<ReturnType<typeof maintenanceFaultDatabase>> | undefined
    let installed = false, failure: { cause: unknown } | undefined
    try {
      const block = await prepared(f)
      command = pauseMaintenanceCommit(f, kind === 'precheck' ? 'accept-precheck' : 'accept-local-call-entry')
      const first = f.generate('the issued real SQL fails after its caller cancelled'); actuals.push(first)
      await waitForExecution(command.entered, AbortSignal.timeout(10000))
      db = await maintenanceFaultDatabase(f)
      const local = db.prepare('SELECT * FROM local_measurements ORDER BY activityId').all()
      const provider = db.prepare('SELECT * FROM provider_measurements ORDER BY activityId').all()
      const waiting = db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId,routeId,priceActivityId,tierOrdinal').all()
      const end = db.prepare('SELECT startActivityId,endActivityId FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1').get()!
      if (kind === 'local-entry') {
        expect(end.endActivityId!).not.toBeNull()
        expect(db.prepare('SELECT activityId FROM provider_measurements WHERE dependsOnActivityId=?').get(end.endActivityId!)).toBeDefined()
        expect(db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=?').all(end.startActivityId!)).toEqual([{ calculator: 'local' }])
      }
      db.exec(sql); installed = true
      const trace = f.trace.slice()
      f.agent.cancel({ kind: 'user' })
      command.release(); await command.close()
      await f.generate('a hard accounting failure must block the next actual provider')
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow(message)
      expect(f.trace).toEqual(trace)
      expect(db.prepare('SELECT * FROM local_measurements ORDER BY activityId').all()).toEqual(local)
      expect(db.prepare('SELECT * FROM provider_measurements ORDER BY activityId').all()).toEqual(provider)
      expect(db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId,routeId,priceActivityId,tierOrdinal').all()).toEqual(waiting)
      expect(db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=?').get(block.blockNumber)!.candidateMeasurementActivityId)
        .toBe(BigInt(block.candidateMeasurementActivityId!))
      if (kind === 'local-entry') expect(db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=?').all(end.startActivityId!)).toEqual([{ calculator: 'local' }])
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      const cleanup: unknown[] = []
      try { await command?.close() } catch (cause: unknown) { cleanup.push(cause) }
      for (const result of await Promise.allSettled(actuals)) if (result.status === 'rejected') cleanup.push(result.reason as unknown)
      if (db !== undefined) {
        try { if (installed) {
          if (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) throw new Error('The test-owned economics fault trigger changed or disappeared')
          db.exec(`DROP TRIGGER ${name}`)
        } } catch (cause: unknown) { cleanup.push(cause) }
        try { db.close() } catch (cause: unknown) { cleanup.push(cause) }
      }
      try { await f.dispose() } catch (cause: unknown) { cleanup.push(cause) }
      if (cleanup.length !== 0) {
        const errors = [...new Set([...(failure === undefined ? [] : [failure.cause]), ...cleanup])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'Fixed economics test and actual cleanup failed', { cause: failure === undefined ? errors[0] : failure.cause })
      }
    }
  })
})
