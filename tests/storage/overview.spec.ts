import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptLocalCallEntry, acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readOverview } from '../../src/storage/reads/overview.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import * as pricePolicy from '../../src/storage/accounting/price-rule.js'
import { overviewFixture } from './overview-fixture.js'

const fixtures: Awaited<ReturnType<typeof overviewFixture>>[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const fixture of fixtures.splice(0)) await fixture.close() })
async function fixture() { const value = await overviewFixture(); fixtures.push(value); return value }
const local = (end: ActivityId) => ({ dependsOnActivityId: end, inputTokens: 100, reasoningTokens: 2, visibleOutputTokens: 3, cacheRead: 0, cacheWrite: 100 })
const usage = { uncachedInput: 180, cacheRead: 10, cacheWrite: 10, output: 7 }

describe('one consistent source-backed overview', () => {
  it('reads a managed file-backed empty inventory and all adopted tiers as known empty groups, with no defined ratio', async () => {
    const f = await fixture(), value = readOverview(f.db)
    expect(value.statistics).toEqual({ sealedBlocks: 0, summarizedBlocks: 0, reducedBlocks: 0, minimalBlocks: 0, hiddenBlocks: 0, completedCompressions: 0, compressibleTokens: 0, unpreparedWaitingTokens: 0 })
    expect(value.rawBlocks).toBe(0); expect(value.volume).toEqual({ pendingTokens: 0, pendingMeasurements: 0 })
    expect(value.counts).toEqual([]); expect(value.local.groups).toHaveLength(2); expect(value.provider.groups).toHaveLength(2)
    expect(value.local.groups.every(group => group.entryActivityId === null)).toBe(true)
    expect(value.local.total).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    expect(value.provider.total).toEqual(value.local.total)
    expect(value.summaryCostRatio).toEqual({ status: 'not-applicable', value: null })
    expect(value.quality.current).toEqual(value.quality.baseline)
    expect(value.maintenance).toEqual({ mode: 'normal', instruction: null })
    expect(f.db.isTransaction).toBe(false)
  })

  it('does not mistake empty effective groups for a zero complete bill while a real call is open', async () => {
    const f = await fixture(); f.fore()
    const value = readOverview(f.db)
    expect(value.local.groups.every(group => group.entryActivityId === null)).toBe(true)
    expect(value.local.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(value.provider.total).toEqual(value.local.total)
    expect(value.counts[0]).toMatchObject({ calls: 1, openCalls: 1, localIncompleteCalls: 1, providerIncompleteCalls: 1 })
    expect(value.summaryCostRatio).toEqual({ status: 'unknown', value: null })
  })

  it('prices failed summary and foreground local evidence independently, omits fixed K, and keeps provider unknown out of the local ratio', async () => {
    const f = await fixture(), summary = f.summary()
    acceptLocalCallEntry(f.db, local(summary.end.endActivityId))
    const end = f.finish(f.fore()); acceptLocalCallEntry(f.db, local(end.endActivityId))
    const value = readOverview(f.db)
    // Each actual input100/output5 costs 100*0.2+5*0.3=21.5; configured F=99 is not a bill.
    expect(value.local.purposes.summary).toEqual({ status: 'known', amount: 21.5, knownSubtotal: 21.5 })
    expect(value.local.purposes.foreground).toEqual(value.local.purposes.summary)
    expect(value.local.total.amount).toBe(43)
    expect(value.provider.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(value.summaryCostRatio).toEqual({ status: 'known', value: 0.5 })
    expect(f.db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(summary.task)!.endActivityId).toBeNull()
  })

  it('reads complete explicit zero provider usage independently from missing local evidence and does not add H qualification', async () => {
    const f = await fixture(), end = f.finish(f.fore(), 100, true, true)
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })
    const value = readOverview(f.db)
    expect(value.provider.total).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 })
    expect(value.local.total.status).toBe('unknown')
    expect(f.db.prepare('SELECT hasBillingEvidence FROM foreground_settlements').get()!.hasBillingEvidence).toBe(0n)
  })

  it('preserves signed volume and Q/U semantics without asking for block bodies or inventing missing measurements', async () => {
    const f = await fixture(), seal = f.sealed(), before = readOverview(f.db)
    expect(before.statistics.sealedBlocks).toBe(1); expect(before.rawBlocks).toBe(1)
    expect(before.volume).toEqual({ pendingTokens: 0, pendingMeasurements: 1 })
    const capture = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    acceptPrecheck(f.db, { context: { basisActivityId: capture.basisActivityId, dependsOnActivityId: capture.dependsOnActivityId!, controlOverrides: null, inputTokens: 90 },
      history: { measurementActivityId: seal.foregroundHistoryMeasurementActivityId }, blocks: [{ blockNumber: blockNumber(1), sourceRepresentation: 'raw', ratingActivityId: null,
        rawContextTokens: 90, reducedContextTokens: null, minimalContextTokens: null, hiddenContextTokens: 100, prefixContextTokens: 0 }] })
    const after = readOverview(f.db)
    expect(after.volume).toEqual({ pendingTokens: -10, pendingMeasurements: 0 })
    expect(after.statistics.unpreparedWaitingTokens).toBe(0)
    expect(after.statistics.compressibleTokens).toBe(0)
  })

  it('treats a real no-pull end as settled zero without manufacturing either measurement or prefix', async () => {
    const f = await fixture(); f.finish(f.fore(), 100, false)
    const value = readOverview(f.db)
    expect(value.local.total.amount).toBe(0); expect(value.provider.total.amount).toBe(0)
    expect(value.counts[0]).toMatchObject({ openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 })
    expect(value.local.groups.every(group => group.entryActivityId === null)).toBe(true)
    expect(value.provider.groups.every(group => group.entryActivityId === null)).toBe(true)
  })

  it('retains known subtotals alongside partial final evidence instead of promoting either suite to a total', async () => {
    const f = await fixture(), complete = f.finish(f.fore())
    acceptLocalCallEntry(f.db, local(complete.endActivityId)); acceptProviderCallEntry(f.db, { dependsOnActivityId: complete.endActivityId, quantities: usage })
    const partial = f.finish(f.fore())
    acceptLocalCallEntry(f.db, { ...local(partial.endActivityId), reasoningTokens: null })
    acceptProviderCallEntry(f.db, { dependsOnActivityId: partial.endActivityId, quantities: null })
    const value = readOverview(f.db)
    expect(value.local.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 21.5 })
    expect(value.provider.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 190 * 0.1 + 10 * 0.05 + 7 * 0.2 })
    expect(value.summaryCostRatio).toEqual({ status: 'unknown', value: null })
    expect(value.local.groups.find(group => group.tierOrdinal === 0)!.entryActivityId).toBeLessThan(Number(f.db.prepare("SELECT activityId FROM local_measurements WHERE kind='call' ORDER BY activityId DESC LIMIT 1").get()!.activityId))
  })

  it('uses A→B→A original adoption/tier groups, keeps late acceptance independent of start order, and never prices aggregate input at a new tier', async () => {
    const f = await fixture(), first = f.finish(f.fore()), second = f.finish(f.fore()), b = f.finish(f.fore(f.rule(0.2))), a = f.finish(f.fore(f.rule()))
    for (const end of [second, b, a, first]) {
      acceptLocalCallEntry(f.db, local(end.endActivityId)); acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    }
    const value = readOverview(f.db)
    expect(value.prices).toHaveLength(3); expect(value.local.groups).toHaveLength(6)
    expect(value.local.groups.filter(group => group.entryActivityId !== null).map(group => group.tierOrdinal)).toEqual([0, 0, 0])
    expect(value.provider.groups.filter(group => group.entryActivityId !== null).map(group => group.tierOrdinal)).toEqual([1, 1, 1])
    expect(value.local.total.amount).toBeCloseTo(3 * (100 * 0.2 + 5 * 0.3) + (100 * 0.3 + 5 * 0.3))
    expect(value.provider.total.amount).toBeCloseTo(3 * (190 * 0.1 + 10 * 0.05 + 7 * 0.2) + (190 * 0.15 + 10 * 0.1 + 7 * 0.2))
    const firstPrice = value.prices[0]!.activityId, currentPrice = value.prices[2]!.activityId
    expect(firstPrice).not.toBe(currentPrice)
    expect(value.provider.groups.find(group => group.priceActivityId === firstPrice && group.tierOrdinal === 1)!.quantities.foreground.uncachedInput).toBe(360)
    const fixed = structuredClone(value)
    expect(readOverview(f.db)).toEqual(fixed)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('preserves complete unassociated provider quantities as unknown-priced instead of filling an adjacent route price', async () => {
    const f = await fixture(), header = f.session.append('request/header', { reason: 'change', header: { config: { provider: 'foreign', model: 'm' } } }); f.ordinary(header)
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'usage', usage: { inputTokens: 180, cacheReadTokens: 10, cacheWriteTokens: 10, outputTokens: 7 } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    const end = acceptRaw(f.db, { kind: 'unassociated-settlement', event, requestHeader: header }).acceptance.raw.activityId
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end, quantities: usage })
    const value = readOverview(f.db)
    expect(value.routes).toHaveLength(2); expect(value.prices).toHaveLength(1)
    expect(value.provider.total).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    expect(value.counts[0]).toMatchObject({ calls: 1, unassociatedSettlements: 1, lastUnassociatedSettlementActivityId: end })
  })

  it.each(['prefix', 'parent', 'counts', 'price-parent'] as const)('fails a missing promised %s rather than displaying an empty healthy bill', async damage => {
    const f = await fixture(), end = f.finish(f.fore()), entry = acceptLocalCallEntry(f.db, local(end.endActivityId))
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (damage === 'prefix') f.db.prepare('DELETE FROM local_prefixes WHERE entryActivityId=?').run(entry.acceptance.measurementActivityId)
    if (damage === 'parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(entry.acceptance.measurementActivityId)
    if (damage === 'counts') f.db.exec('DELETE FROM call_accounting_counts')
    if (damage === 'price-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.db.prepare('SELECT priceActivityId FROM local_measurements WHERE activityId=?').get(entry.acceptance.measurementActivityId)!.priceActivityId!)
    expect(() => readOverview(f.db)).toThrow()
    expect(f.db.isTransaction).toBe(false)
  })

  it('rejects an unpublished resource and missing source aggregates instead of returning empty fallback data', async () => {
    const f = await fixture(); f.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM enrollments')
    expect(() => readOverview(f.db)).toThrow('not managed')
    const g = await fixture(); g.db.exec('DELETE FROM session_statistics')
    expect(() => readOverview(g.db)).toThrow('accepted session statistics')
    const h = await fixture(); h.db.exec('DELETE FROM preparation_volume')
    expect(() => readOverview(h.db)).toThrow('accepted preparation volume')
  })

  it('reads through an actually read-only reopened file connection without changing accepted facts', async () => {
    const f = await fixture(), end = f.finish(f.fore()); acceptLocalCallEntry(f.db, local(end.endActivityId))
    const expected = readOverview(f.db), reader = new DatabaseSync(f.paths.databasePath, { readBigInts: true, readOnly: true })
    try { expect(readOverview(reader)).toEqual(expected); expect(reader.isTransaction).toBe(false) } finally { reader.close() }
  })

  it('returns only the true scalar silence reference even when its selected reason is large', async () => {
    const f = await fixture(), id = activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid))
    // An explicit already accepted user-choice counterpart; no UI response owner is simulated.
    f.db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,?)").run(id, JSON.stringify({ error: 'x'.repeat(70000) }))
    const statements: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { statements.push(sql); return prepare(sql) })
    const overview = readOverview(f.db)
    expect(overview.maintenance).toEqual({ mode: 'silenced', instruction: { activityId: id, kind: 'silence', resumesActivityId: null, referenceTaskStartActivityId: null } })
    expect(statements.some(sql => sql.includes('reasonJson'))).toBe(false)
    expect(overview.basisActivityId).toBe(id)
  })

  it('fails a non-finite original-price bill instead of publishing an apparently unknown/zero result', async () => {
    const f = await fixture(), price = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1e308, missPrice: 1e308, outputPrice: 1e308 }] }
    const end = f.finish(f.fore(price)); acceptLocalCallEntry(f.db, local(end.endActivityId))
    expect(() => readOverview(f.db)).toThrow('Non-finite')
    expect(f.db.isTransaction).toBe(false)
  })

  it('keeps the same bounded read count as real call/entry history grows under the same adopted groups', async () => {
    const f = await fixture()
    const accept = () => {
      const end = f.finish(f.fore()); acceptLocalCallEntry(f.db, local(end.endActivityId))
      acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    }
    accept()
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    const spy = vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const first = readOverview(f.db), initial = [...queries]; spy.mockRestore()
    for (let index = 0; index < 32; index++) accept()
    queries.length = 0
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const last = readOverview(f.db)
    expect(queries).toEqual(initial)
    expect(last.local.groups).toHaveLength(first.local.groups.length)
    expect(last.provider.groups).toHaveLength(first.provider.groups.length)
    expect(last.counts[0]!.calls).toBe(33)
    expect(last.local.total.amount).toBeCloseTo(33 * 21.5)
    expect(last.provider.total.amount).toBeCloseTo(33 * (190 * 0.1 + 10 * 0.05 + 7 * 0.2))
  })

  it('uses every original rule once, effective index tails and prefix PKs, with no history aggregation or cold-body reads', async () => {
    const f = await fixture(), end = f.finish(f.fore())
    acceptLocalCallEntry(f.db, local(end.endActivityId)); acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    const validate = vi.spyOn(pricePolicy, 'validatePriceRuleInput'), executed = vi.spyOn(f.db, 'exec'), prepare = f.db.prepare.bind(f.db), sql: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(statement => { sql.push(statement); return prepare(statement) })
    const value = readOverview(f.db)
    // Each rule is loaded/validated once from SQL. The sole pure H calculator independently
    // validates its incoming DTO too; that second pure guard must not reload any SQL tiers.
    expect(validate).toHaveBeenCalledTimes(value.prices.length*2)
    expect(sql.filter(statement=>statement.startsWith('SELECT tierOrdinal,lowerBoundTokens,hitPrice,missPrice,outputPrice FROM price_tiers'))).toHaveLength(value.prices.length)
    for (const calculator of ['local', 'provider']) {
      const isGroupTail = (statement: string) => statement.startsWith(`SELECT activityId FROM ${calculator}_measurements WHERE`) && statement.includes('priceActivityId=? AND tierOrdinal=?')
      const query = sql.find(isGroupTail)!
      const plan = prepare('EXPLAIN QUERY PLAN ' + query).all(value.prices[0]!.activityId, 0).map(row => String(row.detail)).join('\n')
      expect(plan).toContain(`${calculator}_measurements_valid_entry`); expect(plan).toContain('SEARCH'); expect(plan).not.toContain('TEMP B-TREE')
      expect(sql.filter(isGroupTail)).toHaveLength(2)
    }
    expect(sql.some(statement => /COUNT\(|SUM\(|GROUP BY/i.test(statement))).toBe(false)
    expect(sql.some(statement => /reasonJson|generationOptionsJson|controlOverridesJson|payloadJson|ResponseJson|diagnosticJson/.test(statement))).toBe(false)
    expect(executed.mock.calls.map(call => call[0])).toEqual(['BEGIN', 'COMMIT'])
  })
})
