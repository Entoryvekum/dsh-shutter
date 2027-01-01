import { fixtureDirectory } from './fixture-directory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setImmediate as immediate } from 'node:timers/promises'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { MaintenanceTaskFailure } from '../src/maintenance/maintenance-task-failure.js'
import { MaintenanceTaskStopped } from '../src/maintenance/maintenance-task-stop.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

type DecisionFixture = Awaited<ReturnType<typeof maintenanceDecisionFixture>>
const fixtures: { close(): Promise<void> }[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
async function decision() { const f = await maintenanceDecisionFixture({ count: 1 }); fixtures.push(f); return f }
function chunks(f: DecisionFixture): StreamChunk[] {
  const block = f.original.capture.blocks[0]!.block
  return decisionJsonChunks([{ id: block.blockNumber, hash: block.hash!.slice(0, 8), representation: 'reduced', rating: { retentionLevel: 2 } }], { inputTokens: 17, outputTokens: 11 })
}

/** Real SDK/Source/Native/SQL operations. Faults at public Native Promise boundaries preserve
 * the issued operation's real exit before injecting a rejected actual; no OS failure is claimed. */
describe('explicit clean maintenance stop versus real failed IO', () => {
  it('identifies only the original aborted task signal at a pre-IO boundary', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('actor stopped before run')
    actor.abort(cause)
    const reading = vi.spyOn(f.binding.store, 'readMaintenanceTaskPreparation'), adapter = vi.spyOn(f.adapter, 'stream')
    let failure: unknown
    try { await f.run(actor.signal) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(MaintenanceTaskStopped)
    expect((failure as MaintenanceTaskStopped).signal).toBe(actor.signal)
    expect(failure).toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause })
    expect((failure as Error).cause).toBe(cause)
    expect(reading).not.toHaveBeenCalled(); expect(adapter).not.toHaveBeenCalled()
  })

  it('reports a durable no-pull cancellation only after its real end and counters have settled', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('stop immediately after the real maintenance start')
    const begin = f.binding.store.beginMaintenanceCall.bind(f.binding.store)
    vi.spyOn(f.binding.store, 'beginMaintenanceCall').mockImplementation(async input => { const accepted = await begin(input); actor.abort(cause); return accepted })
    const adapter = vi.spyOn(f.adapter, 'stream')
    await expect(f.run(actor.signal)).rejects.toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause })
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull(); expect(detail.calls).toHaveLength(1); expect(adapter).not.toHaveBeenCalled()
    expect(detail.calls[0]!.end).toMatchObject({ kind: 'cancelled', pullObserved: false })
    expect(detail.calls[0]!.local).toBeNull(); expect(detail.calls[0]!.provider).toBeNull(); expect(detail.calls[0]!.pendingCalculations).toEqual([])
    expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='decision'").get())).toEqual({ localIncompleteCalls: 0, providerIncompleteCalls: 0 })
  })

  it('never relabels a real plan actual rejection equal to the actor reason as a clean stop', async () => {
    const f = await decision(), actor = new AbortController(), A = new Error('plan actual and actor reason A'), inspect = f.meter.inspect.bind(f.meter)
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* chunks(f) })
    vi.spyOn(f.meter, 'inspect').mockImplementation((request, signal) => {
      const issued = inspect(request, signal)
      if (!request.inputs.some(input => input.id === 'plan')) return issued
      const actual = issued.actual.then(() => { actor.abort(A); throw A }); void actual.catch(() => {})
      return Object.defineProperty(issued.then(value => value), 'actual', { value: actual }) as typeof issued
    })
    await expect(f.run(actor.signal)).rejects.toBe(A)
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull(); expect(detail.calls).toHaveLength(1)
    expect(detail.calls[0]!.localBill.status).toBe('known'); expect(detail.calls[0]!.providerBill.status).toBe('known')
    expect(f.binding.signal.aborted).toBe(false)
  })

  it.each(['input', 'output'] as const)('keeps a real Sender %s actual rejection equal to the actor reason fatal', async stage => {
    const f = await maintenanceCallFixture(fixtureDirectory); fixtures.push({ close: () => f.dispose() })
    const actor = new AbortController(), A = new Error(`${stage} actual and actor reason A`)
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'actual paid output' } }
      yield { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    if (stage === 'input') {
      const inspect = f.meter.inspect.bind(f.meter)
      vi.spyOn(f.meter, 'inspect').mockImplementation((request, signal) => {
        const issued = inspect(request, signal), actual = issued.actual.then(() => { actor.abort(A); throw A }); void actual.catch(() => {})
        return Object.defineProperty(issued.then(value => value), 'actual', { value: actual }) as typeof issued
      })
    } else {
      const count = f.meter.countOutput.bind(f.meter)
      vi.spyOn(f.meter, 'countOutput').mockImplementation((items, signal) => {
        const issued = count(items, signal), actual = issued.actual.then(() => { actor.abort(A); throw A }); void actual.catch(() => {})
        return Object.defineProperty(issued.then(value => value), 'actual', { value: actual }) as typeof issued
      })
    }
    await expect(f.scope((sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
      baseCallStartActivityId: null, parts: [{ local: 'same cause is not exit success' }] }, actor.signal))).rejects.toBe(A)
    if (stage === 'input') expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n)).toBe(0)
    else {
      expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
      expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
    }
  })

  it('does not swallow an output result failure equal to the real Binding close reason after fulfilled actual', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory); fixtures.push({ close: () => f.dispose() })
    const A = new Error('output result and Binding reason A'), count = f.meter.countOutput.bind(f.meter)
    let closing: ReturnType<typeof f.binding.drain> | undefined
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'received before output result fails' } }
      yield { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    vi.spyOn(f.meter, 'countOutput').mockImplementation((items, signal) => {
      const issued = count(items, signal)
      const result: Promise<number> = issued.then(async () => { await issued.actual; closing = f.binding.drain(A); throw A })
      return Object.defineProperty(result, 'actual', { value: issued.actual }) as typeof issued
    })
    try {
      await expect(f.scope((sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
        baseCallStartActivityId: null, parts: [{ local: 'fulfilled actual is not a successful reading' }] }, new AbortController().signal))).rejects.toBe(A)
      const closure = await closing!; expect(closure.release).toBe('released'); expect(closure.errors).toContain(A)
      expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
      expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
    } finally { await Promise.allSettled([closing]) }
  })

  it('joins genuine SDK cancellation and issued return without importing unreceived finally usage', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('stop this real decision task')
    const entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>(), cleanup = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      entered.resolve()
      try { await deliver.promise; yield chunks(f)[0]! }
      finally { cleanup.resolve(); await release.promise; yield { type: 'usage', usage: { inputTokens: 23, outputTokens: 13, cacheReadTokens: 0, cacheWriteTokens: 0 } } }
    })
    const actual = f.run(actor.signal); let settled = false; void actual.then(() => { settled = true }, () => { settled = true })
    try {
      await entered.promise; actor.abort(cause); deliver.resolve(); await cleanup.promise; await immediate()
      expect(settled).toBe(false)
      release.resolve()
      const stopped = await actual.then(() => null, error => error as unknown)
      expect(stopped).toBeInstanceOf(MaintenanceTaskStopped)
      expect((stopped as MaintenanceTaskStopped).signal).toBe(actor.signal)
      expect(stopped).toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause })
      const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
      expect(detail.decision).toBeNull(); expect(detail.calls[0]!.end!.kind).toBe('cancelled')
      expect(detail.calls[0]!.provider!.quantities).toBeNull()
      expect(detail.calls[0]!.providerBill.status).toBe('unknown'); expect(f.binding.signal.aborted).toBe(false)
    } finally { deliver.resolve(); release.resolve(); await Promise.allSettled([actual]) }
  })

  it('retains a real downstream next rejection even when its object is the actor cancellation reason', async () => {
    const f = await decision(), actor = new AbortController(), A = new Error('downstream next and actor reason A')
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const stop = f.ctx.on('llm/stream', () => (async function* () { entered.resolve(); await release.promise; throw A })())
    const adapter = vi.spyOn(f.adapter, 'stream'), actual = f.run(actor.signal); void actual.catch(() => {})
    try {
      await entered.promise; actor.abort(A); release.resolve()
      const failure = await actual.then(() => null, error => error as unknown)
      expect(failure).toBeInstanceOf(MaintenanceTaskFailure)
      expect((failure as MaintenanceTaskFailure).cause).toBe(A)
      expect(adapter).not.toHaveBeenCalled(); expect(f.binding.signal.aborted).toBe(false)
      const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
      expect(detail.decision).toBeNull(); expect(detail.calls).toHaveLength(1)
      expect(detail.calls[0]!.end!.kind).toBe('error'); expect(detail.calls[0]!.providerBill.status).toBe('unknown')
      expect(detail.calls[0]!.response!.streamOutcome).toMatchObject({ error: { code: 'TRANSPORT', message: 'Maintenance stream failed' } })
      expect(detail.calls[0]!.response!.streamOutcome.finish).toBeUndefined()
    } finally { release.resolve(); await Promise.allSettled([actual]); stop() }
  })

  it.each(['prompt', 'plan'] as const)('stops after late-summary payload IO for the %s before issuing the original-I plan Native work', async stage => {
    const f = await maintenanceDecisionFixture({ count: 1, lateSummary: true }); fixtures.push(f)
    const actor = new AbortController(), reason = new Error('actor stopped after the late accepted summary payloads')
    const task = await f.binding.store.readMaintenanceTaskPreparation({ taskStartActivityId: f.task.taskStartActivityId })
    if (task.purpose !== 'decision') throw new Error('Decision fixture returned another task')
    expect(f.original.summaries).toEqual([])
    // The prompt reads minimal first. Only a completed downgrade needs reduced for the plan.
    const { reducedPayloadId, minimalPayloadId } = task.targets[0]!.summary
    expect(reducedPayloadId).not.toBe(minimalPayloadId)
    const stopId = stage === 'prompt' ? minimalPayloadId : reducedPayloadId
    const read = f.binding.store.readPayloads.bind(f.binding.store), inspect = f.meter.inspect.bind(f.meter)
    let stoppedAfterPayload = false, planAdmissions = 0
    vi.spyOn(f.binding.store, 'readPayloads').mockImplementation(async input => {
      const payloads = await read(input)
      if (input.payloadIds.includes(stopId)) { stoppedAfterPayload = true; actor.abort(reason) }
      return payloads
    })
    vi.spyOn(f.meter, 'inspect').mockImplementation((input, signal) => {
      if (input.inputs.some(value => value.id === 'plan')) planAdmissions++
      return inspect(input, signal)
    })
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* chunks(f) })
    await expect(f.run(actor.signal)).rejects.toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause: reason })
    expect(stoppedAfterPayload).toBe(true); expect(planAdmissions).toBe(0)
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull()
    if (stage === 'prompt') {
      expect(f.adapter.stream).not.toHaveBeenCalled()
      expect(detail.calls).toEqual([])
    } else {
      expect(detail.calls).toHaveLength(1)
      expect(detail.calls[0]!.end!.kind).toBe('complete')
      expect(detail.calls[0]!.localBill.status).toBe('known'); expect(detail.calls[0]!.providerBill.status).toBe('known')
    }
    expect(f.original.summaries).toEqual([]); expect(f.binding.signal.aborted).toBe(false)
  })

  it('does not turn a rejected SQL operation equal to the actor reason into a clean stop', async () => {
    const f = await decision(), actor = new AbortController(), A = new Error('preparation read and actor reason A')
    const read = f.binding.store.readMaintenanceTaskPreparation.bind(f.binding.store)
    vi.spyOn(f.binding.store, 'readMaintenanceTaskPreparation').mockImplementation(async input => { await read(input); actor.abort(A); throw A })
    const adapter = vi.spyOn(f.adapter, 'stream')
    await expect(f.run(actor.signal)).rejects.toBe(A)
    expect(adapter).not.toHaveBeenCalled(); expect(f.binding.signal.aborted).toBe(false)
  })

  it('stops an already retired eligible model attempt at the retry-delay boundary', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('cancel while eligible retry delay owns no model IO')
    vi.spyOn(f.ctx.llm, 'providerRetryPolicy').mockReturnValue({ mode: 'normal', maxRetries: 1, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 })
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'received partial output before the eligible provider failure' } }
      yield chunks(f)[1]!; throw new LlmError('eligible retired attempt', 'RATE_LIMIT')
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const accept = f.binding.store.acceptLocalCallEntry.bind(f.binding.store)
    vi.spyOn(f.binding.store, 'acceptLocalCallEntry').mockImplementation(async input => {
      const accepted = await accept(input)
      // All commit continuations retire before the next timers phase. The real paid error
      // is already observed when this actual retry delay is cancelled, not overwritten.
      timer = setTimeout(() => actor.abort(cause), 0)
      return accepted
    })
    try {
      await expect(f.run(actor.signal)).rejects.toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause })
      expect(adapter).toHaveBeenCalledTimes(1)
      const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
      expect(detail.decision).toBeNull(); expect(detail.calls[0]!.end!.kind).toBe('error')
      expect(detail.calls[0]!.localBill.status).toBe('known'); expect(detail.calls[0]!.providerBill.status).toBe('known')
    } finally { clearTimeout(timer) }
  })

  it('preserves a real provider failure when actor cancellation arrives during the same invocation', async () => {
    const f = await decision(), actor = new AbortController(), A = new LlmError('actual adapter failure during actor stop', 'INVALID_REQUEST')
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'partial real output before adapter failure' } }
      yield chunks(f)[1]!
      actor.abort(A)
      throw A
    })
    const failure = await f.run(actor.signal).then(() => null, error => error as unknown)
    expect(failure).toBeInstanceOf(MaintenanceTaskFailure)
    expect((failure as MaintenanceTaskFailure).cause).toBeInstanceOf(LlmError)
    expect(((failure as MaintenanceTaskFailure).cause as LlmError).failure.code).toBe('INVALID_REQUEST')
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull(); expect(detail.calls[0]!.end!.kind).toBe('error')
    expect(detail.calls[0]!.response!.streamOutcome.error).toEqual({ code: 'INVALID_REQUEST', message: 'Maintenance stream failed' })
    expect(detail.calls[0]!.providerBill.status).toBe('known'); expect(detail.calls[0]!.localBill.status).toBe('known')
  })

  it('keeps the original complete end when the actor stops only after real IO has completed', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('stop after completed SDK output and end')
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* chunks(f) })
    const accept = f.binding.store.acceptProviderCallEntry.bind(f.binding.store)
    vi.spyOn(f.binding.store, 'acceptProviderCallEntry').mockImplementation(async input => { const accepted = await accept(input); actor.abort(cause); return accepted })
    await expect(f.run(actor.signal)).rejects.toMatchObject({ name: 'MaintenanceTaskStopped', taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause })
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull(); expect(detail.calls[0]!.end!.kind).toBe('complete')
    expect(detail.calls[0]!.response!.streamOutcome.finish).toEqual({ kind: 'stop' })
    expect(detail.calls[0]!.response!.streamOutcome.error).toBeUndefined()
    expect(detail.calls[0]!.providerBill.status).toBe('known'); expect(detail.calls[0]!.localBill.status).toBe('known')
  })

  it('does not cover a settled provider error with a later actor cancellation', async () => {
    const f = await decision(), actor = new AbortController(), cause = new Error('stop after error accounting')
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield chunks(f)[1]!; throw new LlmError('actual provider failure stays visible', 'INVALID_REQUEST')
    })
    const accept = f.binding.store.acceptProviderCallEntry.bind(f.binding.store)
    vi.spyOn(f.binding.store, 'acceptProviderCallEntry').mockImplementation(async input => { const accepted = await accept(input); actor.abort(cause); return accepted })
    const failure = await f.run(actor.signal).then(() => null, error => error as unknown)
    expect(failure).toBeInstanceOf(MaintenanceTaskFailure)
    expect((failure as MaintenanceTaskFailure).cause).toBeInstanceOf(LlmError)
    expect(((failure as MaintenanceTaskFailure).cause as LlmError).failure.code).toBe('INVALID_REQUEST')
    const detail = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
    expect(detail.decision).toBeNull(); expect(detail.calls[0]!.providerBill.status).toBe('known')
  })
})
