import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenanceKind } from './maintenance-context.js'
import { maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'

/** Only a real maintenance observation wakes the test. SQL task/end and original source
 * references below, not this notification, prove any accepted business completion. */
function summarySettled(f: Awaited<ReturnType<typeof fixture>>) {
  const done = Promise.withResolvers<void>()
  const stop = f.ctx.on('shutter/maintenance-settled', (operation) => {
    if (operation.session === f.agent.session && operation.reference.kind === 'summary') done.resolve()
  })
  return { done: done.promise, stop }
}

describe('real automatic background preparation source and ownership', () => {
  it('keeps a frozen original batch beside foreground progress and sealing, and forks without waiting for that unfinished background', async () => {
    const f = await fixture({ seedRepetitions: 11000 }), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), finished = summarySettled(f)
    const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} }); await consumer.await()
    const scope = createScope(consumer.ctx, {})
    let restored: Awaited<ReturnType<typeof fixture>> | undefined
    try {
      f.setHook(async (_request, kind) => { if (kind === 'preparation') { entered.resolve(); await release.promise } })
      await f.seed(); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const task = (await f.summaries()).find(value => value.endActivityId === null)!, original = (await f.blocks())[0]!
      expect(task.blockNumbers).toEqual([1]); expect(task.sourceEndActivityId).toBe(original.sealActivityId)
      const history = f.agent.session.snapshotEvents(), cut = history.findLast(event => deriveEventMessage(event) !== null)!
      const trace = f.trace.slice()
      const child = await waitForExecution(f.ctx.shutter.forkAgent(scope.ctx, f.agent.id, cut.seq, { sessionId: SessionId('unfinished-background-child') }), AbortSignal.timeout(10000))
      expect(child.session.snapshotEvents().slice(0, cut.seq + 1)).toEqual(history.slice(0, cut.seq + 1))
      const firstBlock = async (host: typeof f, id: SessionId) =>
        (await host.ctx.shutter.readBlocks(id, { afterNumber: null, limit: 100 })).blocks[0]!
      const unfinished = await firstBlock(f, child.id)
      expect(unfinished.summary).toBeNull()
      expect(unfinished.rating).toBeNull()
      const initial = await f.ctx.shutter.readOverview(child.id)
      const summaryCount = (view: typeof initial) => view.counts.find(row => row.purpose === 'summary')
      expect(summaryCount(initial)).toMatchObject({ calls: 1, openCalls: 1 })
      expect(f.trace).toEqual(trace)
      const calls = f.adapter.requests.length
      await f.generate('FUTURE SOURCE OUTSIDE THE ORIGINAL SUMMARY '.repeat(1200))
      await f.generate('close the newer source while the original automatic summary is still running')
      expect(f.adapter.requests).toHaveLength(calls + 2)
      expect((await f.summaries()).filter(value => value.endActivityId === null)).toEqual([task])
      expect((await f.blocks()).filter(block => block.sealActivityId !== null).length).toBeGreaterThan(1)
      release.resolve(); await waitForExecution(finished.done, AbortSignal.timeout(10000))
      const completed = (await f.summaries()).find(value => value.startActivityId === task.startActivityId)!
      expect(completed.blockNumbers).toEqual([1]); expect(completed.endActivityId).not.toBeNull()
      expect(completed.sourceEndActivityId).toBe(task.sourceEndActivityId)
      const block = (await f.blocks())[0]!
      expect(block.summary!.completionActivityId).toBe(completed.endActivityId)
      expect(block.rating!.foregroundHistoryMeasurementActivityId).toBe(original.foregroundHistoryMeasurementActivityId)
      expect(JSON.stringify(f.adapter.maintenanceRequests)).not.toContain('FUTURE SOURCE OUTSIDE THE ORIGINAL SUMMARY')
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      // Same message cut, different parent commit ceilings. Only the later
      // branch can inherit the summary that was unfinished at the first Fork.
      const sibling = await f.ctx.shutter.forkAgent(scope.ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('completed-background-child'),
      })
      expect(sibling.session.snapshotEvents().slice(0, cut.seq + 1)).toEqual(history.slice(0, cut.seq + 1))
      expect(await firstBlock(f, child.id)).toEqual(unfinished)
      expect(await f.ctx.shutter.readOverview(child.id)).toMatchObject({
        counts: initial.counts, local: initial.local, provider: initial.provider,
      })
      const inherited = await firstBlock(f, sibling.id)
      expect(inherited.summary).toEqual(block.summary)
      expect(inherited.rating).toEqual(block.rating)
      const later = await f.ctx.shutter.readOverview(sibling.id)
      expect(summaryCount(later)).toMatchObject({ calls: 1, openCalls: 0, localIncompleteCalls: 0 })
      expect(later.local.purposes.summary).toEqual((await f.overview()).local.purposes.summary)
      expect(later.local.purposes.foreground).toEqual(initial.local.purposes.foreground)
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      await scope.dispose(); await f.stop(); restored = await fixture({ root: f.root, resume: true })
      expect((await restored.summaries()).find(value => value.startActivityId === task.startActivityId)).toEqual(completed)
      expect((await restored.blocks())[0]!.summary).toEqual(block.summary); expect(restored.trace).toEqual([])
      for (const [branch, expected, view] of [[child, unfinished, initial], [sibling, inherited, later]] as const) {
        const opened = await restored.ctx.agents.resume({
          resumeSessionId: branch.id, agentOptions: { provider: 'startup-test', model: 'fixed' },
        })
        try {
          expect(await firstBlock(restored, branch.id)).toEqual(expected)
          const after = await restored.ctx.shutter.readOverview(branch.id)
          expect(after.local).toEqual(view.local)
          expect(after.provider).toEqual(view.provider)
          expect(restored.trace).toEqual([])
        } finally { await opened.dispose() }
      }
    } finally { release.resolve(); finished.stop(); try { await restored?.dispose() } finally { try { await scope.dispose() } finally { await f.dispose() } } }
  })

  it('retains distinct actual calls and validation diagnostics for identical rejected model replies before the whole batch succeeds', async () => {
    const f = await fixture(), stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
    try {
      await f.seed()
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      let attempts = 0
      stream.mockImplementation(async function* (request) {
        const summary = maintenanceKind(request) === 'preparation'
        if (summary) attempts++
        for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
          if (summary && attempts <= 2 && chunk.type === 'block-end' && chunk.block.type === 'text') yield { ...chunk, block: { ...chunk.block, text: 'x' } }
          else yield chunk
        }
      })
      f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('inspect completed original summary attempts', 'AUTH') })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('retain every paid rejected output and accept only the complete summary')
      const task = (await f.summaries())[0]!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'summary-task', taskStartActivityId: task.startActivityId })
      expect(attempts).toBe(3); expect(detail.calls).toHaveLength(3)
      expect(new Set(detail.calls.map(call => call.startActivityId)).size).toBe(3)
      expect(new Set(detail.calls.map(call => call.end!.activityId)).size).toBe(3)
      expect(detail.calls.map(call => call.validations[0]!.targets[0]!.status)).toEqual(['rejected', 'rejected', 'accepted'])
      // Identical provider text is retained twice; the SDK's real assistant IDs stay distinct.
      expect(detail.calls[0]!.response!.assembledResponse).toEqual(detail.calls[1]!.response!.assembledResponse)
      expect(detail.calls[0]!.response!.streamOutcome).toEqual(detail.calls[1]!.response!.streamOutcome)
      expect(detail.calls[0]!.response!.replayMessage).not.toEqual(detail.calls[1]!.response!.replayMessage)
      expect(detail.calls.every(call => call.local !== null && call.provider !== null && call.pendingCalculations.length === 0)).toBe(true)
      expect(task.endActivityId).not.toBeNull(); expect((await f.blocks())[0]!.summary!.completionActivityId).toBe(task.endActivityId)
    } finally { f.setHook(undefined); stop(); await f.dispose() }
  })

  it('cancels already running summary work at the real hard endpoint, settles its late response usage, and never commits a new summary completion', async () => {
    const f = await fixture({ seedRepetitions: 11000 }), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), finished = summarySettled(f)
    let aborted = false
    try {
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      f.setHook(async (request, kind) => {
        if (kind !== 'preparation') return
        entered.resolve()
        request.signal!.addEventListener('abort', () => { aborted = true; release.resolve() }, { once: true })
        await release.promise
      })
      stream.mockImplementation(async function* (request) {
        let used = false
        for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
          if (!used && request.purpose === 'compaction') {
            used = true; yield { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }
          }
          yield chunk
        }
      })
      await f.seed(); await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const task = (await f.summaries()).find(value => value.endActivityId === null)!
      await f.generate('^~`|'.repeat(225000))
      await f.generate('observe actual hard exhaustion while the original automatic background is still running')
      const quality = (await f.overview()).quality
      expect(quality.firstExhaustion!.inputTokens).toBeGreaterThanOrEqual(896000)
      const beforeRelease = { aborted, quality, task: (await f.summaries()).find(value => value.startActivityId === task.startActivityId) }
      await writeFile(join(f.root, 'background-hardstop-before-release.json'), JSON.stringify(beforeRelease, null, 2))
      release.resolve(); await waitForExecution(finished.done, AbortSignal.timeout(10000))
      const completed = (await f.summaries()).find(value => value.startActivityId === task.startActivityId)!
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'summary-task', taskStartActivityId: task.startActivityId })
      await writeFile(join(f.root, 'background-hardstop-after-exit.json'), JSON.stringify({ aborted, completed, detail }, null, 2))
      expect(completed.endActivityId).toBeNull()
      expect(aborted).toBe(true); expect((await f.blocks())[0]!.summary).toBeNull()
      expect(detail.calls).toHaveLength(1)
      expect(detail.calls[0]!.end).not.toBeNull(); expect(detail.calls[0]!.local).not.toBeNull()
      expect(detail.calls[0]!.provider!.quantities).toEqual({ uncachedInput: 17, cacheRead: 0, cacheWrite: 0, output: 0 })
      expect(detail.calls[0]!.pendingCalculations).toEqual([])
      expect((await f.decisions()).filter(value => value.endActivityId !== null)).toEqual([])
    } finally { release.resolve(); finished.stop(); await f.dispose() }
  })
})
