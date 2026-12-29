import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'

/** Actual complete-task observations only wake the test. Every threshold and selected set
 * below comes from the public SQL projection and its real accepted source transactions. */
describe('automatic preparation by new unprepared volume rather than total active context', () => {
  // Foreground requests and two summaries perform real Source/Native work. A serial
  // run took 35.084s; the two-worker full run completed both batches but still had the final
  // foreground IO outstanding at 40s. This local integration budget includes actual host
  // drain and is not a product latency target.
  it('prepares the first 64K context once, then admits 70K of new raw even with only 20K unprotected and no eligible K', async () => {
    const f = await fixture({ seedRepetitions: 11000, summaryLevel: 4 })
    const first = Promise.withResolvers<void>(),
      second = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>(),
      allow = Promise.withResolvers<void>()
    let completed = 0
    const stop = f.ctx.on('shutter/maintenance-settled', (operation, success) => {
      if (
        operation.session === f.agent.session &&
        operation.reference.kind === 'summary' &&
        success
      ) {
        if (++completed === 1) first.resolve()
        else second.resolve()
      }
    })
    try {
      await f.seed()
      await waitForExecution(first.promise, AbortSignal.timeout(10000))
      const initial = (await f.summaries()).filter((task) => task.endActivityId !== null)
      expect(initial).toHaveLength(1)
      expect(initial[0]!.blockNumbers).toEqual([1])
      const prepared = (await f.blocks())[0]!,
        ready = await f.overview()
      expect(prepared.rating!.retentionLevel).toBe(4)
      expect(prepared.expiryActivityId).toBeNull()
      expect(ready.quality.current!.inputTokens).toBeGreaterThanOrEqual(64000)
      expect(ready.volume).toMatchObject({ pendingTokens: 0, pendingMeasurements: 0 })
      expect((await f.decisions()).filter((task) => task.endActivityId !== null)).toEqual([])
      await f.generate('n '.repeat(20000))
      await f.generate('seal the first new source below the new-volume threshold')
      const partial = await f.overview(),
        partialBlocks = await f.blocks()
      expect(partial.quality.current!.inputTokens).toBeGreaterThan(64000)
      expect(partial.volume.pendingTokens).toBeGreaterThan(19000)
      expect(partial.volume.pendingTokens).toBeLessThan(21000)
      expect(partial.volume.pendingMeasurements).toBe(0)
      expect((await f.summaries()).filter((task) => task.endActivityId !== null)).toEqual(initial)
      expect(partialBlocks[0]!.rating).toEqual(prepared.rating)
      expect(partialBlocks[0]!.expiryActivityId).toBeNull()
      expect(f.trace.filter((kind) => kind === 'preparation')).toHaveLength(1)
      // Hold the second response until we have observed the two distinct populations.
      // A new user message here would move protection and hide an admission error.
      let retried = false
      const remove = f.ctx.on('agent/request-finish', async ({ reason }, next) => {
        if (reason.kind !== 'error' || retried) return next()
        retried = true
        return { kind: 'retry' }
      })
      f.setHook(async (_request, kind) => {
        // DSH appends the new user message after the first request hook. A real
        // retry re-enters the hook with the same latest user and permits sealing.
        if (kind === 'foreground' && !retried)
          return (async function* (): AsyncGenerator<StreamChunk> {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { code: 'network', message: 'retry this request' },
              },
            }
          })()
        if (kind !== 'preparation') return
        entered.resolve()
        await allow.promise
      })
      try {
        await f.generate('m '.repeat(50000))
      } finally {
        remove()
      }
      expect(retried).toBe(true)
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      const pending = await f.overview()
      const sealed = await f.blocks()
      expect(sealed[1]!.protection.latestUserInputActivityId).toBeNull()
      expect(sealed[2]!.protection.latestUserInputActivityId).not.toBeNull()
      expect(sealed[0]!.expiryActivityId).toBeNull()
      expect(pending.volume.pendingTokens).toBeGreaterThan(69000)
      expect(pending.volume.pendingTokens).toBeLessThan(71000)
      expect(pending.statistics.unpreparedWaitingTokens).toBe(partial.volume.pendingTokens)
      expect(pending.statistics.compressibleTokens).toBe(0)
      allow.resolve()
      await waitForExecution(second.promise, AbortSignal.timeout(10000))
      const batches = (await f.summaries()).filter((task) => task.endActivityId !== null),
        after = await f.overview(),
        blocks = await f.blocks()
      expect(batches).toHaveLength(2)
      expect(batches[0]).toEqual(initial[0])
      expect(batches[1]!.blockNumbers).toEqual([2, 3])
      expect(batches[1]!.sourceEndActivityId).toBe(
        blocks.find((block) => block.blockNumber === 3)!.sealActivityId,
      )
      expect(after.volume).toMatchObject({ pendingTokens: 0, pendingMeasurements: 0 })
      expect(blocks[0]!.summary).toEqual(prepared.summary)
      expect(blocks[0]!.rating).toEqual(prepared.rating)
      expect(
        blocks
          .filter((block) => block.sealActivityId !== null)
          .every((block) => block.summary !== null && block.rating!.retentionLevel === 4),
      ).toBe(true)
      expect(f.trace.filter((kind) => kind === 'preparation')).toHaveLength(2)
      expect((await f.decisions()).filter((task) => task.endActivityId !== null)).toEqual([])
      await f.generate('high total context alone cannot prepare this already completed set again')
      expect(f.trace.filter((kind) => kind === 'preparation')).toHaveLength(2)
      expect((await f.summaries()).filter((task) => task.endActivityId !== null)).toEqual(batches)
    } finally {
      allow.resolve()
      stop()
      await f.dispose()
    }
  }, 90_000)
})
