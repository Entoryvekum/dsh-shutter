import { setImmediate } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../src/runtime/execution.js'
import { defineContentToolFixture } from './tool-fixture.js'
import { retryAtNextRequest, beginRecoveryRequest, maintenancePublicFixture as fixture, maintenanceInput as input, pauseMaintenanceCommit, maintenanceFaultDatabase, maintenanceReadDatabase } from './maintenance-public-fixture.js'

// Native require(ESM) shares the actual official Loader's module registry. This exact
// pure-export alias is installed before its first import, not a private Runtime lookup.
const comparisonModule = createRequire(import.meta.url)(fileURLToPath(
  new URL('./fixtures/precheck-economics-observer.mjs', import.meta.url),
)) as typeof import('./fixtures/precheck-economics-observer.mjs')
const comparisonBoundary = comparisonModule.installPrecheckObservationBoundary()
afterAll(() => comparisonBoundary.close())

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Real public failure choice: Runtime checkpoints and accepts its own silence instruction. */
async function silence(f: Fixture, stage: 'summary' | 'decision' = 'summary') {
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === (stage === 'summary' ? 'preparation' : 'decision')) throw new LlmError(`${stage} offline`, 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate(`explicit ${stage} failure`) }
  finally { remove(); f.setHook(undefined) }
  const mode = (await f.overview()).maintenance
  expect(mode.mode).toBe('silenced'); expect(mode.instruction?.kind).toBe('silence')
  expect(mode.instruction?.referenceTaskStartActivityId).not.toBeNull()
  return mode.instruction!
}

/** All preparation, decisions and receipts below are produced by actual Runtime/Runner/SDK
 * operations. The provider emits scripted output; no private task owner or SQL fact is installed. */
describe('explicit maintenance retry in a real request', () => {
  it('retries the original failed summary without foreground output or forced authorization', async () => {
    const f = await fixture()
    try {
      await f.seed(2); const muted = await silence(f), original = (await f.summaries())[0]!
      f.selectModel('cheap'); for (let index = 0; index < 3; index++) await f.generate(`ordinary work while silent ${index}`)
      const foreground = f.adapter.requests.length
      expect((await f.blocks()).filter(block => block.sealActivityId !== null).every(block => block.summary === null)).toBe(true)
      const reads = vi.spyOn(f.ctx.sessionPersistence, 'open')
      try { expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
        expect(reads.mock.calls.filter(([id, mode]) => id === f.agent.id && mode === 'read')).toHaveLength(1)
      } finally { reads.mockRestore() }
      const summaries = await f.summaries(), retry = summaries.find(task => task.endActivityId !== null)!
      expect(retry.startActivityId).not.toBe(original.startActivityId)
      expect(retry.anchor).toEqual(original.anchor); expect(retry.basisActivityId).toBe(original.basisActivityId)
      expect(retry.blockNumbers).toEqual(original.blockNumbers)
      expect((await f.blocks()).filter(block => block.sealActivityId !== null).every(block => block.summary !== null)).toBe(true)
      expect(f.adapter.requests).toHaveLength(foreground)
      expect((await f.overview()).maintenance).toMatchObject({ mode: 'normal', instruction: { kind: 'resume', resumesActivityId: muted.activityId } })
      for (const task of await f.decisions()) {
        if (task.endActivityId === null) continue
        expect((await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })).decision?.force).toBe(false)
      }
      expect(f.ctx.shutterUI.snapshot().errors).toEqual([])
    } finally { await f.dispose() }
  })

  it('finishes the frozen failed batch before a separate eligible backlog that accumulated while silent', async () => {
    const seedRepetitions = 8900, f = await fixture({ fixedCost: 1, seedRepetitions })
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
    let comparisons = 0
    let stopVolumes: (() => void) | undefined
    const restoreComparison = comparisonBoundary.observe(() => { comparisons++ })
    try {
      f.setHook(async (_request, kind) => { if (kind === 'preparation') {
        entered.resolve(); await release.promise; throw new LlmError('frozen summary offline', 'AUTH')
      } })
      // Genuine automatic C freezes B1. While that actual call is held, normal
      // foreground work seals/samples B2 before admission is silenced; its s is never moved.
      await f.generate('UNIQUE RAW BLOCK 1 '.repeat(seedRepetitions))
      await f.generate('successor input keeps the preceding block unprotected')
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const initialInputTokens = (await f.overview()).quality.current!.inputTokens
      expect(initialInputTokens).toBeGreaterThanOrEqual(64000)
      const old = (await f.summaries())[0]!
      expect(old.blockNumbers).toHaveLength(1)
      await f.generate('normal sampled backlog '.repeat(1450))
      await f.generate('seal the genuinely sampled backlog')
      await f.generate('move current-input protection beyond that sealed backlog')
      const sampled = (await f.blocks()).find(block => block.sealActivityId !== null && !old.blockNumbers.includes(block.blockNumber))!
      expect(sampled).toBeDefined()
      expect(sampled.sample).not.toBeNull(); expect(sampled.summary).toBeNull()
      expect(sampled.sample!.rawContextTokens - sampled.sample!.hiddenContextTokens).toBeGreaterThan(4000)
      expect(sampled.unpreparedMeasurementActivityId).not.toBeNull()
      expect(sampled.protection.latestUserInputActivityId).toBeNull()
      release.resolve()
      await vi.waitFor(async () => { expect((await f.overview()).maintenance.mode).toBe('silenced') })
      const silencedAt = (await f.overview()).maintenance.instruction!.activityId
      f.setHook(undefined)
      // This real large foreground call itself settles while silenced. A second
      // unrelated foreground call is unnecessary to accrue the original u's Hu.
      f.selectModel('cheap'); await f.generate('backlog '.repeat(60000))
      expect((await f.overview()).waiting.Hu.amount).toBeGreaterThan(0)
      await f.generate('seal the accumulated source')
      const blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(blocks.length).toBeGreaterThan(2)
      expect(blocks.find(block => block.blockNumber === sampled.blockNumber)!.volumeMeasurementActivityId).toBe(sampled.volumeMeasurementActivityId)
      expect(blocks.find(block => block.blockNumber === sampled.blockNumber)!.unpreparedMeasurementActivityId).toBe(sampled.unpreparedMeasurementActivityId)
      expect((await f.overview()).volume.pendingTokens).toBeGreaterThanOrEqual(64000)
      const foreground = f.adapter.requests.length
      comparisons = 0
      const comparisonsAtStart: number[] = []
      const pendingVolumes: number[] = []
      stopVolumes = f.ctx.on('shutter/maintenance-started', async operation => {
        if (operation.session === f.agent.session && operation.reference.kind === 'summary') {
          comparisonsAtStart.push(comparisons)
          pendingVolumes.push((await f.overview()).volume.pendingTokens)
        }
      })
      const [retry] = await Promise.all([
        f.ctx.shutter.retryMaintenance(f.agent.id),
        f.generate('Continue with the retried summary and ordinary scheduling'),
      ])
      expect(retry).toEqual({ status: 'resumed' })
      const resume = (await f.overview()).maintenance.instruction!
      expect(resume).toMatchObject({ kind: 'resume', resumesActivityId: silencedAt })
      await vi.waitFor(async () => {
        expect((await f.summaries()).filter(task => task.endActivityId !== null)).toHaveLength(2)
      }, { timeout: 30000 })
      stopVolumes(); stopVolumes = undefined
      expect(pendingVolumes).toHaveLength(2)
      expect(pendingVolumes[1]).toBeGreaterThanOrEqual(64000)
      const completed = (await f.summaries()).filter(task => task.endActivityId !== null)
      expect(completed).toHaveLength(2)
      expect(completed[0]!.anchor).toEqual(old.anchor); expect(completed[0]!.blockNumbers).toEqual(old.blockNumbers)
      expect(completed[1]!.blockNumbers).toEqual(blocks.filter(block => !old.blockNumbers.includes(block.blockNumber)).map(block => block.blockNumber))
      expect(comparisonsAtStart).toEqual([0, 0])
      expect(completed[0]!.endActivityId!).toBeLessThan(completed[1]!.startActivityId)
      expect(completed[1]!.endActivityId!).toBeLessThan(resume.activityId)
      expect(completed[1]!.sourceEndActivityId).toBe(blocks.at(-1)!.sealActivityId)
      expect(completed[1]!.sourceEndActivityId).toBeGreaterThan(old.sourceEndActivityId)
      expect((await f.blocks()).filter(block => block.sealActivityId !== null).every(block => block.summary !== null)).toBe(true)
      expect(f.adapter.requests).toHaveLength(foreground + 1)
      await f.stop()
      const db = await maintenanceReadDatabase(f)
      try {
        const interval = db.prepare(`SELECT membership.measurementActivityId,membership.exitActivityId,sample.blockNumber,sample.contextMeasurementActivityId,context.basisActivityId
          FROM economic_intervals AS membership JOIN block_measurements AS sample ON sample.activityId=membership.measurementActivityId
          JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId WHERE membership.measurementActivityId=?`).get(sampled.unpreparedMeasurementActivityId!)!
        expect(interval.exitActivityId).toBe(BigInt(completed[1]!.endActivityId!))
        const settlements = db.prepare('SELECT eventActivityId,priceActivityId,tierOrdinal,hasBillingEvidence FROM foreground_settlements WHERE eventActivityId>? AND eventActivityId<? ORDER BY eventActivityId')
          .all(sampled.unpreparedMeasurementActivityId!, completed[0]!.endActivityId!)
        expect(settlements.length).toBeGreaterThan(0)
        expect(settlements.every(row => row.hasBillingEvidence === 1n && row.priceActivityId !== null && row.tierOrdinal !== null)).toBe(true)
        expect(settlements.some(row => typeof row.eventActivityId === 'bigint' && row.eventActivityId > BigInt(silencedAt))).toBe(true)
      } finally { db.close() }
    } finally { release.resolve(); remove(); stopVolumes?.(); restoreComparison(); await f.dispose() }
  }, 90_000)

  it('preserves a completed summary after another failed decision, then retries only the missing decision normally', async () => {
    const f = await fixture({ fixedCost: 1 })
    try {
      // The original explicit force really completes C and installs its candidate before
      // D fails/silences. Subsequent real foreground work, not a shifted s, creates H.
      await f.seed(); const muted = await silence(f, 'decision')
      expect((await f.summaries()).filter(task => task.endActivityId !== null)).toHaveLength(1)
      expect(muted.referenceTaskStartActivityId).toBe((await f.decisions()).at(-1)!.startActivityId)
      f.selectModel('cheap'); await f.generate('accumulate original waiting cost')
      f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('decision still offline', 'AUTH') })
      expect(await retryAtNextRequest(f)).toEqual({ status: 'failed', message: 'decision still offline' })
      const completed = (await f.summaries()).filter(task => task.endActivityId !== null)
      expect(completed).toHaveLength(1); expect((await f.overview()).maintenance.instruction).toEqual(muted)
      expect(f.ctx.shutterUI.snapshot().errors).toEqual([])
      const paid = f.trace.filter(kind => kind !== 'foreground').length
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('静默期间')
      await f.generate('ordinary work while still silent')
      expect(f.trace.filter(kind => kind !== 'foreground')).toHaveLength(paid)
      f.setHook(undefined); const before = f.trace.length
      expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
      expect(f.trace.slice(before)).not.toContain('preparation')
      expect((await f.summaries()).filter(task => task.endActivityId !== null)).toEqual(completed)
      expect(f.trace.slice(before).filter(kind => kind === 'decision')).toHaveLength(1)
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      const last = (await f.decisions()).at(-1)!
      expect((await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: last.startActivityId })).decision?.force).toBe(false)
    } finally { await f.dispose() }
  })

  it('joins repeated clicks and keeps new foreground work behind the actual resume commit', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const commit = pauseMaintenanceCommit(f, 'accept-resume')
    const running: Promise<unknown>[] = []
    try {
      await f.seed(); const muted = await silence(f); f.selectModel('cheap')
      f.setHook(async (_request, kind) => { if (kind === 'preparation') { entered.resolve(); await release.promise } })
      const before = f.trace.filter(kind => kind === 'preparation').length
      const a = f.ctx.shutter.retryMaintenance(f.agent.id), b = f.ctx.shutter.retryMaintenance(f.agent.id); running.push(a, b)
      const foreground=f.adapter.requests.length,next=f.generate('real request waits for its recovery commit');running.push(next)
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      await setImmediate(); expect(f.adapter.requests).toHaveLength(foreground)
      release.resolve(); await waitForExecution(commit.entered, AbortSignal.timeout(10000))
      expect(f.adapter.requests).toHaveLength(foreground)
      expect(f.ctx.shutterUI.snapshot().footers.find(value => value.owner === f.agent.id)?.retryActive).toBe(true)
      commit.release(); expect(await a).toEqual({ status: 'resumed' }); expect(await b).toEqual({ status: 'resumed' }); await next
      expect(f.adapter.requests).toHaveLength(foreground + 1)
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(before + 1)
      expect((await f.overview()).maintenance.instruction).toMatchObject({ kind: 'resume', resumesActivityId: muted.activityId })
    } finally {
      release.resolve()
      try { await commit.close() } finally { try { await Promise.allSettled(running) } finally { await f.dispose() } }
    }
  })

  it('cancels only the caller wait while its already accepted recovery continues', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), caller = new AbortController()
    const running: Promise<unknown>[] = []
    try {
      await f.seed(); const muted = await silence(f); f.selectModel('cheap')
      f.setHook(async (_request, kind) => { if (kind === 'preparation') { entered.resolve(); await release.promise } })
      const waiting = f.ctx.shutter.retryMaintenance(f.agent.id, caller.signal)
      running.push(beginRecoveryRequest(f))
      const observed = waiting.then(value => ({ value }), cause => ({ cause })); running.push(observed)
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const owned = f.ctx.shutter.retryMaintenance(f.agent.id); running.push(owned)
      const cause = new Error('browser closed'); caller.abort(cause)
      expect(await observed).toEqual({ cause }); expect((await f.overview()).maintenance.instruction).toEqual(muted)
      release.resolve(); expect(await owned).toEqual({ status: 'resumed' })
      expect((await f.overview()).maintenance.instruction).toMatchObject({ kind: 'resume', resumesActivityId: muted.activityId })
    } finally { release.resolve(); await Promise.allSettled(running); await f.dispose() }
  })

  it('waits for an admitted foreground stream without taking the lane it needs to finish', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const running: Promise<unknown>[] = []
    let once = true
    try {
      await f.seed(); await silence(f); f.selectModel('cheap')
      f.setHook(async (_request, kind) => { if (kind === 'foreground' && once) { once = false; entered.resolve(); await release.promise } })
      const foreground = f.generate('already admitted'); running.push(foreground)
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const before = f.trace.filter(kind => kind === 'preparation').length
      const retry = retryAtNextRequest(f); running.push(retry)
      await setImmediate()
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(before)
      release.resolve(); await foreground; expect(await retry).toEqual({ status: 'resumed' })
      expect((await f.blocks())[0]!.summary).not.toBeNull()
    } finally { release.resolve(); await Promise.allSettled(running); await f.dispose() }
  })

  it('does not turn a failed-summary recovery into force or an uneconomic downgrade', async () => {
    const f = await fixture()
    try {
      await f.seed(); await silence(f); f.selectModel('costly'); await f.generate('expensive ordinary work while silent')
      const foreground = f.adapter.requests.length, before = f.trace.length
      expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
      expect(f.trace.slice(before)).toEqual(['preparation'])
      expect((await f.blocks())[0]!.representation).toBe('raw'); expect(await f.decisions()).toEqual([])
      expect(f.adapter.requests).toHaveLength(foreground)
    } finally { await f.dispose() }
  })

  it('runs one decision before sending after recovery and assesses the same block on the next request', async () => {
    const f = await fixture({ fixedCost: 1, seedRepetitions: 600, minimalSummary: 'minimal '.repeat(5400) })
    try {
      await f.seed(); await silence(f, 'decision')
      await f.generate('real foreground waiting after the prepared candidate was installed')
      const prior = (await f.blocks())[0]!
      expect(prior.representation).toBe('raw'); expect(prior.sample).toMatchObject({reducedContextTokens:expect.any(Number),minimalContextTokens:expect.any(Number)})
      expect(prior.sample!.rawContextTokens - prior.sample!.reducedContextTokens!).toBeGreaterThan(0)
      // This is the actual scripted provider's choice before SDK collection: skip the
      // profitable next tier and submit a longer minimal representation, without changing I/p.
      const stream = vi.spyOn(f.adapter, 'stream'), previous = stream.getMockImplementation()!
      stream.mockImplementation(async function* (request) {
        for await (const chunk of Reflect.apply(previous, f.adapter, [request])) {
          if (chunk.type === 'block-end' && chunk.block.type === 'text' && request.purpose === 'compaction') {
            const response = JSON.parse(chunk.block.text) as { decisions?: { id: number; hash: string; representation: string; rating?: unknown }[] }
            if (response.decisions !== undefined) {
              yield { ...chunk, block: { ...chunk.block, text: JSON.stringify({ decisions: response.decisions.map(choice => ({ ...choice, representation: 'minimal', rating: { retentionLevel: 1 } })) }) } }
              continue
            }
          }
          yield chunk
        }
      })
      const before = f.trace.length, foreground = f.adapter.requests.length
      const [result] = await Promise.all([
        f.ctx.shutter.retryMaintenance(f.agent.id),
        f.generate('Send even if the chosen representation has no savings'),
      ])
      expect(result).toEqual({ status: 'resumed' })
      expect(f.trace.slice(before)).toEqual(['decision', 'foreground'])
      expect(f.adapter.requests).toHaveLength(foreground + 1)
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('UNIQUE RAW BLOCK 1')
      const tasks = (await f.decisions()).filter(task => task.endActivityId !== null)
      expect(tasks).toHaveLength(1)
      const task = tasks[0]!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })
      const decision = detail.decision!
      expect(decision.force).toBe(false); expect(decision.choices).toHaveLength(1)
      expect(decision.choices[0]!.targetRepresentation).toBe('minimal')
      expect(decision.authorizedBlockNumbers).toEqual([]); expect(decision.receipts).toEqual([])
      expect(task.compression).toBeNull(); expect(decision.plan).not.toBeNull()
      const current = (await f.blocks())[0]!
      expect(current.representation).toBe('raw'); expect(current.rating).toEqual(prior.rating)
      expect(current.expiryActivityId).toBe(prior.expiryActivityId)
      expect((await f.summaries()).filter(summary => summary.endActivityId !== null)).toHaveLength(1)
      const resume = (await f.overview()).maintenance.instruction!
      expect(resume.kind).toBe('resume')
      expect(task.endActivityId!).toBeLessThan(resume.activityId)
      await f.generate('A new request reassesses the same eligible block')
      expect(f.trace.slice(before)).toEqual(['decision', 'foreground', 'decision', 'foreground'])
      expect(f.adapter.requests).toHaveLength(foreground + 2)
      expect((await f.blocks())[0]!.representation).toBe('raw')
      await f.stop()
      // Cold point read of the permanent mI parent proves actual Native p >= actual I;
      // no source, clock or economic quantity is changed to make the decision unprofitable.
      const db = await maintenanceReadDatabase(f)
      try {
        const original = db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(task.contextMeasurementActivityId)!
        if (typeof original.inputTokens !== 'bigint') throw new Error('The actual original I has no integer token reading')
        expect(BigInt(decision.plan!.inputTokens)).toBeGreaterThanOrEqual(original.inputTokens)
        expect(db.prepare('SELECT COUNT(*) n FROM block_ratings WHERE activityId=?').get(decision.activityId)!.n).toBe(0n)
      } finally { db.close() }
    } finally { await f.dispose() }
  })

  it('preserves latest-input protection during recovery, including a real same-step tool continuation', async () => {
    let toolCalls = 0
    const f = await fixture({ setup: host => host.ctx.tools.register(defineContentToolFixture({ name: 'read_for_protection', description: 'real continuation', parameters: {},
      async execute() { toolCalls++; return [{ type: 'text', text: 'protected actual result' }] },
    })) })
    try {
      await f.seed(); await silence(f); f.selectModel('cheap')
      vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
        f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('protected-source'), name: 'read_for_protection', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })
      await f.generate('latest protected original' + ' apple'.repeat(66000))
      const protectedBlocks = (await f.blocks()).filter(block => block.sealActivityId !== null && block.protection.latestUserInputActivityId !== null)
      expect(protectedBlocks.length).toBeGreaterThan(0)
      expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
      expect(toolCalls).toBe(1)
      const resume = (await f.overview()).maintenance.instruction!
      const catchup = (await f.summaries()).filter(task => task.endActivityId !== null).at(-1)!
      expect(catchup.blockNumbers).toEqual(protectedBlocks.map(block => block.blockNumber))
      expect(catchup.endActivityId!).toBeLessThan(resume.activityId)
      for (const block of protectedBlocks) {
        const current = (await f.blocks()).find(value => value.blockNumber === block.blockNumber)!
        expect(current.representation).toBe('raw')
        expect(current.summary?.completionActivityId).toBe(catchup.endActivityId)
      }
      for (const task of await f.decisions()) {
        const detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })
        expect(detail.decision?.choices.some(choice => protectedBlocks.some(block => block.blockNumber === choice.blockNumber))).not.toBe(true)
      }
    } finally { vi.restoreAllMocks(); await f.dispose() }
  }, 90_000)

  it('keeps silence and exposes the core failure when the actual resume transaction aborts', async () => {
    const f = await fixture(), commit = pauseMaintenanceCommit(f, 'accept-resume')
    const trigger = "CREATE TRIGGER public_resume_failure BEFORE INSERT ON maintenance_instructions WHEN NEW.kind='resume' BEGIN SELECT RAISE(ABORT,'resume write failed');END"
    let fault: Awaited<ReturnType<typeof maintenanceFaultDatabase>> | undefined, installed = false
    let actual: Promise<unknown> | undefined, failure: { cause: unknown } | undefined, inspected = false
    try {
      await f.seed(); const muted = await silence(f); f.selectModel('cheap')
      actual = retryAtNextRequest(f); void actual.catch(() => {})
      await waitForExecution(commit.entered, AbortSignal.timeout(10000))
      // Source/model/end/entry/Native work is already settled. This exact real resume
      // command is reserved but unforwarded, so fault DDL cannot poison source admission.
      fault = await maintenanceFaultDatabase(f)
      fault.exec(trigger); installed = true
      commit.release(); await expect(actual).rejects.toThrow('resume write failed'); inspected = true
      expect(fault.prepare('SELECT activityId,kind FROM maintenance_instructions ORDER BY activityId DESC LIMIT 1').get()).toEqual({ activityId: BigInt(muted.activityId), kind: 'silence' })
      expect(fault.prepare('SELECT COUNT(*) n FROM summary_results').get()!.n).toBeGreaterThan(0n)
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('resume write failed')
      await expect(Promise.resolve().then(() => retryAtNextRequest(f))).rejects.toThrow('resume write failed')
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      const cleanup: unknown[] = []
      try { await commit.close() } catch (cause: unknown) { cleanup.push(cause) }
      // The expected actual SQL failure was inspected above; joining again is only an
      // ownership obligation, not a new independent work error or a success claim.
      const [joined] = await Promise.allSettled([actual])
      if (!inspected && joined.status === 'rejected') cleanup.push(joined.reason as unknown)
      if (fault !== undefined) {
        try {
          if (installed) {
            const own = fault.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='public_resume_failure'").get()
            if (own?.sql !== trigger) throw new Error('The test-owned resume fault trigger changed or disappeared')
            fault.exec('DROP TRIGGER public_resume_failure')
          }
        } catch (cause: unknown) { cleanup.push(cause) }
        try { fault.close() } catch (cause: unknown) { cleanup.push(cause) }
      }
      try { await f.dispose() } catch (cause: unknown) { cleanup.push(cause) }
      if (cleanup.length !== 0) {
        const errors = [...new Set([...(failure === undefined ? [] : [failure.cause]), ...cleanup])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'Public recovery and actual cleanup failed', { cause: failure === undefined ? errors[0] : failure.cause })
      }
    }
  })

  // The real 900K Native input is only about 4K above the immutable 896K limit.
  // This chain took 33.640s alone; retain its full input and allow two suite workers.
  it('cannot clear actual hard exhaustion while silenced or start another paid recovery', async () => {
    const f = await fixture()
    try {
      await f.seed(); const muted = await silence(f)
      await f.generate('x '.repeat(900000))
      const before = f.trace.length
      expect(await retryAtNextRequest(f)).toEqual({ status: 'exhausted' })
      expect(f.trace).toHaveLength(before); expect((await f.overview()).maintenance.instruction).toEqual(muted)
      expect((await f.summaries()).some(task => task.endActivityId !== null)).toBe(false)
    } finally { await f.dispose() }
  }, 90_000)

  it('restores a successful resume through actual JSONL restart without repeating recovery', async () => {
    const f = await fixture(), reopened: Fixture[] = []
    try {
      await f.seed(); await silence(f); f.selectModel('cheap'); await f.generate('ordinary work before recovery')
      expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
      const mode = (await f.overview()).maintenance, completed = (await f.summaries()).filter(task => task.endActivityId !== null)
      const raw = f.agent.session.snapshotEvents()
      await f.stop()
      const restored = await fixture({ root: f.root, resume: true }); reopened.push(restored)
      expect((await restored.overview()).maintenance).toEqual(mode)
      expect((await restored.summaries()).filter(task => task.endActivityId !== null)).toEqual(completed)
      expect(restored.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(raw)
      expect(restored.adapter.maintenanceRequests).toEqual([])
      const beforeRetry = restored.trace.slice()
      await expect(Promise.resolve().then(() => restored.ctx.shutter.retryMaintenance(restored.agent.id))).rejects.toThrow('silence')
      expect(restored.trace).toEqual(beforeRetry); expect((await restored.overview()).maintenance).toEqual(mode)
    } finally { for (const value of reopened) await value.dispose(); await f.dispose() }
  })
})
