import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { MaintenanceRunner } from '../src/maintenance/maintenance-runner.js'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import { rawSeq } from '../src/storage/primitives.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

type Fixture = Awaited<ReturnType<typeof maintenanceDecisionFixture>>
function response(f: Fixture, renew: boolean): StreamChunk[] {
  return decisionJsonChunks(f.original.capture.blocks.map(captured => ({
    id: captured.block.blockNumber,
    hash: captured.block.hash.slice(0, 8),
    representation: renew ? 'raw' : 'hidden',
    ...(renew ? { rating: { retentionLevel: 2 as const } } : {}),
  })), { inputTokens: 17, outputTokens: 11 })
}

/** Actual Sender/SDK/Native/SQLite, with a second real renewal source only in the dependency
 * case. This is a domain interleaving test, not permission for two production foreground lanes. */
it.for(['unchanged', 'renewal', 'reference'] as const)('keeps final decision comparison outside SQL and checks actual dependency state=%s', async (change, test) => {
  const changed = change !== 'unchanged'
  const f = await maintenanceDecisionFixture({ count: 1 })
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const capture = f.binding.store.captureDecisionEconomics.bind(f.binding.store)
  const inspect = f.meter.inspect.bind(f.meter)
  let captured = false, held = false, modelCalls = 0
  let parent: MaintenanceRunner | undefined
  let running: ReturnType<typeof f.run> | undefined
  vi.spyOn(f.binding.store, 'captureDecisionEconomics').mockImplementation(async input => {
    const result = await capture(input); captured = true; return result
  })
  const inspections = vi.spyOn(f.meter, 'inspect').mockImplementation((request, signal) => {
    const actual = inspect(request, signal)
    if (!captured || held) return actual
    held = true
    return Object.assign(actual.then(async value => {
      await actual.actual; entered.resolve(); await permit.promise; return value
    }), { actual: actual.actual })
  })
  vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
    modelCalls++
    yield* response(f, request.system === 'Independent real renewal source')
  })
  try {
    running = f.run(undefined, runner => { parent = runner })
    await waitForExecution(entered.promise, test.signal)
    // Genuine metadata receives a raw fact while the final comparison is still pending.
    const event = f.handle.agent.session.append('request/context', { provider: 'startup-test', model: 'fixed' })
    await waitForExecution(f.intake.receivedRaw, test.signal)
    const raw = await waitForExecution(f.binding.ordered.captureCurrent(() =>
      f.binding.store.readRawRefsBySeqs({ seqs: [rawSeq(event.seq)] })), test.signal)
    expect(raw[0]!.seq).toBe(event.seq)
    const paid = await waitForExecution(f.binding.ordered.captureCurrent(() =>
      f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })), test.signal)
    expect(paid.decision).toBeNull()
    expect(paid.calls).toHaveLength(1)
    expect(paid.calls[0]!.end).not.toBeNull()
    expect(paid.calls[0]!.providerBill.status).toBe('known')
    expect(paid.calls[0]!.localBill.status).toBe('known')
    if (change === 'renewal') {
      const task = await f.binding.ordered.captureCurrent(() => f.binding.store.beginDecisionTask({
        contextMeasurementActivityId: f.task.contextMeasurementActivityId,
        schedulingRoute: { provider: 'startup-test', model: 'fixed' }, force: false, targets: f.task.targets,
      }))
      const renewed = await f.intake.withApplicationSource(
        () => f.intake.readCallInputMaterial(f.original.capture.firstManagedRawBoundary),
        async (_initial, at) => {
          const peer: MaintenanceRunner = new MaintenanceRunner({ ctx: f.ctx, binding: f.binding,
            meter: f.meter, sourceAt: at, readLiveReferences: () => [parent!, peer] })
          return peer.runDecision(task.taskStartActivityId, f.original, {
            route: { provider: 'startup-test', model: 'fixed' }, price: f.price,
            controls: { ...f.controls, system: 'Independent real renewal source' },
          }, 0.1, f.binding.signal)
        },
      )
      expect(renewed).not.toBeNull()
      expect(renewed!.authorizedBlockNumbers).toEqual([])
    } else if (change === 'reference') {
      const task = await f.binding.ordered.captureCurrent(() => f.binding.store.beginDecisionTask({
        contextMeasurementActivityId: f.task.contextMeasurementActivityId,
        schedulingRoute: { provider: 'startup-test', model: 'fixed' }, force: false, targets: f.task.targets,
      }))
      await f.intake.withApplicationSource(
        () => f.intake.readCallInputMaterial(f.original.capture.firstManagedRawBoundary),
        async (_initial, at) => {
          const sender: MaintenanceCallSender = new MaintenanceCallSender({ ctx: f.ctx,
            binding: f.binding, meter: f.meter, taskStartActivityId: task.taskStartActivityId,
            rawEnd: f.original.capture.rawEnd, sourceAt: at, readLiveReferences: () => [parent!, sender] })
          try {
            await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price,
              controls: { purpose: 'compaction', system: 'Independent real cache reference' },
              baseCallStartActivityId: null, parts: [{ local: 'A genuinely different publicly sent input' }],
            }, f.binding.signal)
          } finally { await sender.close() }
        },
      )
    }
    const encoded = inspections.mock.calls.length
    permit.resolve()
    const result = await waitForExecution(running, test.signal)
    expect(inspections).toHaveBeenCalledTimes(encoded) // Reuse or decline; no encoding after acceptance is queued.
    if (changed) {
      expect(result).toBeNull()
      const current = await f.binding.ordered.captureCurrent(() => f.binding.store.readCallDetails({
        kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId,
      }))
      expect(current.decision).toBeNull()
      expect(current.calls[0]!.providerBill).toEqual(paid.calls[0]!.providerBill)
      expect(current.calls[0]!.localBill).toEqual(paid.calls[0]!.localBill)
      const block = (await f.binding.store.readBlocks({ afterNumber: null, limit: 10 })).blocks[0]!
      expect(block.rating!.retentionLevel).toBe(change === 'renewal' ? 2 : 0)
      expect(block.candidateMeasurementActivityId).toBe(change === 'renewal' ? null : f.task.targets[0]!.measurementActivityId)
    } else {
      expect(result).not.toBeNull()
      expect(result!.authorizedBlockNumbers).toEqual([1])
    }
    expect(modelCalls).toBe(changed ? 2 : 1)
    expect(f.faults).toEqual([])
    expect(f.binding.signal.aborted).toBe(false)
  } finally {
    permit.resolve()
    try { await running } finally { vi.restoreAllMocks(); await f.close() }
  }
})
