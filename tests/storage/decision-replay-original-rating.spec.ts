import { describe, expect, it } from 'vitest'
import { completeDecision } from '../../src/storage/maintenance/decisions.js'
import { DomainCommandRejected } from '../../src/storage/core/sql-domain.js'
import type { CompleteDecision } from '../../src/storage/maintenance/maintenance-types.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

describe('completed decisions preserve their original historical rating provenance', () => {
  it('accepts later current ratings but rejects a missing original sample rating on replay', async () => {
    const f = await decisionEconomicFixture()
    try {
      const task = f.task(), input: CompleteDecision = { taskStartActivityId: task.started.taskStartActivityId,
        callEndActivityId: task.end.endActivityId, choices: task.choices.map(choice => ({ ...choice, targetRepresentation: 'raw', retentionLevel: 2 })),
        lowerTolerance: 0.1, plan: null, economics: null }
      const original = f.db.prepare(`SELECT sample.ratingActivityId FROM decision_task_targets AS target
        JOIN block_measurements AS sample ON sample.activityId=target.measurementActivityId
        WHERE target.taskStartActivityId=? AND target.blockNumber=1`).get(input.taskStartActivityId)!
      const accepted = completeDecision(f.db, input)
      expect(accepted.acceptance.authorizedBlockNumbers).toEqual([])
      expect(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=1').get()!.currentRatingActivityId)
        .toBe(BigInt(accepted.acceptance.decisionActivityId))
      expect(original.ratingActivityId).not.toBe(BigInt(accepted.acceptance.decisionActivityId))
      // This is legal history/current separation: the old sample must survive renewal.
      expect(completeDecision(f.db, input)).toEqual({ acceptance: accepted.acceptance, changed: false })
      // Deliberate addressed corruption, not a legal fork-discarded cache reference. The
      // retained target sample has an explicit (ratingActivityId,blockNumber) FK to this row.
      f.db.exec('PRAGMA foreign_keys=OFF')
      f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=1').run(original.ratingActivityId!)
      expect(f.db.prepare('SELECT 1 FROM block_ratings WHERE activityId=? AND blockNumber=1').get(original.ratingActivityId!)).toBeUndefined()
      let cause: unknown
      try { completeDecision(f.db, input) } catch (error) { cause = error }
      expect(cause).toBeInstanceOf(Error)
      expect(cause).not.toBeInstanceOf(DomainCommandRejected)
    } finally { await f.close() }
  })

  it('rejects a retained real J boundary whose promised settlement parent was deleted', async () => {
    const f = await decisionEconomicFixture()
    try {
      const price = { fixedCost: 7, tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
        { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 },
      ] }
      const low = f.foreground(price), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
      const high = f.foreground(price, 280, 'known'), highEnd = f.finish(high, 280); f.local(highEnd.endActivityId, 280, 8)
      const measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true), source = task.read()
      // Controlled Native comparison counterparts isolate the SQL replay contract. This
      // fixture does not claim actual Native geometry or a model/worker/receipt chain.
      const hash = Buffer.alloc(32, 1).toString('base64url')
      const input: CompleteDecision = { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId,
        choices: task.choices, lowerTolerance: 0.1,
        plan: { inputTokens: source.task.context.inputTokens, planTokens: 50, rewritePosition: 10, inputHash: hash, planHash: hash,
          coverage: task.choices.map((choice, index) => ({ id: String(choice.blockNumber), ranges: [{ start: 20 + index * 50, end: 40 + index * 50 }], start: 20 + index * 50, end: 40 + index * 50 })) },
        economics: { basisActivityId: source.basisActivityId, liveReferences: [], routes: source.cache.routes.map(route => ({ routeId: route.routeId,
          comparisons: route.alternatives.map(alternative => ({ source: alternative.source, referenceInputHash: alternative.source.kind === 'call' ? hash : null,
            sharedPrefixTokens: alternative.source.kind === 'unassociated' ? null : 0 })) })),
          preview: { status: 'known', referenceInputHash: hash, referenceInputTokens: 280, normalMissTokens: 20 } } }
      const accepted = completeDecision(f.db, input)
      expect(f.db.prepare('SELECT boundarySettlementActivityId,termStatus FROM decision_tier_terms').get())
        .toEqual({ boundarySettlementActivityId: BigInt(highEnd.endActivityId), termStatus: 'known' })
      expect(completeDecision(f.db, input)).toEqual({ acceptance: accepted.acceptance, changed: false })
      f.db.exec('PRAGMA foreign_keys=OFF')
      f.db.prepare('DELETE FROM foreground_settlements WHERE eventActivityId=?').run(highEnd.endActivityId)
      let cause: unknown
      try { completeDecision(f.db, input) } catch (error) { cause = error }
      expect(cause).toBeInstanceOf(Error)
      expect(cause).not.toBeInstanceOf(DomainCommandRejected)
    } finally { await f.close() }
  })
})
