import { afterEach, describe, expect, it, vi } from 'vitest'
import { MaintenanceTaskStopped } from '../src/maintenance/maintenance-task-stop.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

afterEach(() => { vi.restoreAllMocks() })

describe('request cancellation between successful SQL and an unissued Native reading', () => {
  it('stops cleanly after actual economic sources settle without issuing a canceled Native input', async () => {
    const f = await maintenanceDecisionFixture({ count: 1 }), actor = new AbortController(), reason = new Error('request stopped after successful economic source IO')
    const capture = f.binding.store.captureDecisionEconomics.bind(f.binding.store)
    const inspect = f.meter.inspect.bind(f.meter)
    let abortedAdmissions = 0
    vi.spyOn(f.meter, 'inspect').mockImplementation((input, signal) => {
      if (signal?.aborted) abortedAdmissions++
      return inspect(input, signal) // Passive observation; actual/result remain the real meter operation.
    })
    vi.spyOn(f.binding.store, 'captureDecisionEconomics').mockImplementation(async input => {
      const sources = await capture(input)
      actor.abort(reason)
      return sources // The real SQL operation succeeded; no failed IO is being normalized.
    })
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      const block = f.original.capture.blocks[0]!.block
      yield* decisionJsonChunks([{ id: block.blockNumber, hash: block.hash!.slice(0, 8), representation: 'reduced', rating: { retentionLevel: 2 } }], { inputTokens: 17, outputTokens: 11 })
    })
    try {
      const error = await f.run(actor.signal).then(() => undefined, error => error as unknown)
      const details = await f.binding.store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.task.taskStartActivityId })
      expect(details.decision).toBeNull(); expect(details.calls[0]!.end!.kind).toBe('complete')
      expect(details.calls[0]!.localBill.status).toBe('known'); expect(details.calls[0]!.providerBill.status).toBe('known')
      expect(f.binding.signal.aborted).toBe(false)
      expect(abortedAdmissions).toBe(0)
      expect(error).toBeInstanceOf(MaintenanceTaskStopped)
      expect(error).toMatchObject({ taskStartActivityId: f.task.taskStartActivityId, signal: actor.signal, cause: reason })
    } finally { await f.close() }
  })
})
