import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import { activityId } from '../src/storage/primitives.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'
import type { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'
import { maintenancePublicFixture as fixture, maintenanceReadDatabase } from './maintenance-public-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** A fresh test target only: real C/failed D and explicit user silence install the actual
 * fixed interval. No old boundary input/result or private current object is constructed. */
async function prepared(f: Fixture) {
  await f.seed()
  const stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('retain original boundary evidence', 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('complete the original preparation before testing recovery') }
  finally { f.setHook(undefined); stop() }
  expect((await f.overview()).maintenance.mode).toBe('silenced')
  return (await f.blocks())[0]!
}

/** The exact fixture's actual command is rejected before forwarding. Other targets and
 * original protocol/actuals remain untouched; observer retirement is not an exit proof. */
function rejectOneEntry(sql: RuntimeSqlWorkerFixture,
  kind: 'accept-provider-call-entry' | 'accept-local-call-entry', cause: Error) {
  const entered = Promise.withResolvers<void>()
  let issued = false
  const restore = sql.watch({ beforeSend(command) {
    if (!issued && command.kind === kind) { issued = true; entered.resolve(); throw cause }
  } })
  return { entered: entered.promise, restore, wasIssued: () => issued }
}

describe('fixed public precheck sources and durable recovery boundaries', () => {
  it('keeps the original I immutable while force awaits a late summary, then uses that summary explicitly without moving the task or Native plan basis', async () => {
    const f = await fixture({ seedRepetitions: 11000 }), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let running: Promise<void> | undefined, observe: ReturnType<typeof vi.spyOn> | undefined
    try {
      f.setHook(async (_request, kind) => { if (kind === 'preparation') { entered.resolve(); await release.promise } })
      await f.seed(); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const source = (await f.summaries()).find(task => task.endActivityId === null)!, original = (await f.blocks())[0]!
      const previous = (await f.settleForeground(f.agent)).quality.current!.activityId
      const meter: ContextMeter = Reflect.get(f.ctx.get('shutter')!, 'meter'), count = meter.countRequest
      const measured = Promise.withResolvers<void>()
      let native: ReturnType<ContextMeter['countRequest']> | undefined, messages: string | undefined
      observe = vi.spyOn(meter, 'countRequest').mockImplementationOnce(function(this: ContextMeter, ...args) {
        messages = JSON.stringify(args[0].messages)
        const actual = Reflect.apply(count, this, args); native = actual
        void actual.then(() => measured.resolve(), (cause: unknown) => measured.reject(cause))
        return actual
      })
      const inbox = 'UNIQUE_FORCE_INBOX_AFTER_FIXED_ORDINARY_INPUT'
      f.ctx.shutter.requestRollover(f.agent.session); running = f.generate(inbox)
      await waitForExecution(measured.promise, AbortSignal.timeout(10000))
      // A product read may still see the previous committed precheck while Native
      // finishes outside SQL. Await this real adoption, not the healthy summary.
      const fixed = (await readCommittedView(f.ctx, f.agent.id, f.overview,
        overview => overview.quality.current!.activityId > previous)).quality.current!
      expect((await f.summaries()).find(task => task.startActivityId === source.startActivityId)!.endActivityId).toBeNull()
      expect(fixed.inputTokens).toBe(await native!); expect(messages).toContain('UNIQUE RAW BLOCK 1 ')
      expect(messages).not.toContain('Prepared public Runtime summary.'); expect(messages).not.toContain(inbox)
      const db = await maintenanceReadDatabase(f)
      let row: unknown
      try { row = db.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(fixed.activityId) } finally { db.close() }
      release.resolve(); await running; await native!.actual
      const completed = (await f.summaries()).find(task => task.startActivityId === source.startActivityId)!, task = (await f.decisions()).at(-1)!
      const decision = (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })).decision!
      expect(task.contextMeasurementActivityId).toBe(fixed.activityId)
      expect(decision.plan!.basisActivityId).toBe(fixed.basisActivityId)
      expect(completed.endActivityId).toBeGreaterThan(fixed.activityId)
      expect(decision.authorizedBlockNumbers).toEqual([1]); expect(decision.receipts.map(receipt => receipt.blockNumber)).toEqual([1])
      const after = await maintenanceReadDatabase(f)
      try {
        expect(after.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(fixed.activityId)).toEqual(row)
        const samples = after.prepare('SELECT rawContextTokens FROM block_measurements WHERE blockNumber=? AND contextMeasurementActivityId=? AND ratingActivityId=?')
          .all(original.blockNumber, fixed.activityId, completed.endActivityId!)
        expect(samples).toEqual([{ rawContextTokens: BigInt(fixed.inputTokens) }])
      } finally { after.close() }
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain(inbox)
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('Prepared public Runtime summary.')
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
    } finally { release.resolve(); observe?.mockRestore(); try { await running } finally { await f.dispose() } }
  })

  it('survives two real interrupted cold calculator recoveries, preserves fixed samples and only publishes after the original pending entry completes once', async () => {
    const f = await fixture(), opened: Fixture[] = []
    let fault: ReturnType<typeof rejectOneEntry> | undefined
    try {
      const block = await prepared(f), counts = (await f.overview()).counts
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      stream.mockImplementation(async function* (request) {
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield* Reflect.apply(original, f.adapter, [request])
      })
      const A = new Error('original pending provider send failed')
      fault = rejectOneEntry(f.sql, 'accept-provider-call-entry', A)
      const failed = Promise.withResolvers<void>()
      const stopFailure = f.ctx.on('shutter/maintenance-state-changed', session => { if (session === f.agent.session && fault?.wasIssued()) failed.resolve() })
      await f.generate('the real call end commits before either independent calculator')
      await waitForExecution(fault.entered, AbortSignal.timeout(10000)); await waitForExecution(failed.promise, AbortSignal.timeout(10000)); stopFailure()
      expect(fault.wasIssued()).toBe(true)
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow(A.message)
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      await f.stop(); fault.restore(); fault = undefined
      const db = await maintenanceReadDatabase(f)
      let end: Record<string, SQLOutputValue>, samples: Record<string, SQLOutputValue>[]
      try {
        end = db.prepare('SELECT startActivityId,endActivityId FROM foreground_requests ORDER BY startActivityId DESC LIMIT 1').get()!
        samples = db.prepare('SELECT * FROM block_measurements ORDER BY activityId').all()
        expect(end.endActivityId).not.toBeNull()
        expect(db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(end.startActivityId!))
          .toEqual([{ calculator: 'local' }, { calculator: 'provider' }])
      } finally { db.close() }
      let provider: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        const B = new Error(`cold local send interrupted ${attempt + 1}`), notices: unknown[] = []
        let adapter: Fixture['adapter'] | undefined
        const injections: ReturnType<typeof rejectOneEntry>[] = []
        await expect(fixture({ root: f.root, resume: true, setup: (host, sql) => {
          injections.push(rejectOneEntry(sql, 'accept-local-call-entry', B))
          adapter = host.adapter
          host.ctx.on('shutter/runtime-read-change', notice => { if (notice.kind === 'published') notices.push(notice) })
        } })).rejects.toThrow(B.message)
        expect(injections).toHaveLength(1); fault = injections[0]!
        expect(fault.wasIssued()).toBe(true); fault.restore(); fault = undefined
        expect(notices).toEqual([]); expect(adapter!.requests).toEqual([]); expect(adapter!.maintenanceRequests).toEqual([])
        const read = await maintenanceReadDatabase(f)
        try {
          const accepted = read.prepare('SELECT * FROM provider_measurements WHERE dependsOnActivityId=?').get(end.endActivityId!)
          if (attempt === 0) provider = accepted
          else expect(accepted).toEqual(provider)
          expect(accepted).toMatchObject({ uncachedInput: 5n, output: 2n })
          expect(read.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=?').all(end.startActivityId!)).toEqual([{ calculator: 'local' }])
          expect(read.prepare('SELECT * FROM block_measurements ORDER BY activityId').all()).toEqual(samples)
        } finally { read.close() }
      }
      const restored = await fixture({ root: f.root, resume: true }); opened.push(restored)
      const detail = await restored.ctx.shutter.readCallDetails(restored.agent.id, { kind: 'call', startActivityId: activityId(Number(end.startActivityId)) })
      expect(detail.calls[0]!.pendingCalculations).toEqual([]); expect(detail.calls[0]!.localBill.status).toBe('known')
      expect(detail.calls[0]!.provider!.quantities).toEqual({ uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2 })
      expect((await restored.blocks())[0]!.sample).toEqual(block.sample)
      const after = await maintenanceReadDatabase(restored)
      try {
        expect(after.prepare('SELECT * FROM provider_measurements WHERE dependsOnActivityId=?').get(end.endActivityId!)).toEqual(provider)
        expect(after.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call' AND dependsOnActivityId=?").get(end.endActivityId!)!.n).toBe(1n)
        expect(after.prepare('SELECT * FROM block_measurements ORDER BY activityId').all()).toEqual(samples)
      } finally { after.close() }
      expect((await restored.overview()).counts.find(value => value.purpose === 'foreground')!.calls)
        .toBe(counts.find(value => value.purpose === 'foreground')!.calls + 1)
      expect(restored.trace).toEqual([])
    } finally { fault?.restore(); try { for (const value of opened) await value.dispose() } finally { await f.dispose() } }
  })

  it('accepts the first real tool result without releasing the other protection, and child repair never closes or reruns the parent work', async () => {
    const permits = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], entered = Promise.withResolvers<void>(), firstResult = Promise.withResolvers<void>()
    const executions: string[] = []
    const f = await fixture({ setup: host => host.ctx.tools.register(defineContentToolFixture({
      name: 'boundary_work', description: 'Actual independently finishing parent tool work', parameters: {}, isConcurrencySafe: () => true,
      async execute(_args, execution) {
        executions.push(execution.callId); if (executions.length === 2) entered.resolve()
        await permits[execution.callId === 'boundary-a' ? 0 : 1]!.promise
        return [{ type: 'text', text: `actual parent result ${execution.callId}` }]
      },
    })) })
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} }); await consumer.await()
    const scope = createScope(consumer.ctx, {})
    let running: Promise<void> | undefined, cut: number | undefined
    const stop = f.ctx.on('session/event', (session, event) => {
      if (session === f.agent.session && event.type === 'tool/result' && event.data.message.toolCallId === 'boundary-a') { cut = event.seq; firstResult.resolve() }
    })
    try {
      await prepared(f)
      const meter: ContextMeter = Reflect.get(f.ctx.get('shutter')!, 'meter'), count = vi.spyOn(meter, 'countRequest')
      vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
        f.trace.push('foreground'); f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Actual two-call reasoning preserves the source scope' } }
        for (const [index, id] of ['boundary-a', 'boundary-b'].entries()) yield { type: 'block-end', index: index + 1, block: { type: 'tool-call', id: ToolCallId(id), name: 'boundary_work', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })
      running = f.generate('perform the original independent tool pair')
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      expect(executions).toEqual(['boundary-a', 'boundary-b'])
      const before = await f.overview(), nativeCalls = count.mock.calls.length
      expect((await f.blocks()).some(block => block.protection.openToolCallIds.length === 2)).toBe(true)
      permits[0]!.resolve(); await waitForExecution(firstResult.promise, AbortSignal.timeout(10000))
      const partial = await readCommittedView(f.ctx, f.agent.id, f.blocks,
        blocks => blocks.every(block => !block.protection.openToolCallIds.includes('boundary-a')))
      expect(partial.some(block => block.protection.openToolCallIds.includes('boundary-b'))).toBe(true)
      expect(partial.every(block => !block.protection.openToolCallIds.includes('boundary-a'))).toBe(true)
      expect((await f.overview()).quality.current).toEqual(before.quality.current)
      expect(count.mock.calls).toHaveLength(nativeCalls)
      const trace = f.trace.slice(), child = await f.ctx.shutter.forkAgent(scope.ctx, f.agent.id, cut!, { sessionId: SessionId('boundary-after-first-tool') })
      const childBlocks = (await f.ctx.shutter.readBlocks(child.id, { afterNumber: null, limit: 100 })).blocks
      const repairs = child.session.snapshotEvents().filter(event => event.seq > cut! && event.type === 'tool/result')
      expect(repairs.map(event => event.type === 'tool/result' ? event.data.message.toolCallId : null)).toEqual(['boundary-b'])
      expect(childBlocks.every(block => block.protection.openToolCallIds.length === 0)).toBe(true)
      expect((await f.blocks()).some(block => block.protection.openToolCallIds.includes('boundary-b'))).toBe(true)
      expect(executions).toEqual(['boundary-a', 'boundary-b']); expect(f.trace).toEqual(trace)
      permits[1]!.resolve(); await running
      expect((await f.blocks()).every(block => block.protection.openToolCallIds.length === 0)).toBe(true)
      expect((await f.ctx.shutter.readBlocks(child.id, { afterNumber: null, limit: 100 })).blocks).toEqual(childBlocks)
      expect(executions).toEqual(['boundary-a', 'boundary-b'])
    } finally { permits.forEach(permit => permit.resolve()); stop(); try { await running } finally { try { await scope.dispose() } finally { await f.dispose() } } }
  })
})
