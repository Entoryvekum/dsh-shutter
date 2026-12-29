import { expect, it } from 'vitest'
import { LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ActivityId } from '../../src/storage/primitives.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'

const prices = {
  models: {
    fixed: {
      fixedCost: 40000,
      tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
        { tierOrdinal: 1, lowerBoundTokens: 20000, hitPrice: 0.75, missPrice: 3, outputPrice: 7 },
      ],
    },
  },
}

it.each([1, 2])(
  'carries the first actual tier crossing into a decision with original local output and restores its evidence unchanged (factor %s)',
  async (factor) => {
    const rolloverPrices = {
      models: {
        fixed: {
          tokenCorrection: factor,
          fixedCost: factor * prices.models.fixed.fixedCost,
          tiers: prices.models.fixed.tiers.map((t) => ({
            ...t,
            lowerBoundTokens: t.lowerBoundTokens * factor,
          })),
        },
      },
    }
    const f = await fixture({ rolloverPrices })
    const starts: ActivityId[] = []
    const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
      if (
        notice.kind === 'committed' &&
        notice.sessionId === f.agent.id &&
        notice.change.kind === 'foreground-request-start'
      )
        starts.push(notice.change.activityId)
    })
    let reopened: typeof f | undefined
    try {
      await f.seed()
      const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
      f.setHook(async (_request, kind) => {
        if (kind === 'decision') throw new LlmError('hold the prepared waiting interval', 'AUTH')
      })
      try {
        f.ctx.shutter.requestRollover(f.agent.session)
        await f.generate('Prepare the original sample before accumulating low-tier waiting.')
      } finally {
        remove()
        f.setHook(undefined)
      }
      expect((await f.overview()).maintenance.mode).toBe('silenced')
      const block = (await f.blocks())[0]!
      expect(block.candidateMeasurementActivityId).not.toBeNull()
      await f.generate('First complete low-tier waiting call.')
      await f.generate('Second complete low-tier waiting call.')
      await f.generate('^~`|'.repeat(3000))
      await f.settleForeground(f.agent)
      const calls = await Promise.all(
        starts.map(
          async (startActivityId) =>
            (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'call', startActivityId }))
              .calls[0]!,
        ),
      )
      const crossing = calls.at(-1)!,
        previous = calls.at(-2)!
      expect(previous.local!.inputTokens).toBeLessThan(20000)
      expect(crossing.local!.inputTokens).toBeGreaterThanOrEqual(20000)
      expect(crossing.local).toMatchObject({
        reasoningTokens: 0,
        visibleOutputTokens: 1,
        tierOrdinal: 1,
      })
      expect(crossing.provider?.quantities).toBeNull()
      const source = await maintenanceReadDatabase(f)
      const sampleBasis = block.sample!.basisActivityId
      try {
        expect(
          source
            .prepare(
              'SELECT crossingSettlementActivityId,inputTokens,normalMissTokens,supportStatus FROM foreground_tier_boundaries',
            )
            .all(),
        ).toEqual([
          {
            crossingSettlementActivityId: BigInt(crossing.end!.activityId),
            inputTokens: BigInt(crossing.local!.inputTokens),
            normalMissTokens: BigInt(crossing.local!.inputTokens - previous.local!.inputTokens),
            supportStatus: 'hot-append',
          },
        ])
      } finally {
        source.close()
      }
      const waitingCalls = calls.filter(
        (call) =>
          call.end!.activityId > sampleBasis && call.end!.activityId < crossing.end!.activityId,
      ).length
      expect(waitingCalls).toBeGreaterThan(0)
      // Independent complete warm-request bills: price exactly the same previous cached
      // input, appended suffix and one body token under each tier, then compare the bills.
      const appended = crossing.local!.inputTokens - previous.local!.inputTokens
      const lowFee = previous.local!.inputTokens * 0.25 + appended + 2
      const highFee = previous.local!.inputTokens * 0.75 + appended * 3 + 7
      const expectedJ = factor * waitingCalls * (highFee - lowFee)

      const continuation = 'Continue the original low-tier conversation after recovery.'
      // The crossing creates a short pending tail. Its value cannot trigger a summary.
      const before = f.trace.length
      const comparison = () => f.ctx.shutterUI.snapshot().footers.find(row => row.owner === f.agent.id)?.comparison
      let precheck: ReturnType<typeof comparison>
      f.setHook(async (_request, kind) => {
        if (kind === 'decision') precheck = comparison()
      })
      const [recovery] = await Promise.all([
        f.ctx.shutter.retryMaintenance(f.agent.id),
        f.generate(continuation),
      ])
      expect(recovery).toEqual({ status: 'resumed' })
      expect(f.trace.slice(before)).toEqual(['decision', 'foreground'])
      const tail = (await f.overview()).volume.pendingTokens
      expect(tail).toBeGreaterThan(0)
      expect(tail).toBeLessThan(64000)
      await f.settleForeground(f.agent)
      expect(starts).toHaveLength(calls.length + 1)
      const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(sent).toContain(continuation)
      expect(sent).toContain('Prepared public Runtime summary.')
      expect(sent).not.toContain('UNIQUE RAW BLOCK 1')
      const resumed = (
        await f.ctx.shutter.readCallDetails(f.agent.id, {
          kind: 'call',
          startActivityId: starts.at(-1)!,
        })
      ).calls[0]!
      expect(resumed.local!.inputTokens).toBeLessThan(20000)
      expect(resumed.local!.tierOrdinal).toBe(0)
      const hits = resumed.local!.cacheRead
      if (hits === null) throw new Error('Expected a measured cache prefix after replacement')
      expect(resumed.localBill.amount).toBe(
        factor * (resumed.local!.inputTokens - hits + hits * 0.25 + 2),
      )
      const task = (await f.decisions()).findLast((candidate) => candidate.endActivityId !== null)!
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: 'decision-task',
        taskStartActivityId: task.startActivityId,
      })
      const decision = detail.decision!
      expect(decision.force).toBe(false)
      expect(decision.amounts.J).toMatchObject({ status: 'approximate', amount: expectedJ })
      expect(decision.amounts.Hquality.amount).toBe(0)
      // The warm suffix has grown well beyond the sample. At the post-plan
      // price only the original budget can change from hit to miss.
      const sample = block.sample!
      expect(sample.sourceRepresentation).toBe('raw')
      // All earlier waiting calls paid the low hit price. Only the crossing call
      // paid the high hit price. Each carried the same recoverable body.
      const saved = sample.rawContextTokens - sample.reducedContextTokens!
      expect(saved).toBeGreaterThan(0)
      expect(decision.amounts.Hkv.amount).toBe(factor * saved * (0.25 * waitingCalls + 0.75))
      const originalBudget = sample.rawContextTokens - sample.prefixContextTokens
      expect(originalBudget).toBeGreaterThan(0)
      expect(decision.plan!.inputTokens).toBeLessThan(20000)
      expect(decision.cacheEvidence).toHaveLength(1)
      const evidence = decision.cacheEvidence[0]!
      const warmSuffix = evidence.sharedPrefixTokens! - evidence.rewritePosition
      expect(warmSuffix).toBeGreaterThan(originalBudget)
      expect(evidence.postTierOrdinal).toBe(0)
      expect(evidence.rebuildTokens).toBe(originalBudget)
      const warmBill = warmSuffix * 0.25
      const rewrittenBill = (warmSuffix - originalBudget) * 0.25 + originalBudget
      expect(decision.amounts.Kcache.amount).toBe(factor * (40000 + rewrittenBill - warmBill))
      expect(precheck).toMatchObject({
        benefit: factor * saved * (0.25 * waitingCalls + 0.75) + expectedJ,
        threshold: 0.9 * factor * (40000 + 0.75 * originalBudget),
      })
      expect(comparison()).toBeUndefined()
      expect(decision.amounts.Bnow.amount).toBe(0)
      const withoutTierCorrection = decision.amounts.Hkv.amount! + decision.amounts.Bnow.amount!
      expect(withoutTierCorrection).toBeLessThan(0.9 * decision.amounts.Kcache.amount!)
      expect(withoutTierCorrection + expectedJ).toBeGreaterThan(
        0.9 * decision.amounts.Kcache.amount!,
      )
      expect(decision.tierTerms).toEqual([
        expect.objectContaining({
          tierOrdinal: 1,
          boundarySettlementActivityId: crossing.end!.activityId,
          previewMeasurementActivityId: null,
          priorEvidenceCalls: waitingCalls,
          inputTokens: crossing.local!.inputTokens,
          normalMissTokens: appended,
          outputMeasurementActivityId: crossing.local!.activityId,
          termStatus: 'known',
        }),
      ])
      expect(decision.authorizedBlockNumbers).toContain(block.blockNumber)
      expect(decision.receipts.map((receipt) => receipt.blockNumber)).toContain(block.blockNumber)
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      await f.dispose()
      reopened = await fixture({ root: f.root, resume: true, rolloverPrices })
      const cold = await reopened.ctx.shutter.readCallDetails(reopened.agent.id, {
        kind: 'decision-task',
        taskStartActivityId: task.startActivityId,
      })
      expect(cold.decision).toEqual(decision)
      expect(reopened.trace).toEqual([])
      await reopened.generate('Continue again after a cold reopen.')
      await reopened.settleForeground(reopened.agent)
      expect(reopened.trace).toEqual(['foreground'])
      const afterRestart = JSON.stringify(reopened.adapter.requests.at(-1)!.messages)
      expect(afterRestart).toContain(continuation)
      expect(afterRestart).toContain('Prepared public Runtime summary.')
      expect(afterRestart).not.toContain('UNIQUE RAW BLOCK 1')
    } finally {
      stop()
      try {
        await reopened?.dispose()
      } finally {
        await f.dispose()
      }
    }
  },
)

it.each([false, true])(
  'requires a provable first crossing even with a later known pair (unclassified=%s)',
  async (unknown) => {
    let f = await fixture({ rolloverPrices: prices })
    try {
      await f.generate('low tier baseline')
      if (unknown) {
        // A public middleware can answer before Shutter observes a call start.
        // Its usage is genuine, but there is no proof of the adopted price.
        const release = f.ctx.on(
          'llm/stream',
          () =>
            (async function* (): AsyncGenerator<StreamChunk> {
              yield { type: 'block-end', index: 0, block: { type: 'text', text: 'outer response' } }
              yield { type: 'usage', usage: { inputTokens: 23500, outputTokens: 3 } }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })(),
          { prepend: true },
        )
        try {
          await f.generate('intervening unclassified usage')
        } finally {
          release()
        }
      }
      await f.generate('another measured low-tier input')
      await f.generate('7 '.repeat(11000))
      await f.settleForeground(f.agent)
      const verify = async (continued = false) => {
        const db = await maintenanceReadDatabase(f)
        try {
          const rows = db
            .prepare(
              `SELECT eventActivityId,hasBillingEvidence,priceActivityId,tierOrdinal
          FROM foreground_settlements ORDER BY eventActivityId`,
            )
            .all()
          expect(rows.every((r) => r.hasBillingEvidence === 1n)).toBe(true)
          const expected = unknown ? [0n, null, 0n, 1n] : [0n, 0n, 1n]
          if (continued) expected.push(1n)
          expect(rows.map((r) => r.tierOrdinal)).toEqual(expected)
          if (unknown) expect(rows[1]!.priceActivityId).toBeNull()
          const crossings = db
            .prepare('SELECT crossingSettlementActivityId FROM foreground_tier_boundaries')
            .all()
          expect(crossings).toEqual(
            unknown ? [] : [{ crossingSettlementActivityId: rows[2]!.eventActivityId }],
          )
        } finally {
          db.close()
        }
      }
      await verify()
      await f.dispose()
      f = await fixture({ root: f.root, resume: true, rolloverPrices: prices })
      expect(f.trace).toEqual([])
      await verify()
      await f.generate('continue after reopening')
      await f.settleForeground(f.agent)
      expect(f.trace).toEqual(['foreground'])
      await verify(true)
    } finally {
      await f.dispose()
    }
  },
)
