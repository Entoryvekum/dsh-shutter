import { waitForExecution } from '../src/runtime/execution.js'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture, executeTool } from './tool-fixture.js'
import { maintenancePublicFixture as fixture, maintenanceReadDatabase } from './maintenance-public-fixture.js'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { sentContext } from './economic-reference.js'

// Differentiate the design's success curve numerically, without using the
// production slope, charge accumulator or quality-period lookup.
async function expectedPressure(f: Awaited<ReturnType<typeof fixture>>, task: number, correction: number, timeout: boolean) {
  const db = await maintenanceReadDatabase(f)
  const meter = new ContextMeter(nativeArtifacts.meter)
  try {
    const reading = db.prepare(`
      SELECT c.inputTokens AS currentTokens, b.inputTokens AS initialTokens
      FROM decision_tasks t JOIN local_measurements c ON c.activityId=t.contextMeasurementActivityId
      JOIN local_measurements b ON b.activityId=c.baselineMeasurementActivityId
      WHERE t.startActivityId=?`).get(task)!
    const current = Math.round(Number(reading.currentTokens) * correction)
    const initial = Math.round(Number(reading.initialTokens) * correction)
    expect(initial).toBeLessThan(256000)
    expect(current).toBeGreaterThan(450000)
    expect(current).toBeLessThan(896000)
    // All previous foreground inputs cost 1 per token. The last request
    // executed after replacement, so it belongs to the next period.
    const history = f.adapter.requests.slice(0, -1)
    const inputs = await Promise.all(history.map((request) => meter.countRequest(sentContext(request))))
    // Earlier responses are 'ok' (one token) except for the optional empty timeout. The last tool call is
    // 'quality_source{}' (tokens 61678, 78412 and 25902 in the V4.1 vocabulary).
    const replies = history.length - 1 - Number(timeout)
    const paid = inputs.reduce((sum, value) => sum + Math.round(value * correction), 0) + (replies * Math.round(correction) + Math.round(3 * correction)) * 2
    const success = (length: number) => (1 - ((length - 256000) / 640000) ** 2) ** 2
    const loss = (success(current - 1) - success(current + 1)) / 2
    return (paid + 1_000_000) * (current - initial) * loss / success(current)
  } finally {
    db.close()
    await meter.dispose()
  }
}

describe('quality pressure and permanent hard exhaustion through real public requests', () => {
  it.each([{ correction: 1, timeout: false }, { correction: 1.25, timeout: false }, { correction: 1, timeout: true }])('uses actual finite Native quality growth at correction $correction (timeout=$timeout) to authorize a legal replacement while KV waiting is below the old threshold', async ({ correction, timeout }) => {
    const f = await fixture({ rolloverPrices: { models: {fixed: {fixedCost: 1000000, tiers: [{tierOrdinal: 0,lowerBoundTokens: 0,hitPrice: 1,missPrice: 1,outputPrice: 2}], ...(correction === 1 ? {} : {tokenCorrection:correction})}}}, seedRepetitions: 950, setup: host => host.ctx.tools.register(defineContentToolFixture({
      name: 'quality_source', description: 'Return real source text for the current task.', parameters: {},
      execute: async () => [{ type: 'text', text: '^~`|'.repeat(112500) }],
    })) })
    try {
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      let renewal = true, grow = false, failNext = false
      stream.mockImplementation(async function* (request) {
        if (failNext && request.purpose !== 'compaction') {
          failNext = false; f.trace.push('foreground'); f.adapter.requests.push(request)
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'Timed out before first token' } } }
          return
        }
        // These are actual scripted provider quantities, independent of Native's complete I.
        yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 10 } }
        if (grow && request.purpose !== 'compaction') {
          grow = false; f.trace.push('foreground'); f.adapter.requests.push(request)
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('real-quality-source'), name: 'quality_source', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }; return
        }
        for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
          if (renewal && chunk.type === 'block-end' && chunk.block.type === 'text' && request.purpose === 'compaction') {
            const response = JSON.parse(chunk.block.text) as { decisions?: { id: number; hash: string; representation: string; rating?: unknown }[] }
            if (response.decisions !== undefined) {
              yield { ...chunk, block: { ...chunk.block, text: JSON.stringify({ decisions: response.decisions.map(target => ({ ...target, representation: 'raw', rating: { retentionLevel: 1 } })) }) } }
              continue
            }
          }
          yield chunk
        }
      })
      await f.seed(); f.ctx.shutter.requestRollover(f.agent.session); await f.generate('establish a real raw L1 renewal without resetting the quality baseline')
      renewal = false
      if (timeout) {
        failNext = true
        await f.generate('attempt without any received output or provider usage')
        const settled = await f.settleForeground(f.agent)
        expect(settled.provider.purposes.foreground.status).toBe('unknown')
        expect(settled.local.purposes.foreground.status).toBe('known')
      }
      // The large tool return now admits a batch independently of H. Deliver its
      // response before the decision's last cache comparison to hold that reference fixed.
      const prepared = Promise.withResolvers<boolean>()
      const stop = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
        if (op.session === f.agent.session && op.reference.kind === 'summary') prepared.resolve(ok)
      })
      const comparison = () => f.ctx.shutterUI.snapshot().footers.find(row => row.owner === f.agent.id)?.comparison
      let observed: ReturnType<typeof comparison>
      f.setHook(async (_request,kind) => {
        if (kind === 'decision') {
          observed = comparison()
          await waitForExecution(prepared.promise, AbortSignal.timeout(30000))
        }
      })
      expect((await f.blocks())[0]!.representation).toBe('raw')
      grow = true
      await f.generate('obtain real tool source, then observe it at the next SDK request with the original prepared target')
      stop()
      expect(await waitForExecution(prepared.promise, AbortSignal.timeout(10000))).toBe(true)
      const quality = (await f.overview()).quality
      expect(quality.current!.inputTokens).toBeGreaterThan(450000); expect(quality.current!.inputTokens).toBeLessThan(896000)
      expect(quality.firstExhaustion).toBeNull()
      const task = (await f.decisions()).filter(value => value.endActivityId !== null).at(-1)!
      const accepted = (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })).decision!
      expect(accepted.force).toBe(false)
      expect(accepted.amounts.Hkv.amount).toBeLessThan(0.9 * accepted.amounts.Kcache.amount!)
      const pressure = await expectedPressure(f, task.startActivityId, correction, timeout)
      expect(accepted.amounts.Kcache.amount).toBe(1_000_000)
      expect(pressure).toBeGreaterThan(0)
      expect(observed?.threshold).toBe(900000)
      expect((observed!.benefit! - accepted.amounts.Hkv.amount!) / pressure).toBeCloseTo(1, 8)
      expect(comparison()).toBeUndefined()
      expect(accepted.amounts.Hquality.amount! / pressure).toBeCloseTo(1, 8)
      expect(accepted.amounts.Hkv.amount! + accepted.amounts.Hquality.amount!).toBeGreaterThan(0.9 * accepted.amounts.Kcache.amount!)
      expect(accepted.authorizedBlockNumbers).toContain(1); expect(accepted.receipts.map(receipt => receipt.blockNumber)).toContain(1)
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1 ')
    } finally { await f.dispose() }
  })

  it('keeps real foreground/history/seals and raw retrieval alive after hard exhaustion, including an explicit force intent', async () => {
    const f = await fixture()
    try {
      await f.seed()
      const seals = (await f.blocks()).filter(block => block.sealActivityId !== null).length
      await f.generate('^~`|'.repeat(225000))
      const calls = f.adapter.requests.length, maintenance = f.trace.filter(kind => kind !== 'foreground').length
      await f.generate('accept the actual complete hard endpoint without starting paid maintenance')
      const exhausted = (await f.overview()).quality.firstExhaustion!
      expect(exhausted).not.toBeNull(); expect(exhausted.inputTokens).toBeGreaterThanOrEqual(896000)
      const before = f.agent.session.snapshotEvents()
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('ordinary foreground continues after the exhausted force intent')
      expect(f.adapter.requests).toHaveLength(calls + 2)
      expect(f.trace.filter(kind => kind !== 'foreground')).toHaveLength(maintenance)
      expect((await f.overview()).quality.firstExhaustion).toEqual(exhausted)
      expect((await f.blocks()).filter(block => block.sealActivityId !== null).length).toBeGreaterThan(seals)
      expect(f.agent.session.snapshotEvents().slice(0, before.length)).toEqual(before)
      const fetched = await executeTool(f.ctx, { agent: f.agent, name: 'fetch_block', arguments: { number: 1, detail: 'raw' }, signal: new AbortController().signal })
      expect(fetched.isError).toBe(false); expect(JSON.stringify(fetched.content)).toContain('UNIQUE RAW BLOCK 1 ')
      expect(f.replacements()).toEqual([])
    } finally { await f.dispose() }
  })

  it('uses corrected Native context for exhaustion and reconstructs its source across route changes, fork and cold reopen', async () => {
    const tiers = [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 }]
    const f = await fixture({ rolloverPrices: { models: {
      fixed: { fixedCost: 1000000, tiers, tokenCorrection: 10000 },
      cheap: { fixedCost: 1, tiers, tokenCorrection: 0.5 },
    } } }), consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const beforeScope = createScope(consumer.ctx, {}), afterScope = createScope(consumer.ctx, {})
    let restored: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      f.selectModel('cheap')
      await f.generate('establish the real baseline at half recipe tokens')
      const early = f.agent.session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)!
      expect((await f.overview()).quality.firstExhaustion).toBeNull()
      f.selectModel('fixed')
      await f.generate('observe a short recipe input that exceeds the corrected endpoint')
      const exhausted = (await f.overview()).quality.firstExhaustion!
      expect(exhausted).not.toBeNull()
      expect(exhausted.inputTokens).toBeLessThan(896000)
      expect(exhausted.tokenCorrection).toBe(10000)
      expect(Math.round(exhausted.inputTokens * exhausted.tokenCorrection!)).toBeGreaterThanOrEqual(896000)
      f.selectModel('cheap'); f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('foreground continues at the smaller correction without restoring maintenance')
      expect((await f.overview()).quality.current!.tokenCorrection).toBe(0.5)
      expect((await f.overview()).quality.firstExhaustion).toEqual(exhausted)
      expect(f.trace).toEqual(['foreground','foreground','foreground'])
      const late = f.agent.session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)!
      const before = await f.ctx.shutter.forkAgent(beforeScope.ctx, f.agent.id, early.seq, { sessionId: SessionId('before-corrected-exhaustion') })
      expect((await f.ctx.shutter.readOverview(before.id)).quality.firstExhaustion).toBeNull()
      const after = await f.ctx.shutter.forkAgent(afterScope.ctx, f.agent.id, late.seq, { sessionId: SessionId('after-corrected-exhaustion') })
      expect((await f.ctx.shutter.readOverview(after.id)).quality.firstExhaustion).toEqual(exhausted)
      const db = await maintenanceReadDatabase(f)
      try {
        expect(Number(db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(exhausted.activityId)!.inputTokens)).toBe(exhausted.inputTokens)
        expect(Number(db.prepare('SELECT firstExhaustionMeasurementActivityId AS id FROM quality_measurement_references').get()!.id)).toBe(exhausted.activityId)
      } finally { db.close() }
      await beforeScope.dispose(); await afterScope.dispose(); await f.stop()
      // The installation now has default correction; retained measurements keep their original source.
      restored = await fixture({ root: f.root, resume: true })
      expect((await restored.overview()).quality.firstExhaustion).toEqual(exhausted)
      await restored.generate('continue after reopening with new installation prices')
      expect((await restored.overview()).quality.firstExhaustion).toEqual(exhausted)
      expect(restored.trace).toEqual(['foreground'])
    } finally { try { await restored?.dispose() } finally { try { await beforeScope.dispose() } finally { try { await afterScope.dispose() } finally { await f.dispose() } } } }
  })

  it('restores the original exhaustion fact without model regeneration and inherits it only after its real message cut', async () => {
    const f = await fixture(), consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const beforeScope = createScope(consumer.ctx, {}), afterScope = createScope(consumer.ctx, {})
    let restored: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      await f.seed()
      const early = f.agent.session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)!
      const earlyPrefix = f.agent.session.snapshotEvents().slice(0, early.seq + 1)
      await f.generate('^~`|'.repeat(225000))
      await f.generate('observe the actual complete Native hard endpoint before the selected later cut')
      const exhausted = (await f.overview()).quality.firstExhaustion!
      expect(exhausted).not.toBeNull(); expect(exhausted.inputTokens).toBeGreaterThanOrEqual(896000)
      const late = f.agent.session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)!
      const models = f.trace.slice()
      const before = await f.ctx.shutter.forkAgent(beforeScope.ctx, f.agent.id, early.seq, { sessionId: SessionId('before-real-exhaustion') })
      expect(before.session.snapshotEvents().slice(0, early.seq + 1)).toEqual(earlyPrefix)
      expect((await f.ctx.shutter.readOverview(before.id)).quality.firstExhaustion).toBeNull()
      const after = await f.ctx.shutter.forkAgent(afterScope.ctx, f.agent.id, late.seq, { sessionId: SessionId('after-real-exhaustion') })
      expect((await f.ctx.shutter.readOverview(after.id)).quality.firstExhaustion).toEqual(exhausted)
      expect((await f.ctx.shutter.readDecisionTasks(after.id, { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(after.session.seq) }, afterStartActivityId: null, limit: 100, openTaskStartActivityIds: [] })).items).toEqual([])
      expect(f.trace).toEqual(models)
      await beforeScope.dispose(); await afterScope.dispose(); await f.stop()
      restored = await fixture({ root: f.root, resume: true })
      expect((await restored.overview()).quality.firstExhaustion).toEqual(exhausted); expect(restored.trace).toEqual([])
    } finally { try { await restored?.dispose() } finally { try { await beforeScope.dispose() } finally { try { await afterScope.dispose() } finally { await f.dispose() } } } }
  })
})
