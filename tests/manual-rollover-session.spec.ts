import { testSession } from './test-session.js'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { type Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { maintenancePublicFixture as fixture, maintenanceInput as input, pauseMaintenanceCommit, maintenanceFaultDatabase, maintenanceReadDatabase } from './maintenance-public-fixture.js'

/** Public intent only. Actual Runtime owns all calls, measurements, SQL completion and receipts. */
describe('manual intent consumed only at a real request boundary', () => {
  it('keeps genuine sealed sources unprotected and ordinary before any manual intent', async () => {
    const f = await fixture()
    try {
      await f.seed()
      const block = (await f.blocks())[0]!
      expect(block.sealActivityId).not.toBeNull(); expect(block.summary).toBeNull()
      expect(block.protection).toEqual({ latestUserInputActivityId: null, openToolCallIds: [] })
      expect(f.adapter.maintenanceRequests).toEqual([]); expect(f.replacements()).toEqual([])
    } finally { await f.dispose() }
  })

  it('consumes an unexpired no-op rather than preserving it for a future expiry', async () => {
    const f = await fixture({ summaryLevel: 1, fixedCost: 1_000_000 })
    try {
      await f.seed(); f.selectModel('costly')
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('prepare while young')
      const young = (await f.blocks())[0]!
      expect(young.summary).not.toBeNull(); expect(young.expiryActivityId).toBeNull()
      expect(young.representation).toBe('raw'); expect(await f.decisions()).toEqual([])
      await f.generate('later original work '.repeat(2500))
      // Known precheck I is fixed before this turn appends its inbox body. The next
      // healthy request accepts that completed original prefix; Overview never remeasures.
      await f.generate('observe the completed original work at its next precheck')
      const expired = (await f.blocks())[0]!, overview = await f.overview()
      expect(overview.foregroundHistory!.reading.tokens - young.rating!.ratedAtTokens).toBeGreaterThanOrEqual(4000)
      expect(expired.expiryActivityId).not.toBeNull(); expect(expired.representation).toBe('raw')
      expect(await f.decisions()).toEqual([])
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('new click after expiry')
      expect((await f.blocks())[0]!.representation).toBe('reduced')
    } finally { await f.dispose() }
  })

  it('consumes force on a fresh empty session without click IO or a fake historical header', async () => {
    const f = await fixture()
    try {
      const raw = f.agent.session.snapshotEvents(), calls = f.trace.slice()
      f.ctx.shutter.requestRollover(f.agent.session)
      expect(f.agent.session.snapshotEvents()).toBe(raw); expect(f.trace).toEqual(calls)
      await f.generate('first input')
      expect(f.adapter.requests).toHaveLength(1); expect(f.adapter.maintenanceRequests).toEqual([])
      expect(f.agent.session.snapshotEvents().filter(event => event.type === 'request/header')).toHaveLength(1)
      expect(f.replacements()).toEqual([])
    } finally { await f.dispose() }
  })

  it('leaves an in-flight model stream intact and runs force only before the following request', async () => {
    const f = await fixture({ fixedCost: 1_000_000 }), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let runningSignal: AbortSignal | undefined, sent = '', once = true
    try {
      await f.seed()
      f.setHook(async (request, kind) => {
        if (kind === 'foreground' && once) { once = false; runningSignal = request.signal; sent = JSON.stringify(request.messages); entered.resolve(); await release.promise }
      })
      f.agent.followup(input('ongoing stream')); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const raw = f.agent.session.snapshotEvents()
      f.ctx.shutter.requestRollover(f.agent.session)
      f.ctx.shutter.requestRollover(f.agent.session)
      expect(runningSignal!.aborted).toBe(false); expect(f.agent.session.snapshotEvents()).toBe(raw)
      release.resolve(); await f.agent.whenIdle()
      expect(sent).toContain('UNIQUE RAW BLOCK 1'); expect((await f.blocks())[0]!.representation).toBe('raw')
      await f.generate()
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      expect(f.trace.filter(kind => kind === 'decision')).toHaveLength(1)
      expect(f.replacements()).toHaveLength(1)
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
    } finally { release.resolve(); await f.dispose() }
  })

  it('does not abort an executing real tool and preserves its result through the next-request replacement', async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let runningSignal: AbortSignal | undefined
    const f = await fixture({ fixedCost: 1_000_000, setup: host => host.ctx.tools.register(defineContentToolFixture({
      name: 'work', description: 'manual intent during actual work', parameters: {},
      async execute(_args, execution) { runningSignal = execution.signal; entered.resolve(); await release.promise; return [{ type: 'text', text: 'ACTUAL TOOL RESULT' }] },
    })) })
    try {
      await f.seed()
      vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
        f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('manual-work'), name: 'work', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })
      const errors: unknown[] = []; f.ctx.on('agent/error', ({ error }) => { errors.push(error) })
      f.agent.followup(input('run work')); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      f.ctx.shutter.requestRollover(f.agent.session); expect(runningSignal!.aborted).toBe(false)
      release.resolve(); await f.agent.whenIdle()
      expect(errors).toEqual([]); expect((await f.blocks())[0]!.representation).toBe('reduced')
      const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(sent).toContain('ACTUAL TOOL RESULT'); expect(sent).not.toContain('UNIQUE RAW BLOCK 1')
      expect(f.agent.session.snapshotEvents().filter(event => event.type === 'tool/result')).toHaveLength(1)
    } finally { release.resolve(); vi.restoreAllMocks(); await f.dispose() }
  })

  it('preserves pending intent when the actual managed model route has no configured call price', async () => {
    const f = await fixture({ fixedCost: 1_000_000 })
    try {
      await f.seed(); const calls = f.adapter.requests.length
      f.selectModel('unknown'); f.ctx.shutter.requestRollover(f.agent.session); await f.generate()
      expect(f.adapter.requests).toHaveLength(calls); expect(f.replacements()).toEqual([])
      f.selectModel('costly'); await f.generate()
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      expect(f.adapter.requests).toHaveLength(calls + 1)
    } finally { await f.dispose() }
  })
})

describe('manual intent identity and durable completion', () => {
  it('rejects a session before its real initialization occurrence has been accepted', async () => {
    let observed = false
    const f = await fixture({ setup: host => host.ctx.on('agent/created', ({ agent }) => {
      observed = true; expect(() => host.ctx.shutter.requestRollover(agent.session)).toThrow()
    }, { prepend: true }) })
    try { expect(observed).toBe(true) } finally { await f.dispose() }
  })

  it('rejects a foreign same-id Session and ownership that has really closed', async () => {
    const f = await fixture()
    try {
      const service = f.ctx.shutter
      expect(() => service.requestRollover(testSession(f.agent.session.id))).toThrow()
      await f.stop()
      expect(() => service.requestRollover(f.agent.session)).toThrow()
    } finally { await f.dispose() }
  })

  it('does not persist an idle command, while a new command after restart still executes', async () => {
    const f = await fixture({ fixedCost: 1_000_000 }), reopened: Awaited<ReturnType<typeof fixture>>[] = []
    try {
      await f.seed(); const raw = f.agent.session.snapshotEvents()
      f.ctx.shutter.requestRollover(f.agent.session); expect(f.agent.session.snapshotEvents()).toBe(raw)
      await f.stop()
      const restored = await fixture({ root: f.root, resume: true, fixedCost: 1_000_000 }); reopened.push(restored)
      await restored.generate('ordinary request after restart')
      expect(restored.adapter.maintenanceRequests).toEqual([]); expect((await restored.blocks())[0]!.representation).toBe('raw')
      restored.ctx.shutter.requestRollover(restored.agent.session); await restored.generate('new click after restart')
      expect((await restored.blocks())[0]!.representation).toBe('reduced')
      expect(JSON.stringify(restored.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
    } finally { for (const value of reopened) await value.dispose(); await f.dispose() }
  })

  it('restores completed forced receipts without repeating the model decision or replacement', async () => {
    const f = await fixture({ fixedCost: 1_000_000 }), reopened: Awaited<ReturnType<typeof fixture>>[] = []
    try {
      await f.seed(); f.ctx.shutter.requestRollover(f.agent.session); await f.generate('forced actual compression')
      const block = (await f.blocks())[0]!, raw = f.agent.session.snapshotEvents(), decisions = await f.decisions()
      expect(block.representation).toBe('reduced'); expect(f.replacements()).toHaveLength(1)
      await f.stop()
      const restored = await fixture({ root: f.root, resume: true, fixedCost: 1_000_000 }); reopened.push(restored)
      const after = (await restored.blocks())[0]!
      expect(after.representation).toBe('reduced'); expect(after.rating).toEqual(block.rating)
      expect(restored.adapter.maintenanceRequests).toEqual([]); expect(await restored.decisions()).toEqual(decisions)
      await restored.generate('continue after restart')
      expect(restored.replacements()).toHaveLength(1)
      expect(restored.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(raw)
    } finally { for (const value of reopened) await value.dispose(); await f.dispose() }
  })
})

describe('accepted manual writes and real lifecycle cancellation', () => {
  it.each(['success', 'failure', 'dispose'] as const)('retains only committed original facts after a late %s at the actual decision command', async outcome => {
    const f = await fixture(), commit = pauseMaintenanceCommit(f, 'complete-decision')
    let fault: Awaited<ReturnType<typeof maintenanceFaultDatabase>> | undefined, installed = false
    let failure: { cause: unknown } | undefined
    const trigger = "CREATE TRIGGER public_decision_failure BEFORE INSERT ON decisions BEGIN SELECT RAISE(ABORT,'late manual decision write failed');END"
    const pending: Promise<unknown>[] = []
    try {
      await f.seed(); const foreground = f.adapter.requests.length
      f.ctx.shutter.requestRollover(f.agent.session); f.agent.followup(input('cancel while the decision command is accepted'))
      await waitForExecution(commit.entered, AbortSignal.timeout(10000))
      if (outcome === 'failure') {
        // The real source/model/end/fees have already settled. Only this exact reserved
        // decision command is held, so the injector cannot pollute earlier source health.
        fault = await maintenanceFaultDatabase(f)
        fault.exec(trigger); installed = true // Test-owned DDL exists only after this call succeeds.
      }
      f.agent.cancel({ kind: 'user' })
      expect(f.replacements()).toEqual([]); expect(f.adapter.requests).toHaveLength(foreground)
      if (outcome === 'dispose') {
        const closing = f.stop(); pending.push(closing)
        commit.release(); await closing
        fault = await maintenanceReadDatabase(f)
        expect(fault.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(1n)
        expect(fault.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
        expect(fault.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(1n)
        expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow()
      } else {
        const next = f.generate('next request without another click'); pending.push(next)
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(f.adapter.requests).toHaveLength(foreground)
        commit.release(); await next
        if (outcome === 'failure') {
          expect(fault!.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
          expect(fault!.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
          expect(f.adapter.requests).toHaveLength(foreground)
          expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('late manual decision write failed')
        } else {
          expect((await f.blocks())[0]!.representation).toBe('reduced')
          expect(f.adapter.requests).toHaveLength(foreground + 1)
          expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
          expect(f.trace.filter(kind => kind === 'decision')).toHaveLength(1)
        }
      }
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      // Release this exact issued command and join actual consumers before the finite
      // injector/host close. Cleanup errors cannot replace the original test/work cause.
      const cleanup: unknown[] = []
      try { await commit.close() } catch (cause: unknown) { cleanup.push(cause) }
      for (const result of await Promise.allSettled(pending)) if (result.status === 'rejected') cleanup.push(result.reason as unknown)
      if (fault !== undefined) {
        try {
          if (installed) {
            const own = fault.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='public_decision_failure'").get()
            if (own?.sql !== trigger) throw new Error('The test-owned decision fault trigger changed or disappeared')
            fault.exec('DROP TRIGGER public_decision_failure')
          }
        } catch (cause: unknown) { cleanup.push(cause) }
        try { fault.close() } catch (cause: unknown) { cleanup.push(cause) }
      }
      try { await f.dispose() } catch (cause: unknown) { cleanup.push(cause) }
      if (cleanup.length !== 0) {
        const errors = [...new Set([...(failure === undefined ? [] : [failure.cause]), ...cleanup])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'Manual public operation and actual cleanup failed', { cause: failure === undefined ? errors[0] : failure.cause })
      }
    }
  })
})
