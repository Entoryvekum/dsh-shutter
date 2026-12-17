import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { waitForExecution } from '../src/runtime/execution.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { maintenanceInput, maintenancePublicFixture as fixture, maintenanceReadDatabase } from './maintenance-public-fixture.js'
import { defineContentToolFixture } from './tool-fixture.js'

/** Pure inspection preserves even an explicitly thrown undefined/null; it creates no
 * substitute cause, execution owner or exit proof. */
function thrown(work: () => unknown): { cause: unknown } {
  try { work() } catch (cause: unknown) { return { cause } }
  throw new Error('Expected the actual failed occurrence to reject another entry')
}

describe('context barriers through actual authorization, checkpoint and receipt', () => {
  it('holds generation and queued steering behind the real carrier checkpoint, then uses the published view without editing its source', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let running: Promise<void> | undefined
    try {
      await f.seed()
      const raw = f.agent.session.snapshotEvents(), original = structuredClone(raw), calls = f.adapter.requests.length, before = await f.overview()
      let checkpoints = 0
      const stop = f.ctx.on('session/flush', async session => {
        if (session === f.agent.session && readShutterReplacement(session.snapshotEvents().at(-1)!) !== undefined) {
          checkpoints++; entered.resolve(); await release.promise
        }
      })
      try {
        f.ctx.shutter.requestRollover(f.agent.session); running = f.generate('UNIQUE_INBOX_WAITING_FOR_RECEIPT')
        await waitForExecution(entered.promise, AbortSignal.timeout(10000))
        f.agent.followup(maintenanceInput('UNIQUE_QUEUED_STEERING_WAITING_FOR_RECEIPT'))
        await setImmediate()
        expect(f.adapter.requests).toHaveLength(calls); expect(f.replacements()).toHaveLength(1)
        // Finite diagnostics do not await the reserved receipt ticket or count a live
        // carrier as accepted. The real Driver owns the still-issued checkpoint.
        const db = await maintenanceReadDatabase(f)
        try {
          const d = db.prepare('SELECT activityId,beforeMeasurementActivityId m,beforeAdoptionActivityId a FROM decisions').get()!
          expect(Number(d.activityId)).toBeLessThan(Number(d.m)); expect(Number(d.m)).toBeLessThan(Number(d.a))
          expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
          expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(1n)
          expect(db.prepare('SELECT completedCompressions n FROM session_statistics').get()!.n).toBe(BigInt(before.statistics.completedCompressions))
        } finally { db.close() }
        release.resolve(); await running
        expect(checkpoints).toBe(1); expect(f.adapter.requests).toHaveLength(calls + 2)
        const sent = JSON.stringify(f.adapter.requests.slice(calls).map(request => request.messages))
        expect(sent).toContain('Prepared public Runtime summary.')
        expect(sent).toContain('UNIQUE_INBOX_WAITING_FOR_RECEIPT'); expect(sent).toContain('UNIQUE_QUEUED_STEERING_WAITING_FOR_RECEIPT')
        expect(sent).not.toContain('UNIQUE RAW BLOCK 1 ')
        expect(f.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(original)
        const detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: (await f.decisions())[0]!.startActivityId })
        expect(detail.decision!.authorizedBlockNumbers).toEqual([1]); expect(detail.decision!.receipts).toHaveLength(1)
        expect((await f.overview()).statistics.completedCompressions).toBe(before.statistics.completedCompressions + 1)
      } finally { release.resolve(); await Promise.allSettled(running === undefined ? [] : [running]); stop() }
    } finally { await f.dispose() }
  })

  it.each(['unavailable', 'rejected'] as const)('leaves the actual authorization pending when its application checkpoint is %s and blocks every later model', async mode => {
    const f = await fixture(), checkpointFailure = new Error('actual application durability listener refused')
    let flush: ReturnType<typeof vi.spyOn> | undefined
    try {
      await f.seed(); const calls = f.adapter.requests.length, actual = f.ctx.sessions.flush
      let intercepted = false
      // Public checkpoint boundary fault only; every unrelated checkpoint keeps its
      // actual implementation. False is unavailable, never a successful durability proof.
      flush = vi.spyOn(f.ctx.sessions, 'flush').mockImplementation(function(this: typeof f.ctx.sessions, session) {
        if (!intercepted && session === f.agent.session && readShutterReplacement(session.snapshotEvents().at(-1)!) !== undefined) {
          intercepted = true
          return mode === 'unavailable' ? Promise.resolve(false) : Promise.reject(checkpointFailure)
        }
        return Reflect.apply(actual, this, [session])
      })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('the genuine authorized application cannot checkpoint')
      expect(intercepted).toBe(true); expect(f.replacements()).toHaveLength(1)
      const failure = thrown(() => f.ctx.shutter.requestRollover(f.agent.session))
      if (mode === 'rejected') expect(failure.cause).toBe(checkpointFailure)
      else expect(failure.cause).toMatchObject({ message: expect.stringContaining('no actual durability listener') })
      const trace = f.trace.slice()
      await f.generate('a later entry cannot bypass a failed checkpoint')
      expect(f.trace).toEqual(trace); expect(f.adapter.requests).toHaveLength(calls)
      expect(thrown(() => f.ctx.shutter.requestRollover(f.agent.session)).cause).toBe(failure.cause)
      await f.stop()
      const db = await maintenanceReadDatabase(f)
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM authorized_applications').get()!.n).toBe(1n)
        expect(db.prepare('SELECT beforeMeasurementActivityId m FROM decisions').get()!.m).not.toBeNull()
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(1n)
      } finally { db.close() }
    } finally { flush?.mockRestore(); await f.dispose() }
  })

  it.each([undefined, null, new Error('first actual receipt send failure')])('preserves the first arbitrary receipt rejection through later real entries: %s', async cause => {
    const f = await fixture()
    let stopSend: (() => void) | undefined
    try {
      await f.seed(); const calls = f.adapter.requests.length
      if (cause instanceof Error) {
        const retry = await import(import.meta.resolve('@deepseek-ai/dsh-llm-retry')) as { name: string; inject: string[]; apply(ctx: Context): void }
        await f.ctx.plugin(retry)
        vi.spyOn(f.adapter, 'providerRetryPolicy').mockReturnValue({ mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 })
        // SDK fixes policy at genuine registration, not at the next adapter invocation.
        f.ctx.llm.registerAdapter(['core-failure-always'], f.adapter)
        f.agent.model.select({ provider: 'core-failure-always', model: 'fixed' })
      }
      let intercepted = false
      // The selected real receipt is rejected before forwarding. Other commands keep
      // their original payload/order; retiring this test observer grants no worker exit proof.
      stopSend = f.sql.watch({ beforeSend(command) {
        if (!intercepted && command.kind === 'accept-replacement') { intercepted = true; throw cause }
      } })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('the actual receipt transport rejects its original value')
      expect(intercepted).toBe(true); expect(f.replacements()).toHaveLength(1)
      expect(thrown(() => f.ctx.shutter.requestRollover(f.agent.session)).cause).toBe(cause)
      await f.generate('a later entry cannot replace the original cause')
      expect(thrown(() => f.ctx.shutter.requestRollover(f.agent.session)).cause).toBe(cause)
      expect(f.adapter.requests).toHaveLength(calls)
      await f.stop()
      const db = await maintenanceReadDatabase(f)
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(1n)
      } finally { db.close() }
    } finally { stopSend?.(); await f.dispose() }
  })

  it('keeps a real request-configuration failure and independent ordinary SQL send failure before any provider dispatch', async () => {
    const f = await fixture(), A = new Error('real request configuration A'), B = new Error('real ordinary SQL send B')
    let stopSend: (() => void) | undefined, stop: (() => void) | undefined
    try {
      await f.seed(); const calls = f.adapter.requests.length, errors: unknown[] = []
      let issued = false
      stopSend = f.sql.watch({ beforeSend(command) {
        if (!issued && command.kind === 'accept-precheck') { issued = true; throw B }
      } })
      stop = f.ctx.on('agent/request', () => { throw A })
      f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      await f.generate('both already issued precheck and configuration must retire')
      expect(issued).toBe(true); expect(f.adapter.requests).toHaveLength(calls)
      expect(errors).toHaveLength(1); expect(errors[0]).toBeInstanceOf(AggregateError)
      expect((errors[0] as AggregateError).errors).toEqual([B, A])
      expect(thrown(() => f.ctx.shutter.requestRollover(f.agent.session)).cause).toBe(B)
    } finally { stop?.(); stopSend?.(); await f.dispose() }
  })

  it('leaves ordinary provider failure to the actual SDK always retry policy without latching a Shutter core fault', async () => {
    const f = await fixture()
    try {
      await f.seed(); const calls = f.adapter.requests.length
      const retry = await import(import.meta.resolve('@deepseek-ai/dsh-llm-retry')) as { name: string; inject: string[]; apply(ctx: Context): void }
      await f.ctx.plugin(retry)
      vi.spyOn(f.adapter, 'providerRetryPolicy').mockReturnValue({ mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 })
      f.ctx.llm.registerAdapter(['ordinary-retry'], f.adapter)
      f.agent.model.select({ provider: 'ordinary-retry', model: 'fixed' })
      const stream = vi.mocked(f.adapter.stream).getMockImplementation()!
      vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
        f.trace.push('foreground'); f.adapter.requests.push(request)
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'ordinary transient provider failure' } } }
      }).mockImplementation(stream)
      const errors: unknown[] = []; f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      await f.generate('ordinary SDK retry is still permitted')
      expect(f.adapter.requests).toHaveLength(calls + 2); expect(errors).toEqual([])
      expect(f.agent.session.snapshotEvents().filter(event => event.type === 'llm/retry-started')).toHaveLength(1)
      expect((await f.overview()).counts.filter(row => row.purpose === 'foreground').reduce((sum, row) => sum + row.calls, 0)).toBe(calls + 2)
      await f.generate('the same Runtime is healthy after provider retry')
      expect(f.adapter.requests).toHaveLength(calls + 3); expect(errors).toEqual([])
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('drains already admitted parallel tools with their actual results while a background error gates queued steering until silence really commits', async () => {
    const entered = Promise.withResolvers<void>(), releaseSummary = Promise.withResolvers<void>(), tools = Promise.withResolvers<void>()
    const releaseA = Promise.withResolvers<void>(), releaseB = Promise.withResolvers<void>(), panel = Promise.withResolvers<void>(), choice = Promise.withResolvers<'silence'>()
    const signals: AbortSignal[] = [], bodies: string[] = [], results = Promise.withResolvers<void>()
    const f = await fixture({ seedRepetitions: 11000, setup: host => host.ctx.tools.register(defineContentToolFixture({
      name: 'work', description: 'actual parallel tool drain', parameters: { id: { type: 'string', required: true } }, isConcurrencySafe: () => true,
      async execute({ id }, execution) {
        bodies.push(id); signals.push(execution.signal); if (bodies.length === 2) tools.resolve()
        await (id === 'a' ? releaseA.promise : releaseB.promise)
        if (id === 'b') throw new Error('ACTUAL_TOOL_B_FAILURE')
        return [{ type: 'text', text: 'ACTUAL_TOOL_A_RESULT' }]
      },
    })) })
    const actuals: Promise<unknown>[] = []
    try {
      f.setHook(async (_request, kind) => { if (kind === 'preparation') { entered.resolve(); await releaseSummary.promise; throw new LlmError('actual background collection failed', 'AUTH') } })
      await f.seed(); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const error = f.ctx.on('shutter/maintenance-error', async () => { panel.resolve(); return choice.promise })
      let resultCount = 0
      const notification = f.ctx.on('session/event', (session, event) => {
        if (session === f.agent.session && event.type === 'tool/result' && ++resultCount === 2) results.resolve()
      })
      try {
        vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
          f.trace.push('foreground'); f.adapter.requests.push(request)
          for (const [index, id] of ['a', 'b'].entries()) yield { type: 'block-end', index,
            block: { type: 'tool-call', id: ToolCallId(id), name: 'work', arguments: JSON.stringify({ id }) } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })
        f.agent.followup(maintenanceInput('run the two genuine tools'))
        await waitForExecution(tools.promise, AbortSignal.timeout(10000))
        const calls = f.adapter.requests.length
        releaseSummary.resolve(); await waitForExecution(panel.promise, AbortSignal.timeout(10000))
        f.agent.followup(maintenanceInput('STEERING_AFTER_ACTUAL_BACKGROUND_ERROR'))
        expect(signals.every(signal => !signal.aborted)).toBe(true)
        releaseA.resolve(); await setImmediate(); expect(f.adapter.requests).toHaveLength(calls)
        releaseB.resolve(); await waitForExecution(results.promise, AbortSignal.timeout(10000)); await setImmediate()
        expect(bodies).toEqual(['a', 'b']); expect(signals.every(signal => !signal.aborted)).toBe(true)
        expect(f.adapter.requests).toHaveLength(calls)
        const saved = f.agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
        expect(saved).toHaveLength(2)
        expect(JSON.stringify(saved[0])).toContain('ACTUAL_TOOL_A_RESULT'); expect(saved[0]!.data.message.isError).not.toBe(true)
        expect(JSON.stringify(saved[1])).toContain('ACTUAL_TOOL_B_FAILURE'); expect(saved[1]!.data.message.isError).toBe(true)
        choice.resolve('silence')
        const idle = f.agent.whenIdle(); actuals.push(idle); await idle
        expect((await f.overview()).maintenance.mode).toBe('silenced')
        expect(f.adapter.requests.length).toBeGreaterThan(calls)
        const sent = JSON.stringify(f.adapter.requests.slice(calls).map(request => request.messages))
        expect(sent).toContain('ACTUAL_TOOL_A_RESULT'); expect(sent).toContain('ACTUAL_TOOL_B_FAILURE')
        expect(sent).toContain('STEERING_AFTER_ACTUAL_BACKGROUND_ERROR'); expect(f.replacements()).toEqual([])
      } finally { choice.resolve('silence'); releaseA.resolve(); releaseB.resolve(); notification(); error() }
    } finally { releaseSummary.resolve(); releaseA.resolve(); releaseB.resolve(); choice.resolve('silence'); await Promise.allSettled(actuals); vi.restoreAllMocks(); await f.dispose() }
  })
})
