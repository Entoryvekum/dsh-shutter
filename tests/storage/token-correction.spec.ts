import { describe, expect, it } from 'vitest'
import {
  acceptLocalCallEntry,
  acceptProviderCallEntry,
} from '../../src/storage/accounting/call-entries.js'
import { beginForegroundCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall } from '../../src/storage/accounting/call-ends.js'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { adoptRoutePrice, originalCallPrice } from '../../src/storage/accounting/prices.js'
import { captureCallReferences } from '../../src/storage/accounting/call-references.js'
import { readOverview } from '../../src/storage/reads/overview.js'
import { readCallDetails } from '../../src/storage/reads/call-detail-reads.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { accountingFixture } from './accounting-fixture.js'
import { CallDetailsSchema, OverviewSchema } from '../../src/ui/read-codecs.js'

describe('original model token correction', () => {
  it('classifies the rounded threshold and keeps boundary and hot evidence in raw coordinates', () => {
    const f = accountingFixture(),
      price = {
        ...f.rule(),
        tokenCorrection: 0.5,
        tiers: [f.rule().tiers[0]!, { ...f.rule().tiers[0]!, tierOrdinal: 1, lowerBoundTokens: 2 }],
      }
    try {
      function run(tokens: number, prior: number | null) {
        const call = beginForegroundCall(f.db, {
          route: { provider: 'p', model: 'm' },
          price,
          inputBasisActivityId: f.input().context.basisActivityId,
          generationOptions: {},
          inputOverride: null,
          actualInputTokens: tokens,
          cacheInput: {
            referenceStatus: 'none',
            referenceInputHash: null,
            sharedPrefixTokens: 0,
            estimationRule: 'ideal-prefix-v1',
          },
          normalHot:
            prior === null
              ? {
                  status: 'no-prior',
                  referenceInputHash: null,
                  referenceInputTokens: null,
                  normalMissTokens: null,
                }
              : {
                  status: 'known',
                  referenceInputHash: 'A'.repeat(43),
                  referenceInputTokens: prior,
                  normalMissTokens: tokens - prior,
                },
        })
        const stream = new AssistantStreamAccumulator()
        stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
        const event = f.session.append('assistant/attempt', {
          turn: 1,
          step: 1,
          stream: [...stream.snapshot()],
        })
        const input = {
          startActivityId: call.startActivityId,
          source: 'live' as const,
          inputTokens: tokens,
          pullObserved: true,
          end: { kind: 'committed' as const, event, endPayload: null },
        }
        const result = finishForegroundCall(f.db, input)
        expect(finishForegroundCall(f.db, input)).toEqual({ ...result, changed: false })
        return result.acceptance.endActivityId
      }
      run(1, null)
      const crossing = run(3, 1)
      expect(
        f.db
          .prepare('SELECT tierOrdinal FROM foreground_settlements ORDER BY eventActivityId')
          .all(),
      ).toEqual([{ tierOrdinal: 0n }, { tierOrdinal: 1n }])
      expect(
        f.db
          .prepare(
            'SELECT crossingSettlementActivityId,inputTokens,normalMissTokens FROM foreground_tier_boundaries',
          )
          .get(),
      ).toEqual({
        crossingSettlementActivityId: BigInt(crossing),
        inputTokens: 3n,
        normalMissTokens: 2n,
      })
      acceptLocalCallEntry(f.db, {
        dependsOnActivityId: crossing,
        inputTokens: 3,
        cacheRead: 0,
        cacheWrite: 3,
        reasoningTokens: 0,
        visibleOutputTokens: 0,
      })
      expect(
        f.db
          .prepare("SELECT inputTokens,tierOrdinal FROM local_measurements WHERE kind='call'")
          .get(),
      ).toEqual({ inputTokens: 3n, tierOrdinal: 1n })
    } finally {
      f.db.close()
    }
  })

  it('reuses omitted/explicit one, appends coefficient changes and cannot borrow hot evidence across them', () => {
    const f = accountingFixture(),
      route = { provider: 'p', model: 'm' }
    try {
      const adopt = (tokenCorrection?: number) =>
        transaction(f.db, true, () =>
          adoptRoutePrice(f.db, route, {
            ...f.rule(),
            ...(tokenCorrection === undefined ? {} : { tokenCorrection }),
          }),
        )
      const original = adopt()
      expect(adopt(1)).toEqual(original)
      const call = f.fore()
      f.finish(call)
      expect(
        captureCallReferences(f.db, {
          route,
          price: { ...f.rule(), tokenCorrection: 2 },
          excludedUnpulledStartActivityIds: [],
        }).hot.kind,
      ).toBe('no-prior')
      const changed = adopt(2)
      expect(changed.priceActivityId).toBeGreaterThan(original.priceActivityId)
      expect(adopt(2)).toEqual(changed)
      expect(adopt().priceActivityId).toBeGreaterThan(changed.priceActivityId)
      expect(originalCallPrice(f.db, call.startActivityId)).not.toHaveProperty('tokenCorrection')
    } finally {
      f.db.close()
    }
  })

  it('rounds whole coordinates once, preserves raw measurements, and replays late bills with the start coefficient', () => {
    const f = accountingFixture(),
      route = { provider: 'p', model: 'm' }
    try {
      const price = {
        ...f.rule(),
        tokenCorrection: 0.5,
        tiers: [
          f.rule().tiers[0]!,
          { tierOrdinal: 1, lowerBoundTokens: 4, hitPrice: 1, missPrice: 2, outputPrice: 3 },
        ],
      }
      const call = beginForegroundCall(f.db, {
        route,
        price,
        inputBasisActivityId: f.input().context.basisActivityId,
        generationOptions: {},
        inputOverride: null,
        actualInputTokens: 3,
        cacheInput: {
          referenceStatus: 'observed',
          referenceInputHash: 'A'.repeat(43),
          sharedPrefixTokens: 1,
          estimationRule: 'ideal-prefix-v1',
        },
        normalHot: {
          status: 'no-prior',
          referenceInputHash: null,
          referenceInputTokens: null,
          normalMissTokens: null,
        },
      })
      const end = f.finish(call, 'abandoned').endActivityId
      transaction(f.db, true, () => adoptRoutePrice(f.db, route, { ...price, tokenCorrection: 3 }))
      const input = {
        dependsOnActivityId: end,
        inputTokens: 3,
        cacheRead: 1,
        cacheWrite: 2,
        reasoningTokens: 1,
        visibleOutputTokens: 2,
      }
      const accepted = acceptLocalCallEntry(f.db, input)
      acceptProviderCallEntry(f.db, {
        dependsOnActivityId: end,
        quantities: { uncachedInput: 3, cacheRead: 1, cacheWrite: 2, output: 3 },
      })
      const overview = readOverview(f.db)
      expect(
        overview.local.groups.find(
          (group) => group.entryActivityId === accepted.acceptance.measurementActivityId,
        )?.quantities.foreground,
      ).toEqual({ uncachedInput: 0, cacheRead: 1, cacheWrite: 1, output: 2 })
      expect(overview.local.total.amount).toBeCloseTo(0.1 + 0.2 + 0.6)
      expect(overview.provider.total.amount).toBe(3 * 2 + 1 + 2 * 2 + 3 * 3)
      const details = readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId })
      expect(details.calls[0]?.local).toMatchObject({
        inputTokens: 3,
        cacheRead: 1,
        cacheWrite: 2,
        reasoningTokens: 1,
        visibleOutputTokens: 2,
      })
      expect(details.calls[0]?.localBill).toEqual(overview.local.total)
      expect(CallDetailsSchema.parse(details)).toEqual(details)
      expect(OverviewSchema.parse(overview)).toEqual(overview)
      expect(acceptLocalCallEntry(f.db, input)).toEqual({ ...accepted, changed: false })
      expect(readOverview(f.db)).toEqual(overview)
      expect(f.db.prepare('SELECT calls FROM call_accounting_counts').all()).toEqual([
        { calls: 1n },
      ])
      expect(
        f.db
          .prepare(
            'SELECT cacheRead,cacheWrite,output FROM quality_usage_totals WHERE tierOrdinal=0',
          )
          .get(),
      ).toEqual({ cacheRead: 1n, cacheWrite: 1n, output: 2n })
    } finally {
      f.db.close()
    }
  })
})
