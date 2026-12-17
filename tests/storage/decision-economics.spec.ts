import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readSelectedWaitingAmounts } from '../../src/economics/history.js'
import { knownAmount } from '../../src/economics/amount.js'
import { readQualityContribution } from '../../src/economics/quality.js'
import { evaluateTierCorrection } from '../../src/economics/tier-correction.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readDecisionTaskSource } from '../../src/storage/maintenance/decision-sources.js'
import { readDecisionEconomicSources } from '../../src/storage/maintenance/decision-economics.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { prepareMaintenanceResponse } from '../../src/maintenance/maintenance-response.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityBasis } from '../../src/storage/primitives.js'
import type { DecisionChoice } from '../../src/storage/maintenance/maintenance-types.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

const fixtures: Awaited<ReturnType<typeof decisionEconomicFixture>>[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
async function fixture(options: Parameters<typeof decisionEconomicFixture>[0] = {}) { const f = await decisionEconomicFixture(options); fixtures.push(f); return f }
const tiered: PriceRuleInput = { fixedCost: 7, tiers: [
  { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
  { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 },
] }
const renewSecond = (choices: readonly DecisionChoice[]): DecisionChoice[] => choices.map(choice => choice.blockNumber === 2 ? { ...choice, targetRepresentation: 'raw', retentionLevel: 2 } : choice)

describe('same-view decision economic source reads', () => {
  it('retains original I, actual late samples and only the selected D, with known-zero H distinct from an unknown cost', async () => {
    const f = await fixture(), task = f.task(), before = f.db.prepare('SELECT COUNT(*) n FROM activities').get(), sources = task.read(renewSecond(task.choices))
    expect(sources.task.context.activityId).toBe(f.accepted.contextMeasurementActivityId)
    expect(sources.basisActivityId).toBeGreaterThan(sources.task.context.basisActivityId)
    expect(sources.waiting.intervals.map(interval => interval.sample.activityId)).toEqual([f.input.targets[0]!.measurementActivityId])
    expect(sources.waiting.intervals[0]!.sample.activityId).toBeGreaterThan(sources.task.context.basisActivityId)
    expect(readSelectedWaitingAmounts(sources.waiting).Hkv).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    expect(sources.cache.routes.map(route => route.route)).toEqual([{ provider: 'p', model: 'm' }])
    expect(sources.cache.routes.every(route => route.referenceStatus === 'observed')).toBe(true)
    expect(sources.inputs.map(input => input.startActivityId)).toEqual([f.call.startActivityId])
    expect(sources.quality.current!.activityId).toBe(f.accepted.contextMeasurementActivityId)
    expect(readQualityContribution(sources.quality, knownAmount(5)).contribution.amount).toBe(0)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('recomputes missing-original-price contributions for signed final subsets rather than inheriting whole-set cancellation', async () => {
    const f = await fixture({ openTool: true }); f.closeTool(null)
    const installed = f.measure(1000, 'signed', undefined, 500), unknown = f.unassociated(), task = f.task(installed.contextMeasurementActivityId, installed.samples.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })))
    const all = task.read(), selected = task.read(renewSecond(task.choices))
    expect(all.waiting.exceptions.map(row => row.eventActivityId)).toEqual([unknown.activityId])
    expect(all.waiting.intervals.map(interval => interval.sample.rawContextTokens - interval.sample.reducedContextTokens!)).toEqual([500, -500])
    expect(readSelectedWaitingAmounts(all.waiting).Hkv).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    expect(readSelectedWaitingAmounts(selected.waiting).Hkv).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(all.waiting.intervals).toHaveLength(2); expect(selected.waiting.intervals).toHaveLength(1)
  })

  it('can prove a zero-contribution selected subset even when the complete candidate set is unknown', async () => {
    const f = await fixture({ openTool: true }); f.closeTool(null)
    const positive = f.measure(1000, 'positive', [1], 500); f.user('same open block; distinct fixed sample basis')
    const zero = f.measure(1000, 'positive', [2], 0), unknown = f.unassociated()
    const task = f.task(zero.contextMeasurementActivityId, [positive.samples[0]!, zero.samples[0]!].map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })))
    expect(readSelectedWaitingAmounts(task.read().waiting).Hkv.status).toBe('unknown')
    const choices = task.choices.map(choice => choice.blockNumber === 1 ? { ...choice, targetRepresentation: 'raw' as const, retentionLevel: 2 as const } : choice)
    const selected = task.read(choices)
    expect(selected.waiting.exceptions[0]!.eventActivityId).toBe(unknown.activityId)
    expect(readSelectedWaitingAmounts(selected.waiting).Hkv).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
  })

  it('keeps original A→B→A groups and inclusive H endpoints, independent of late provider acceptance', async () => {
    const f = await fixture(), first = f.foreground(), end = f.finish(first), changed = f.foreground(tiered), changedEnd = f.finish(changed)
    const restored = f.foreground(f.price), restoredEnd = f.finish(restored)
    const measured = f.measure(), task = f.task(measured.contextMeasurementActivityId), before = task.read()
    const expected = [first, changed, restored].reduce((amount, start) => amount + 120 * before.waiting.prices.find(price => price.activityId === start.originalPriceActivityId)!.tiers[0]!.hitPrice, 0)
    expect(readSelectedWaitingAmounts(before.waiting).Hkv.amount).toBeCloseTo(expected)
    const active = before.waiting.groups.filter(group => group.upper.settlement !== null)
    expect(active.map(group => group.upper.settlement!.eventActivityId)).toEqual([end.endActivityId, changedEnd.endActivityId, restoredEnd.endActivityId])
    expect(active.every(group => group.entries.every(entry => entry.lower.bound.comparison === '<=') && group.upper.bound.position === before.basisActivityId)).toBe(true)
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 50, cacheRead: 50, cacheWrite: 0, output: 9 } })
    const after = task.read()
    expect(after.basisActivityId).toBeGreaterThan(before.basisActivityId)
    expect(readSelectedWaitingAmounts(after.waiting).Hkv).toEqual(readSelectedWaitingAmounts(before.waiting).Hkv)
    expect(before.quality.groups!.some(group => group.unresolvedCalls > 0)).toBe(true)
    expect(after.quality.groups).toEqual(before.quality.groups)
    f.local(end.endActivityId)
    expect(task.read().quality.groups!.some(group => group.priceActivityId === first.originalPriceActivityId && group.output === 5)).toBe(true)
  })

  it.each(['known', 'unknown'] as const)('retains a real first boundary with %s hot support and actual local output, never provider output', async hot => {
    const f = await fixture(), low = f.foreground(tiered), lowEnd = f.finish(low)
    f.local(lowEnd.endActivityId)
    const high = f.foreground(tiered, 280, hot), highEnd = f.finish(high, 280)
    acceptProviderCallEntry(f.db, { dependsOnActivityId: highEnd.endActivityId, quantities: { uncachedInput: 280, cacheRead: 0, cacheWrite: 0, output: 999 } })
    const fixed = f.measure(), task = f.task(fixed.contextMeasurementActivityId), first = task.read()
    expect(first.tier.evidence.boundaries).toHaveLength(1)
    expect(first.tier.evidence.boundaries[0]).toMatchObject({ crossingSettlementActivityId: highEnd.endActivityId, supportStatus: hot === 'known' ? 'hot-append' : 'unknown', output: null })
    const initially = evaluateTierCorrection(first.tier.input, { ...first.tier.evidence, preview: null })
    expect(initially.status).toBe('unknown'); expect(initially.terms[0]!.amount).toBeNull()
    f.local(highEnd.endActivityId, 280, 8)
    const after = task.read(), boundary = after.tier.evidence.boundaries[0]!
    expect(boundary.output).toMatchObject({ dependsOnActivityId: highEnd.endActivityId, reasoningTokens: 2, visibleOutputTokens: 6 })
    expect(boundary.priorOrdinal.inclusive).toBe(false)
    const result = evaluateTierCorrection(after.tier.input, { ...after.tier.evidence, preview: null })
    expect(result.status).toBe(hot === 'known' ? 'approximate' : 'unknown')
    if (hot === 'known') expect(result.amount).toBeCloseTo((-0.05 * 280) + (-0.05 * 180) + (-0.1 * 8))
    else { expect(boundary.normalMissTokens).toBeNull(); expect(result.terms[0]!.termStatus).toBe('unknown') }
    expect(first.tier.evidence.boundaries[0]!.output).toBeNull()
  })

  it('does not request future/provider output when the real boundary has zero output-price difference', async () => {
    const f = await fixture(), rule = { ...tiered, tiers: tiered.tiers.map(tier => ({ ...tier, outputPrice: 0.3 })) }
    const low = f.foreground(rule), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(rule, 280, 'known'); f.finish(high, 280)
    const fixed = f.measure(), source = f.task(fixed.contextMeasurementActivityId).read()
    expect(source.tier.evidence.boundaries[0]!.output).toBeNull()
    const result = evaluateTierCorrection(source.tier.input, { ...source.tier.evidence, preview: null })
    expect(result.status).toBe('approximate'); expect(result.amount).toBeCloseTo(-23)
  })

  it('retains a proven unsupported-prefix first key without reclassifying it as unknown or a preview', async () => {
    const f = await fixture(), low = f.foreground(tiered), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(tiered, 280, 'unsupported-prefix'); f.finish(high, 280)
    const fixed = f.measure(), source = f.task(fixed.contextMeasurementActivityId).read()
    expect(source.tier.evidence.boundaries[0]!.supportStatus).toBe('unsupported-prefix')
    expect(source.tier.evidence.boundaries[0]!.normalMissTokens).toBeNull()
    const result = evaluateTierCorrection(source.tier.input, { ...source.tier.evidence, preview: null })
    expect(result.status).toBe('not-applicable'); expect(result.terms[0]!.termStatus).toBe('not-applicable')
  })

  it('preserves preview mI/bI while later maintenance changes bE on a separate route, without fabricating a boundary', async () => {
    const f = await fixture(), low = f.foreground(tiered), end = f.finish(low); f.local(end.endActivityId)
    const fixed = f.measure(), task = f.task(fixed.contextMeasurementActivityId), source = task.read()
    expect(source.tier.evidence.boundaries).toEqual([])
    expect(source.tier.previewSource).toMatchObject({ contextMeasurementActivityId: fixed.contextMeasurementActivityId, contextBasisActivityId: source.task.context.basisActivityId,
      inputTokens: 300, priorOrdinal: { boundActivityId: source.basisActivityId, inclusive: true }, reference: { kind: 'call', callStartActivityId: low.startActivityId, inputTokens: 100 } })
    expect(source.tier.previewSource!.contextBasisActivityId).toBeLessThan(source.basisActivityId)
    expect(source.cache.routes.map(route => route.routeId)).toEqual([low.routeId])
    const { reference, ...preview } = source.tier.previewSource!
    expect(reference.kind).toBe('call')
    const calculated = evaluateTierCorrection(source.tier.input, { ...source.tier.evidence, preview: { ...preview, hotStatus: 'known', normalMissTokens: 200,
      hotReferenceInputHash: Buffer.alloc(32, 1).toString('base64url'), previousInputTokens: 100, previousForegroundActivityId: end.endActivityId } })
    expect(calculated.status).toBe('unknown') // Nonzero output-price jump has no future O.
    expect(calculated.terms[0]!.previewMeasurementActivityId).toBe(fixed.contextMeasurementActivityId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
  })

  it('keeps a real first boundary occupied after new members move common support beyond it and the input falls low again', async () => {
    const f = await fixture({ openTool: true }), low = f.foreground(tiered), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(tiered, 280, 'unknown'), highEnd = f.finish(high, 280)
    const fallen = f.foreground(tiered, 100, 'unknown', 280), fallenEnd = f.finish(fallen); f.local(fallenEnd.endActivityId)
    const installed = f.closeTool('positive'), task = f.task(installed.contextMeasurementActivityId, installed.samples.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })))
    const source = task.read(), original = source.tier.evidence.boundaries[0]!
    expect(original.crossingSettlementActivityId).toBe(highEnd.endActivityId)
    expect(original.supportStatus).toBe('unknown')
    expect(source.tier.evidence.supportOrdinal!.boundActivityId).toBeGreaterThan(highEnd.endActivityId)
    expect(source.tier.previewSource!.reference).toMatchObject({ kind: 'call', settlement: { activityId: fallenEnd.endActivityId }, inputTokens: 100 })
    const { reference: _, ...preview } = source.tier.previewSource!
    const result = evaluateTierCorrection(source.tier.input, { ...source.tier.evidence, preview: { ...preview, hotStatus: 'known', previousForegroundActivityId: fallenEnd.endActivityId,
      previousInputTokens: 100, normalMissTokens: 200, hotReferenceInputHash: Buffer.alloc(32, 1).toString('base64url') } })
    expect(result.status).toBe('not-applicable'); expect(result.terms).toEqual([])
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(1n)
  })

  it('uses only an actual receipt as J reset and leaves another candidate original H unchanged (typed E-source counterpart)', async () => {
    const f = await fixture({ count: 3 }), low = f.foreground(tiered), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(tiered, 280, 'unknown'); f.finish(high, 280)
    const fixed = f.measure(), authorization = f.authorize(fixed.contextMeasurementActivityId)
    const originalTask = f.db.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(authorization.decision)!.resultOfActivityId
    expect(f.db.prepare(`SELECT decision.decisionKey,decision.modelRule,task.force,task.startActivityId FROM decisions AS decision
      JOIN activities AS actual ON actual.activityId=decision.activityId JOIN decision_tasks AS task ON task.startActivityId=actual.resultOfActivityId WHERE decision.activityId=?`).get(authorization.decision))
      .toEqual({ decisionKey: JSON.stringify(['decision-source', Number(originalTask)]),
        modelRule: JSON.stringify(['fixed-source-cache-v1', 'common-support-v1', 'token-quality-v1']), force: 1n,
        startActivityId: originalTask })
    const task = f.task(authorization.before, f.input.targets.slice(0, 1)), before = task.read()
    expect(before.tier.input.receiptActivityId).toBeNull()
    expect(before.tier.evidence.boundaries).toHaveLength(1)
    const H = readSelectedWaitingAmounts(before.waiting).Hkv
    expect(H.amount).toBeCloseTo(9)
    const receipt = authorization.partialReceipt(), after = task.read()
    expect(after.tier.input.receiptActivityId).toBe(receipt)
    expect(after.tier.evidence.boundaries).toEqual([])
    expect(after.tier.previewSource!.reference.kind).toBe('no-prior')
    expect(readSelectedWaitingAmounts(after.waiting).Hkv).toEqual(H)
    expect(after.waiting.intervals[0]!.sample.activityId).toBe(before.waiting.intervals[0]!.sample.activityId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_applications WHERE decisionActivityId=?').get(authorization.decision)!.n).toBe(1n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('returns the last observed reference and every later uncertain call/unassociated source including no-billing R02, but excludes proven no-pull', async () => {
    const f = await fixture(), oldUnknown = f.foreground(), observed = f.foreground(), observedEnd = f.finish(observed)
    const unknown = f.foreground(), unassociated = f.unassociated(false), newer = f.foreground(), unpulled = f.foreground(); f.finish(unpulled, 100, false)
    const task = f.task(), sources = task.read(), route = sources.cache.routes.find(value => value.routeId === observed.routeId)!
    expect(route.referenceStatus).toBe('uncertain')
    expect(route.alternatives).toEqual([{ qualification: 'observed', source: { kind: 'call', callStartActivityId: observed.startActivityId } },
      { qualification: 'uncertain', source: { kind: 'call', callStartActivityId: unknown.startActivityId } },
      { qualification: 'uncertain', source: { kind: 'unassociated', raw: unassociated } },
      { qualification: 'uncertain', source: { kind: 'call', callStartActivityId: newer.startActivityId } }])
    expect(sources.inputs.some(input => input.startActivityId === oldUnknown.startActivityId || input.startActivityId === unpulled.startActivityId)).toBe(false)
    expect(sources.waiting.exceptions).toEqual([])
    expect(f.db.prepare('SELECT hasBillingEvidence FROM foreground_settlements WHERE eventActivityId=?').get(unassociated.activityId)!.hasBillingEvidence).toBe(0n)
    const live = task.read(undefined, [{ startActivityId: newer.startActivityId, participation: 'pulled' }, { startActivityId: unknown.startActivityId, participation: 'unpulled' }])
    expect(live.cache.routes.find(value => value.routeId === observed.routeId)!.alternatives).toEqual([{ qualification: 'observed', source: { kind: 'call', callStartActivityId: newer.startActivityId } }])
    expect(() => task.read(undefined, [{ startActivityId: observed.startActivityId, participation: 'unpulled' }])).toThrow('override an accepted end')
    expect(observedEnd.endActivityId).toBeLessThan(unassociated.activityId)
  })

  it('keeps a genuinely new scheduling route without price and a proved none branch, rather than borrowing maintenance price', async () => {
    const f = await fixture(), task = f.task(undefined, undefined, { provider: 'new-route', model: 'never-sent' }), source = task.read()
    const route = source.cache.routes.find(value => value.routeId === source.task.schedulingRouteId)!
    expect(route).toMatchObject({ price: null, referenceStatus: 'none', alternatives: [{ qualification: 'none', source: { kind: 'none' } }] })
    expect(source.tier.input.price).toBeNull(); expect(evaluateTierCorrection(source.tier.input, { ...source.tier.evidence, preview: null }).status).toBe('unknown')
  })

  it('keeps original mI for quality and independently reads permanent first exhaustion plus current-period local usage', async () => {
    const f = await fixture(), start = f.foreground(), end = f.finish(start), measured = f.measure(), task = f.task(measured.contextMeasurementActivityId)
    const first = task.read(); f.measure(896000); f.measure(400)
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 10, cacheRead: 20, cacheWrite: 0, output: 12 } })
    f.local(end.endActivityId, 100, 7)
    const source = task.read()
    expect(source.quality.current).toEqual(first.quality.current)
    expect(source.quality.current!.inputTokens).toBe(300)
    expect(source.quality.firstExhaustion!.inputTokens).toBe(896000)
    expect(source.quality.groups!.some(group => group.output === 7)).toBe(true)
    expect(readQualityContribution(source.quality, knownAmount(5)).exhausted).toBe(true)
    expect(first.quality.firstExhaustion).toBeNull()
  })

  it('preserves a genuinely unresolved quality amount until independent original-tier local evidence becomes available', async () => {
    const f = await fixture(), call = f.foreground(), end = f.finish(call), fixed = f.measure(500000), task = f.task(fixed.contextMeasurementActivityId)
    const first = task.read(), unavailable = readQualityContribution(first.quality, knownAmount(5))
    expect(unavailable.contribution.amount).toBeNull(); expect(unavailable.reason).toBe('usage')
    expect(unavailable.foregroundCost).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 10, cacheRead: 20, cacheWrite: 0, output: 12 } })
    expect(readQualityContribution(task.read().quality, knownAmount(5))).toEqual(unavailable)
    f.local(end.endActivityId, 100, 7)
    const after = task.read(), contribution = readQualityContribution(after.quality, knownAmount(5))
    expect(after.quality.current).toEqual(first.quality.current)
    expect(contribution.contribution.status).toBe('approximate')
    expect(contribution.foregroundCost!.amount).toBeCloseTo(100 * 0.2 + 7 * 0.3)
    expect(unavailable.contribution.amount).toBeNull()
  })

  it('requires an outer current view, refuses all-renewal economics and never absorbs a new tail into a supplied old bound', async () => {
    const f = await fixture(), task = f.task(), source = task.read()
    const input = { basisActivityId: source.basisActivityId, task: source.task, planInputTokens: 50, liveReferences: [] }
    expect(() => readDecisionEconomicSources(f.db, input)).toThrow('outer consistent transaction')
    f.measure()
    expect(() => transaction(f.db, false, () => readDecisionEconomicSources(f.db, input))).toThrow('actual fixed tail')
    expect(() => task.read(task.choices.map(choice => ({ ...choice, targetRepresentation: 'raw', retentionLevel: 2 })))).toThrow('all-renewal')
  })

  it('uses q distinct inclusive cuts per original group, actual partial indexes and no cold bodies/history aggregation', async () => {
    const f = await fixture(), task = f.task(), queries: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const source = task.read(), G = source.waiting.groups.length
    const predecessor = queries.filter(sql => sql.includes('settled.tierOrdinal=?') && sql.includes('ORDER BY settled.eventActivityId DESC LIMIT 1'))
    expect(predecessor).toHaveLength(2 * G) // Two distinct sample identities have the same s.
    expect(source.waiting.groups.every(group => group.entries.length === 2 && group.entries[0]!.lower === group.entries[1]!.lower)).toBe(true)
    const plan = (sql: string, ...parameters: number[]) => prepare('EXPLAIN QUERY PLAN ' + sql).all(...parameters).map(row => String(row.detail)).join('\n')
    expect(plan(predecessor[0]!, 2, 0, source.basisActivityId)).toContain('foreground_settlements_group')
    const unassociated = queries.find(sql => sql.includes('settled.routeId=? AND settled.priceActivityId IS NULL'))!
    expect(plan(unassociated, 1, 0, source.basisActivityId)).toContain('foreground_settlements_unassociated_route')
    const observed = queries.find(sql => sql.startsWith('SELECT startActivityId FROM foreground_requests WHERE routeId=? AND endPullObserved=1'))!
    expect(plan(observed, 1, source.basisActivityId)).toContain('foreground_requests_observed_route')
    const suffix = queries.find(sql => sql.startsWith('SELECT startActivityId,endPullObserved FROM foreground_requests'))!
    const suffixPlan = plan(suffix, 1, 0, source.basisActivityId)
    expect(suffixPlan).toContain('foreground_requests_route'); expect(suffixPlan).not.toContain('TEMP B-TREE')
    const fullRuleReads = queries.filter(sql => sql.startsWith('SELECT tierOrdinal,lowerBoundTokens,hitPrice'))
    expect(fullRuleReads.length).toBeLessThanOrEqual(2 * source.waiting.prices.length)
    expect(queries.some(sql => sql.includes('payloadJson') || sql.includes('assembledResponseJson') || /\bCOUNT\(|\bSUM\(/i.test(sql))).toBe(false)
    const reader = new DatabaseSync(f.paths.databasePath, { readOnly: true, readBigInts: true })
    try {
      expect(transaction(reader, false, () => {
        const fixed = readDecisionTaskSource(reader, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices })
        return readDecisionEconomicSources(reader, { basisActivityId: activityBasis(source.basisActivityId), task: fixed, planInputTokens: 50, liveReferences: [] })
      })).toEqual(source)
    } finally { reader.close() }
  })

  it('accounts separately for D identities, different s cuts and G original tiers in actual query growth', async () => {
    const f = await fixture({ openTool: true }); f.closeTool(null)
    const first = f.measure(300, 'signed', [1]); f.user('later raw in the current open block')
    const second = f.measure(300, 'signed', [2])
    const change = f.foreground(tiered); f.finish(change)
    const members = [first.samples[0]!, second.samples[0]!]
    const task = f.task(second.contextMeasurementActivityId, members.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })))
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const source = task.read(), G = source.waiting.groups.length
    expect(new Set(source.waiting.intervals.map(interval => interval.sample.basisActivityId)).size).toBe(2)
    expect(G).toBe(4)
    expect(queries.filter(sql => sql.includes('settled.tierOrdinal=?') && sql.includes('ORDER BY settled.eventActivityId DESC LIMIT 1'))).toHaveLength(3 * G)
    expect(source.waiting.groups.every(group => group.entries[0]!.lower !== group.entries[1]!.lower)).toBe(true)
    expect(readSelectedWaitingAmounts(source.waiting).Hkv.amount).toBe(0) // +100/-100 see the same later original-price settlement.
  })

  it.each(['foreground_requests', 'maintenance_calls'])('seeks observed and unknown %s on the scheduled route amid no-pull interference', async table => {
    const f = await fixture(), foreground = table === 'foreground_requests'
    const task = f.task(undefined, undefined, foreground ? f.input.schedulingRoute : { provider: 'maintenance', model: 'engine' })
    const maintenance = () => beginMaintenanceCall(f.db, { taskStartActivityId: task.started.taskStartActivityId, route: { provider: 'maintenance', model: 'engine' }, price: f.price, generationOptions: {}, baseCallStartActivityId: null,
      parts: [], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    // These are real SQL starts/ends with controlled no-pull observations, not simulated IO.
    for (let i = 0; i < 100; i++) {
      const fore = f.foreground(); f.finish(fore, 100, false)
      const call = maintenance()
      finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'cancelled', pullObserved: false,
        response: prepareMaintenanceResponse({ streamOutcome: { error: { code: 'CANCELLED', message: 'before first next' } }, assembledResponse: null, replayMessage: null, retainedToolCalls: null }) })
    }
    const empty = task.read()
    expect(empty.cache.routes.map(route => route.alternatives)).toEqual([
      [{ qualification: 'observed', source: { kind: 'call', callStartActivityId: foreground ? f.call.startActivityId : task.call.startActivityId } }],
    ])
    const unknownFore = f.foreground(), unknownMaintenance = maintenance(), prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const selected = task.read()
    expect(selected.cache.routes.map(route => route.alternatives.at(-1)!.source)).toEqual([
      { kind: 'call', callStartActivityId: foreground ? unknownFore.startActivityId : unknownMaintenance.startActivityId },
    ])
    {
      const observed = queries.find(sql => sql.startsWith(`SELECT startActivityId FROM ${table} WHERE routeId=? AND endPullObserved=1`))!
      const suffix = queries.find(sql => sql.startsWith(`SELECT startActivityId,endPullObserved FROM ${table}`))!
      const route = selected.cache.routes.find(value => (table === 'foreground_requests' ? value.route.provider === 'p' : value.route.provider === 'maintenance'))!
      const base = route.alternatives[0]!.source
      if (base.kind !== 'call') throw new Error('Fixture lost the actual observed input')
      const statements = [
        { sql: observed, args: [route.routeId, selected.basisActivityId] },
        { sql: suffix, args: [route.routeId, base.callStartActivityId, selected.basisActivityId] },
      ]
      for (const query of statements) {
        const plan = prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.args).map(row => String(row.detail)).join('\n')
        expect(plan).toContain('SEARCH ' + table); expect(plan).not.toContain('TEMP B-TREE')
        expect(plan).toContain(query.sql === observed ? table + '_observed_route' : table + '_route')
      }
      expect(prepare(suffix).all(route.routeId, base.callStartActivityId, selected.basisActivityId)).toHaveLength(1)
    }
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('bounds persisted observed seeks even when a later other-table or live observed source masks old NULL intents', async () => {
    const f = await fixture(), originalFore = f.foreground(); f.finish(originalFore)
    const task = f.task(), oldObserved = originalFore.startActivityId, oldUnknown = []
    for (let i = 0; i < 64; i++) oldUnknown.push(f.foreground().startActivityId)
    const maintenance = () => beginMaintenanceCall(f.db, { taskStartActivityId: task.started.taskStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price, generationOptions: {}, baseCallStartActivityId: null,
      parts: [], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const newerObserved = maintenance()
    finishMaintenanceCall(f.db, { startActivityId: newerObserved.startActivityId, endKind: 'complete', pullObserved: true,
      response: prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [], replayMessage: null, retainedToolCalls: null }) })
    const hidden = task.read(), main = hidden.cache.routes.find(route => route.route.provider === 'p')!
    expect(main.alternatives).toEqual([{ qualification: 'observed', source: { kind: 'call', callStartActivityId: newerObserved.startActivityId } }])
    expect(oldUnknown.every(id => id > oldObserved && id < newerObserved.startActivityId)).toBe(true)
    const laterFore = f.foreground(), laterMaintenance = maintenance(), pending = task.read()
    expect(pending.cache.routes.find(route => route.routeId === main.routeId)!.alternatives.map(value => value.source)).toEqual([
      { kind: 'call', callStartActivityId: newerObserved.startActivityId }, { kind: 'call', callStartActivityId: laterFore.startActivityId }, { kind: 'call', callStartActivityId: laterMaintenance.startActivityId },
    ])
    const live = f.foreground(), cutoff = task.read(undefined, [{ startActivityId: live.startActivityId, participation: 'pulled' }])
    expect(cutoff.cache.routes.find(route => route.routeId === main.routeId)!.alternatives).toEqual([{ qualification: 'observed', source: { kind: 'call', callStartActivityId: live.startActivityId } }])
    const prepare = f.db.prepare.bind(f.db), statements: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { statements.push(sql); return prepare(sql) })
    task.read(undefined, [{ startActivityId: live.startActivityId, participation: 'pulled' }])
    for (const table of ['foreground_requests', 'maintenance_calls']) {
      const sql = statements.find(statement => statement.startsWith(`SELECT startActivityId FROM ${table} WHERE routeId=? AND endPullObserved=1`))!
      const parameters = [main.routeId, cutoff.basisActivityId], plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...parameters).map(row => String(row.detail)).join('\n')
      expect(plan).toContain('USING COVERING INDEX ' + table + '_observed_route')
      expect(plan).not.toContain('SCAN'); expect(plan).not.toContain('TEMP B-TREE')
      const program = prepare('EXPLAIN ' + sql).all(...parameters)
      const root = prepare('SELECT rootpage FROM sqlite_schema WHERE name=?').get(table)!.rootpage
      const tableCursors = new Set(program.filter(row => row.opcode === 'OpenRead' && row.p2 === root).map(row => row.p1))
      const pullColumn = prepare('PRAGMA table_info(' + table + ')').all().find(row => row.name === 'endPullObserved')!.cid
      // Exact-1 membership is proved by the index: no table Column/Ne residual loop can
      // walk Q old NULL rows before the per-table observed result (even when final Z=0).
      expect(program.some(row => row.opcode === 'Column' && tableCursors.has(row.p1) && row.p2 === pullColumn)).toBe(false)
      expect(prepare(sql).get(...parameters)!.startActivityId).toBe(BigInt(table === 'foreground_requests' ? oldObserved : newerObserved.startActivityId))
    }
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each(['waiting-tail', 'settlement-start', 'cache-source', 'quality-price'] as const)('fails damaged %s promises instead of returning economic unknown', async damage => {
    const f = await fixture(), call = f.foreground(), end = f.finish(call)
    const task = f.task(undefined, undefined, damage === 'cache-source' ? { provider: 'maintenance', model: 'engine' } : f.input.schedulingRoute)
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (damage === 'waiting-tail') f.db.exec('DELETE FROM foreground_waiting_history')
    else if (damage === 'settlement-start') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(call.startActivityId)
    else if (damage === 'cache-source') f.db.prepare('DELETE FROM call_cache_inputs WHERE callStartActivityId=?').run(task.call.startActivityId)
    else { f.local(end.endActivityId); f.db.prepare('DELETE FROM price_tiers WHERE priceActivityId=?').run(call.originalPriceActivityId) }
    expect(() => task.read()).toThrow(); expect(f.db.isTransaction).toBe(false)
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
  })
})
