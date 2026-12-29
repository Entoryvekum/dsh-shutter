import { expect, it } from 'vitest'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { unpricedResponse } from '../economic-reference.js'
import { forkRoute, forkSessionFixture as fixture } from '../fork-session-fixture.js'

type Host = Awaited<ReturnType<typeof fixture>>
const rolloverPrices = {
  models: {
    fixed: {
      fixedCost: 1000000,
      tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 2, outputPrice: 2 },
        { tierOrdinal: 1, lowerBoundTokens: 4096, hitPrice: 2, missPrice: 4, outputPrice: 3 },
      ],
    },
  },
}

async function facts(f: Host, id = f.agent.id) {
  const db = await f.database(id)
  try {
    return {
      calls: db
        .prepare(
          `SELECT s.eventActivityId,s.tierOrdinal,c.hotStatus,c.normalMissTokens
        FROM foreground_settlements s LEFT JOIN foreground_requests r ON r.endActivityId=s.eventActivityId
        LEFT JOIN call_cache_inputs c ON c.callStartActivityId=r.startActivityId ORDER BY s.eventActivityId`,
        )
        .all(),
      boundaries: db
        .prepare('SELECT * FROM foreground_tier_boundaries ORDER BY crossingSettlementActivityId')
        .all(),
    }
  } finally {
    db.close()
  }
}

it.each([0.5, 1, 2])(
  'retains the first non-append crossing through fork, return and restart (correction %s)',
  async (correction) => {
    const correctedPrices = {
      models: {
        fixed: {
          ...rolloverPrices.models.fixed,
          tokenCorrection: correction,
          tiers: rolloverPrices.models.fixed.tiers.map((tier) => ({
            ...tier,
            lowerBoundTokens: tier.lowerBoundTokens * correction,
          })),
        },
      },
    }
    const f = await fixture('nonappend-tier', { rolloverPrices: correctedPrices })
    let cold: Host | undefined
    const highInput = 'new header' + ' apple'.repeat(5000)
    try {
      await f.generate('small input')
      const restore = f.ctx.on(
        'agent/request',
        async (_, next) => ({ ...(await next()), system: highInput }),
        { prepend: true },
      )
      try {
        await f.generate('changed prefix')
        await f.settleForeground(f.agent)
      } finally {
        restore()
      }
      const history = await f.prefix()
      const cut = history.findLast((e) => deriveEventMessage(e) !== null)!
      const original = await facts(f)
      expect(original.calls.map((row) => row.tierOrdinal)).toEqual([0, 1])
      expect(original.boundaries).toMatchObject([
        {
          crossingSettlementActivityId: original.calls[1]!.eventActivityId,
          supportStatus: 'unsupported-prefix',
          normalMissTokens: null,
        },
      ])
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut.seq, {
        sessionId: SessionId('nonappend-tier-child'),
        agentOptions: forkRoute,
      })
      expect(await facts(f, child.id)).toEqual(original)
      await f.generate('short header restored', child)
      await f.generate('real appended content' + ' pear'.repeat(5200), child)
      await f.settleForeground(child)
      const continued = await facts(f, child.id)
      expect(continued.calls.map((row) => row.tierOrdinal)).toEqual([0, 1, 0, 1])
      expect(continued.calls.at(-1)!.hotStatus).toBe('known')
      expect(continued.boundaries).toEqual(original.boundaries)
      expect(await f.prefix()).toEqual(history)
      expect(await facts(f)).toEqual(original)
      await f.prefix(child)
      await f.dispose()
      cold = await fixture('nonappend-tier-reopen', {
        root: f.root,
        sessionId: child.id,
        resume: true,
        rolloverPrices: correctedPrices,
      })
      expect(await facts(cold)).toEqual(continued)
      await cold.generate('continue after restart')
      await cold.settleForeground(cold.agent)
      expect(cold.adapter.requests).toHaveLength(1)
      expect((await facts(cold)).boundaries).toEqual(original.boundaries)
    } finally {
      await cold?.dispose()
      await f.dispose()
    }
  },
)

it('blocks a first crossing after an unpriced response but allows a branch made before it to cross', async () => {
  const f = await fixture('unclassified-tier', { rolloverPrices })
  try {
    await f.generate('original input')
    await f.settleForeground(f.agent)
    const cut = (await f.prefix()).findLast((e) => deriveEventMessage(e) !== null)!
    const stop = f.ctx.on('llm/stream', unpricedResponse, { prepend: true })
    try {
      await f.generate('answered by another middleware')
    } finally {
      stop()
    }
    await f.generate('low input after unknown')
    const large = 'additional input' + ' pear'.repeat(5300)
    await f.generate(large)
    await f.settleForeground(f.agent)
    const original = await facts(f)
    expect(original.calls.map((row) => row.tierOrdinal)).toEqual([0, null, 0, 1])
    expect(original.calls[2]!.hotStatus).toBe('unknown')
    expect(original.calls[3]!.hotStatus).toBe('known')
    expect(original.boundaries).toEqual([])
    const history = await f.prefix()
    const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut.seq, {
      sessionId: SessionId('classified-tier-child'),
      agentOptions: forkRoute,
    })
    await f.generate(large, child)
    await f.settleForeground(child)
    const branch = await facts(f, child.id)
    expect(branch.calls.map((row) => row.tierOrdinal)).toEqual([0, 1])
    expect(branch.boundaries).toMatchObject([
      {
        crossingSettlementActivityId: branch.calls[1]!.eventActivityId,
        supportStatus: 'hot-append',
      },
    ])
    expect(await f.prefix()).toEqual(history)
    expect(await facts(f)).toEqual(original)
    await f.generate('continue after the branch')
    await f.settleForeground(f.agent)
    expect((await facts(f)).boundaries).toEqual([])
  } finally {
    await f.dispose()
  }
})
