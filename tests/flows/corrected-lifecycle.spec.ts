import { expect, it } from 'vitest'
import { maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'

function options(tokenCorrection: number) {
  return {
    summaryLevel: 1 as const,
    rolloverPrices: {
      models: {
        fixed: {
          tokenCorrection,
          fixedCost: 1e10,
          tiers: [
            { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 2, outputPrice: 3 },
          ],
        },
      },
    },
  }
}

it('uses corrected seal, first context, age and later batch volumes while retaining raw history across reopen', async () => {
  let f = await fixture(options(2))
  try {
    const batches: number[][] = []
    f.setHook(async (request, kind) => {
      if (kind === 'preparation') batches.push(requestedBlocks(request).map((b) => b.id))
    })
    await f.generate(' apple'.repeat(3300))
    await f.generate('next')
    expect((await f.blocks())[0]!.sealActivityId).not.toBeNull()
    expect(batches).toEqual([])
    await f.generate(' apple'.repeat(31000))
    await f.generate('finish the first batch')
    await expect
      .poll(async () => (await f.overview()).statistics.summarizedBlocks, { timeout: 10000 })
      .toBe(2)
    expect(batches).toEqual([[1, 2]])
    const first = (await f.overview()).quality.current!
    expect(first.inputTokens).toBeLessThan(64000)
    expect(first.inputTokens * 2).toBeGreaterThanOrEqual(64000)
    await f.generate(' apple'.repeat(3250))
    await f.generate('observe age')
    const age =
      (await f.overview()).foregroundHistory!.reading.tokens -
      (await f.blocks())[0]!.rating!.ratedAtTokens
    expect(age).toBeLessThan(4000)
    expect(age * 2).toBeGreaterThanOrEqual(4000)
    const expiry = (await f.blocks())[0]!.expiryActivityId
    expect(expiry).not.toBeNull()
    await f.generate(' apple'.repeat(30500))
    await f.generate('finish second batch')
    await expect
      .poll(async () => (await f.overview()).statistics.summarizedBlocks, { timeout: 10000 })
      .toBe(4)
    expect(batches).toEqual([
      [1, 2],
      [3, 4],
    ])
    await f.dispose()
    f = await fixture({ ...options(0.5), root: f.root, resume: true })
    expect((await f.blocks())[0]!.expiryActivityId).toBe(expiry)
    await f.generate(' apple'.repeat(7200))
    await f.generate('shorter than the corrected seal threshold')
    expect((await f.overview()).statistics.sealedBlocks).toBe(4)
    expect(f.trace).toEqual(['foreground', 'foreground'])
  } finally {
    await f.dispose()
  }
}, 60000)
