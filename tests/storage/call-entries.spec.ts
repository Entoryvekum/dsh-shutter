import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptLocalCallEntry, acceptProviderCallEntry, prepareLocalCallEntry, prepareProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readCallAccountingSource } from '../../src/storage/accounting/call-accounting-source.js'
import { beginForegroundCall } from '../../src/storage/accounting/call-starts.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptRaw, insertRaw } from '../../src/storage/core/raw.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { readPriceRule } from '../../src/storage/accounting/prices.js'
import { priceTierQuantities } from '../../src/economics/prices.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId } from '../../src/storage/primitives.js'
import type { AcceptLocalCallEntry, CallCacheInput, CallStart } from '../../src/storage/accounting/call-types.js'
import type { PriceRuleInput, ProviderQuantities } from '../../src/storage/accounting/economic-model.js'
import { accountingFixture } from './accounting-fixture.js'

const opened: ReturnType<typeof accountingFixture>[] = []
afterEach(() => { vi.restoreAllMocks(); for (const f of opened.splice(0)) f.db.close() })
function fixture() { const f = accountingFixture(); opened.push(f); return f }
function local(end: number, patch: Partial<AcceptLocalCallEntry> = {}): AcceptLocalCallEntry {
  const inputTokens = patch.inputTokens ?? 100
  const cacheRead = 'cacheRead' in patch ? patch.cacheRead! : 0
  const cacheWrite = 'cacheWrite' in patch
    ? patch.cacheWrite!
    : cacheRead === null ? null : inputTokens - cacheRead
  return { dependsOnActivityId: activityId(end), inputTokens, reasoningTokens: 2, visibleOutputTokens: 3, cacheRead, cacheWrite, ...patch }
}
const usage: ProviderQuantities = { uncachedInput: 50, cacheRead: 20, cacheWrite: 5, output: 7 }
const usageFields = ['foregroundUncachedInput', 'foregroundCacheRead', 'foregroundCacheWrite', 'foregroundOutput',
  'summaryUncachedInput', 'summaryCacheRead', 'summaryCacheWrite', 'summaryOutput',
  'decisionUncachedInput', 'decisionCacheRead', 'decisionCacheWrite', 'decisionOutput'] as const
function prefix(f: ReturnType<typeof fixture>, kind: 'local' | 'provider', id: number) {
  return f.db.prepare(`SELECT ${usageFields.join(',')} FROM ${kind}_prefixes WHERE entryActivityId=?`).get(id)
}
function prefixValues(f: ReturnType<typeof fixture>, kind: 'local' | 'provider', id: number) {
  const row = prefix(f, kind, id)!
  return usageFields.map(field => row[field])
}
function counts(f: ReturnType<typeof fixture>) {
  return f.db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE routeId=1 AND purpose='foreground'").get()
}
function start(f: ReturnType<typeof fixture>, cacheInput: CallCacheInput, inputTokens = 100) {
  return beginForegroundCall(f.db, { route: { provider: 'p', model: 'm' }, price: f.rule(),
    inputBasisActivityId: f.input().context.basisActivityId, generationOptions: {}, inputOverride: null, actualInputTokens: inputTokens,
    cacheInput, normalHot: { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null } })
}

/** A complete typed recovered termination for this entry's unit boundary, not an actual Finish
 * implementation. Its persisted send qualification remains unknown; no local caller may change it. */
function unknownEnd(f: ReturnType<typeof fixture>, call: CallStart) {
  return transaction(f.db, true, () => {
    const payload = canonicalJsonHash({ error: { name: 'InterruptedError', message: 'original send observation was lost' } })
    f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash, payload.json)
    const id = activityId(f.a('foreground-request-end', call.startActivityId))
    f.db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='abandoned',endPullObserved=NULL,endPayloadId=? WHERE startActivityId=?")
      .run(id, payload.hash, call.startActivityId)
    f.db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1 WHERE routeId=? AND purpose='foreground'").run(call.routeId)
    for (const calculator of ['local', 'provider']) f.db.prepare('INSERT INTO pending_call_calculations VALUES (?,?)').run(call.startActivityId, calculator)
    return readCallAccountingSource(f.db, id)
  })
}

/** Complete classified predecessors for the local-length consistency boundary. There are no
 * active economic members, so this typed end's P/V increments are the actual known zeros.
 * This remains a controlled Finish counterpart, never a second production writer. */
function classifiedEnd(f: ReturnType<typeof fixture>, call: CallStart, tier: number) {
  return transaction(f.db, true, () => {
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    const raw = insertRaw(f.db, prepareEvent(event), call.startActivityId).raw
    const ordinal = (column: string, where: string, args: readonly number[]) => Number(f.db.prepare(`SELECT ${column} AS n FROM foreground_settlements WHERE hasBillingEvidence=1 ${where} ORDER BY eventActivityId DESC LIMIT 1`).get(...args)?.n ?? 0n) + 1
    f.db.prepare('INSERT INTO foreground_settlements VALUES (?,?,1,?,?,?,?,?)').run(raw.activityId, call.routeId, call.originalPriceActivityId, tier,
      ordinal('routeEvidenceOrdinal', 'AND routeId=?', [call.routeId]), ordinal('priceEvidenceOrdinal', 'AND priceActivityId=?', [call.originalPriceActivityId]),
      ordinal('groupEvidenceOrdinal', 'AND priceActivityId=? AND tierOrdinal=?', [call.originalPriceActivityId, tier]))
    const tail = f.db.prepare('SELECT * FROM foreground_waiting_history WHERE priceActivityId=? AND tierOrdinal=? ORDER BY activityId DESC LIMIT 1').get(call.originalPriceActivityId, tier)!
    f.db.prepare('INSERT INTO foreground_waiting_history VALUES (?,?,?,?,0,0,?,?)').run(raw.activityId, call.routeId, call.originalPriceActivityId, tier, tail.compressibleTokenCalls!, tail.unpreparedTokenCalls!)
    f.db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(raw.activityId, call.startActivityId)
    f.db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1 WHERE routeId=? AND purpose='foreground'").run(call.routeId)
    for (const calculator of ['local', 'provider']) f.db.prepare('INSERT INTO pending_call_calculations VALUES (?,?)').run(call.startActivityId, calculator)
    return raw.activityId
  })
}

describe('real-end independent call-entry transactions', () => {
  it('commits each true measurement, its twelve-component prefix, own incomplete/pending and foreground local quality together', () => {
    const f = fixture(), source = f.finish(f.fore()), first = acceptLocalCallEntry(f.db, local(source.endActivityId))
    expect(first.changed).toBe(true)
    expect(prefixValues(f, 'local', first.acceptance.measurementActivityId)).toEqual([0n, 0n, 100n, 5n, ...Array(8).fill(0n)])
    expect(counts(f)).toEqual({ localIncompleteCalls: 0n, providerIncompleteCalls: 1n })
    expect(f.db.prepare('SELECT calculator FROM pending_call_calculations').all()).toEqual([{ calculator: 'provider' }])
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(0n)
    const second = acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })
    expect(second.acceptance.measurementActivityId).toBeGreaterThan(first.acceptance.measurementActivityId)
    expect(prefixValues(f, 'provider', second.acceptance.measurementActivityId)).toEqual([50n, 20n, 5n, 7n, ...Array(8).fill(0n)])
    expect(counts(f)).toEqual({ localIncompleteCalls: 0n, providerIncompleteCalls: 0n })
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
    expect(f.db.prepare('SELECT tierOrdinal,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').all())
      .toEqual([{ tierOrdinal: 0n, uncachedInput: 0n, cacheRead: 0n, cacheWrite: 100n, output: 5n, unresolvedCalls: 0n }])
    const before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(acceptLocalCallEntry(f.db, local(source.endActivityId))).toEqual({ ...first, changed: false })
    expect(acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })).toEqual({ ...second, changed: false })
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(counts(f)).toEqual({ localIncompleteCalls: 0n, providerIncompleteCalls: 0n })
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('preserves partial local outputs and a final absent provider usage without backfilling accepted facts', () => {
    const f = fixture(), source = f.finish(f.fore()), partial = local(source.endActivityId, { reasoningTokens: null })
    const first = acceptLocalCallEntry(f.db, partial)
    expect(f.db.prepare('SELECT inputTokens,reasoningTokens,visibleOutputTokens,priceActivityId,tierOrdinal FROM local_measurements WHERE activityId=?').get(first.acceptance.measurementActivityId))
      .toEqual({ inputTokens: 100n, reasoningTokens: null, visibleOutputTokens: 3n, priceActivityId: BigInt(source.originalPrice!.activityId), tierOrdinal: 0n })
    expect(prefix(f, 'local', first.acceptance.measurementActivityId)).toBeUndefined()
    const missing = acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: null })
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get())
      .toEqual({ priceActivityId: BigInt(source.originalPrice!.activityId), tierOrdinal: null, uncachedInput: null, cacheRead: null, cacheWrite: null, output: null })
    expect(prefix(f, 'provider', missing.acceptance.measurementActivityId)).toBeUndefined()
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 1n })
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    expect(acceptLocalCallEntry(f.db, partial).changed).toBe(false)
    expect(acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: null }).changed).toBe(false)
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('Conflicting or damaged accepted local')
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })).toThrow('Conflicting or damaged accepted provider')
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 1n })
  })

  it('skips a newer partial priced local row when finding the next complete original-group predecessor', () => {
    const f = fixture(), first = f.finish(f.fore()), one = acceptLocalCallEntry(f.db, local(first.endActivityId))
    const partial = f.finish(f.fore()), two = acceptLocalCallEntry(f.db, local(partial.endActivityId, { reasoningTokens: null }))
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal FROM local_measurements WHERE activityId=?').get(two.acceptance.measurementActivityId))
      .toEqual({ priceActivityId: BigInt(first.originalPrice!.activityId), tierOrdinal: 0n })
    expect(prefix(f, 'local', two.acceptance.measurementActivityId)).toBeUndefined()
    const third = f.finish(f.fore()), three = acceptLocalCallEntry(f.db, local(third.endActivityId))
    expect(prefixValues(f, 'local', three.acceptance.measurementActivityId)).toEqual([0n, 0n, 200n, 10n, ...Array(8).fill(0n)])
    expect(prefixValues(f, 'local', one.acceptance.measurementActivityId)).toEqual([0n, 0n, 100n, 5n, ...Array(8).fill(0n)])
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 3n })
  })

  it('keeps full known local input/output/cache with a NULL billing tier when this call participation is unknown', () => {
    const f = fixture(), call = start(f, { referenceStatus: 'intent-assumed', referenceInputHash: 'A'.repeat(43), sharedPrefixTokens: 40, estimationRule: 'ideal-prefix-v1' })
    const source = unknownEnd(f, call), actual = local(source.endActivityId, { reasoningTokens: 0, visibleOutputTokens: 0, cacheRead: 40 })
    const accepted = acceptLocalCallEntry(f.db, actual)
    expect(f.db.prepare('SELECT inputTokens,reasoningTokens,visibleOutputTokens,cacheRead,cacheWrite,priceActivityId,tierOrdinal FROM local_measurements WHERE activityId=?').get(accepted.acceptance.measurementActivityId))
      .toEqual({ inputTokens: 100n, reasoningTokens: 0n, visibleOutputTokens: 0n, cacheRead: 40n, cacheWrite: 60n, priceActivityId: BigInt(call.originalPriceActivityId), tierOrdinal: null })
    expect(prefix(f, 'local', accepted.acceptance.measurementActivityId)).toBeUndefined()
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 1n })
    const provider = acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })
    expect(prefix(f, 'provider', provider.acceptance.measurementActivityId)).toBeDefined()
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 0n })
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests').get()!.endPullObserved).toBeNull()
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals WHERE tierOrdinal IS NULL').get()!.unresolvedCalls).toBe(1n)
  })

  it('requires the fixed shared prefix and classifies the remaining input as cache write', () => {
    const f = fixture(), source = f.finish(start(f, { referenceStatus: 'observed', referenceInputHash: 'A'.repeat(43), sharedPrefixTokens: 40, estimationRule: 'ideal-prefix-v1' }))
    for (const patch of [{ cacheRead: 0 }, { cacheRead: null }, { cacheWrite: 1 }, { cacheWrite: null }]) {
      expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId, patch))).toThrow('fixed ideal-prefix evidence')
    }
    const first = acceptLocalCallEntry(f.db, local(source.endActivityId, { cacheRead: 40 }))
    expect(prefixValues(f, 'local', first.acceptance.measurementActivityId)).toEqual([0n, 40n, 60n, 5n, ...Array(8).fill(0n)])
    const g = fixture(), unknown = g.finish(start(g, { referenceStatus: 'intent-assumed', referenceInputHash: null, sharedPrefixTokens: null, estimationRule: 'ideal-prefix-v1' }))
    expect(() => acceptLocalCallEntry(g.db, local(unknown.endActivityId))).toThrow('fixed ideal-prefix evidence')
    const partial = acceptLocalCallEntry(g.db, local(unknown.endActivityId, { cacheRead: null }))
    expect(g.db.prepare('SELECT cacheRead,cacheWrite,tierOrdinal FROM local_measurements WHERE activityId=?').get(partial.acceptance.measurementActivityId))
      .toEqual({ cacheRead: null, cacheWrite: null, tierOrdinal: 0n })
    expect(prefix(g, 'local', partial.acceptance.measurementActivityId)).toBeUndefined()
    expect(counts(g)!.localIncompleteCalls).toBe(1n)
  })

  it('does not create entries or zero usage for an actual no-pull end; Finish has already settled its obligations', () => {
    const f = fixture(), source = f.finish(f.fore(), 'abandoned', false)
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('proven no-pull')
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })).toThrow('proven no-pull')
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: null })).toThrow('proven no-pull')
    expect(f.db.prepare('SELECT COUNT(*) n FROM provider_measurements').get()!.n).toBe(0n)
    expect(f.db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n).toBe(0n)
    expect(counts(f)).toEqual({ localIncompleteCalls: 0n, providerIncompleteCalls: 0n })
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
  })

  it('keeps unassociated real usage unknown-priced, without inventing local input or a start/pending row', () => {
    const f = fixture(), header = f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'p', model: 'm' } } }); f.ordinary(header)
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'usage', usage: { inputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 7 } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    const end = acceptRaw(f.db, { kind: 'unassociated-settlement', event, requestHeader: header }).acceptance.raw.activityId
    const result = acceptProviderCallEntry(f.db, { dependsOnActivityId: end, quantities: usage })
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get())
      .toEqual({ priceActivityId: null, tierOrdinal: null, uncachedInput: 50n, cacheRead: 20n, cacheWrite: 5n, output: 7n })
    expect(prefix(f, 'provider', result.acceptance.measurementActivityId)).toBeUndefined()
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 1n })
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,unresolvedCalls FROM quality_usage_totals').get()).toEqual({ priceActivityId: null, tierOrdinal: null, unresolvedCalls: 1n })
    expect(() => acceptLocalCallEntry(f.db, local(end))).toThrow('unassociated settlement')
    expect(acceptProviderCallEntry(f.db, { dependsOnActivityId: end, quantities: usage }).changed).toBe(false)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
  })

  it('distinguishes complete explicit zero provider usage from unavailable usage and sums local reasoning only once', () => {
    const f = fixture(), source = f.finish(f.fore())
    const provider = acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })
    expect(prefixValues(f, 'provider', provider.acceptance.measurementActivityId)).toEqual(Array(12).fill(0n))
    expect(counts(f)!.providerIncompleteCalls).toBe(0n)
    const result = acceptLocalCallEntry(f.db, local(source.endActivityId, { reasoningTokens: 11, visibleOutputTokens: 7 }))
    expect(prefixValues(f, 'local', result.acceptance.measurementActivityId)[3]).toBe(18n)
  })
})

describe('original groups, late acceptance and actual quality periods', () => {
  it('selects independent whole-input tiers across A→B→A and appends late old-price entries without rewriting older prefixes', () => {
    const f = fixture(), rule = (hit: number): PriceRuleInput => ({ fixedCost: 99, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: hit, missPrice: hit * 2, outputPrice: hit * 3 },
      { tierOrdinal: 1, lowerBoundTokens: 150, hitPrice: hit * 2, missPrice: hit * 4, outputPrice: hit * 6 },
    ] })
    const first = f.finish(f.fore(rule(0.1))), second = f.finish(f.fore(rule(0.1))), changed = f.finish(f.fore(rule(0.2))), returned = f.finish(f.fore(rule(0.1)))
    expect(first.originalPrice!.activityId).toBe(second.originalPrice!.activityId)
    expect(returned.originalPrice!.activityId).not.toBe(first.originalPrice!.activityId)
    const actualUsage = { uncachedInput: 150, cacheRead: 10, cacheWrite: 5, output: 2 }, accepted: number[] = []
    for (const source of [second, changed, returned, first]) {
      acceptLocalCallEntry(f.db, local(source.endActivityId))
      accepted.push(acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: actualUsage }).acceptance.measurementActivityId)
    }
    const earlier = accepted[0]!, late = accepted[3]!
    expect(prefixValues(f, 'provider', earlier)).toEqual([150n, 10n, 5n, 2n, ...Array(8).fill(0n)])
    expect(prefixValues(f, 'provider', late)).toEqual([300n, 20n, 10n, 4n, ...Array(8).fill(0n)])
    expect(f.db.prepare('SELECT tierOrdinal FROM local_measurements WHERE kind=\'call\'').all()).toEqual(Array(4).fill({ tierOrdinal: 0n }))
    expect(f.db.prepare('SELECT tierOrdinal FROM provider_measurements').all()).toEqual(Array(4).fill({ tierOrdinal: 1n }))
    expect(f.db.prepare('SELECT priceActivityId FROM provider_measurements WHERE activityId=?').get(late)!.priceActivityId).toBe(BigInt(first.originalPrice!.activityId))
    const original = readPriceRule(f.db, first.originalPrice!.activityId)
    expect(priceTierQuantities(original.tiers[1]!, actualUsage)).toBeCloseTo((150 + 5) * 0.4 + 10 * 0.2 + 2 * 0.6)
    expect(priceTierQuantities(original.tiers[0]!, { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 5 })).toBeCloseTo(100 * 0.2 + 5 * 0.3)
    expect(counts(f)).toEqual({ localIncompleteCalls: 0n, providerIncompleteCalls: 0n })
    expect(acceptProviderCallEntry(f.db, { dependsOnActivityId: second.endActivityId, quantities: actualUsage }).changed).toBe(false)
    expect(prefixValues(f, 'provider', earlier)).toEqual([150n, 10n, 5n, 2n, ...Array(8).fill(0n)])
  })

  it('accumulates twelve disjoint purpose components in a common original group while only foreground changes quality', () => {
    const f = fixture(), after = f.installAfter(), foreground = f.finish(f.fore())
    const waiting = f.db.prepare('SELECT * FROM foreground_waiting_history').all(), settlements = f.db.prepare('SELECT * FROM foreground_settlements').all()
    const ends = [after.summaryEnd, foreground.endActivityId, after.decisionEnd], outputs = [2, 4, 3]
    let lastLocal = 0, lastProvider = 0
    for (const [index, end] of ends.entries()) {
      lastLocal = acceptLocalCallEntry(f.db, local(end, { reasoningTokens: 1, visibleOutputTokens: outputs[index]! - 1 })).acceptance.measurementActivityId
      lastProvider = acceptProviderCallEntry(f.db, { dependsOnActivityId: end, quantities: { ...usage, output: outputs[index]! } }).acceptance.measurementActivityId
    }
    expect(prefixValues(f, 'local', lastLocal)).toEqual([0n, 0n, 100n, 4n, 0n, 0n, 100n, 2n, 0n, 0n, 100n, 3n])
    expect(prefixValues(f, 'provider', lastProvider)).toEqual([50n, 20n, 5n, 4n, 50n, 20n, 5n, 2n, 50n, 20n, 5n, 3n])
    expect(f.db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').all())
      .toEqual([{ uncachedInput: 0n, cacheRead: 0n, cacheWrite: 100n, output: 4n, unresolvedCalls: 0n }])
    expect(f.db.prepare('SELECT * FROM foreground_waiting_history').all()).toEqual(waiting)
    expect(f.db.prepare('SELECT * FROM foreground_settlements').all()).toEqual(settlements)
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
  })

  it.each([false, true])('preserves the new same-price quality group when old provider entry arrives late (lost intent=%s)', lost => {
    const f = fixture(), start = f.fore(), early = lost ? null : f.finish(start), after = f.installAfter(), fresh = f.fore()
    const old = early ?? f.finish(start, 'abandoned', true), before = f.db.prepare('SELECT * FROM quality_usage_totals').all()
    expect(start.originalPriceActivityId).toBe(fresh.originalPriceActivityId)
    const result = acceptProviderCallEntry(f.db, { dependsOnActivityId: old.endActivityId, quantities: usage })
    expect(prefix(f, 'provider', result.acceptance.measurementActivityId)).toBeDefined()
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual(before)
    expect(counts(f)!.providerIncompleteCalls).toBe(1n)
    if (lost) expect(old.endActivityId).toBeGreaterThan(after.receiptActivityId)
    else expect(old.endActivityId).toBeLessThan(after.receiptActivityId)
    expect(acceptProviderCallEntry(f.db, { dependsOnActivityId: old.endActivityId, quantities: usage }).changed).toBe(false)
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual(before)
  })
})

describe('entry rejection, atomic failure and bounded original-group reads', () => {
  it('requires local L to match an actual unknown-hot boundary, without requiring every call to have one or changing that evidence', () => {
    const f = fixture(), rule: PriceRuleInput = { fixedCost: 0, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
      { tierOrdinal: 1, lowerBoundTokens: 80, hitPrice: 0.2, missPrice: 0.4, outputPrice: 0.6 },
    ] }
    const begin = (inputTokens: number, prior: number | null) => beginForegroundCall(f.db, { route: { provider: 'p', model: 'm' }, price: rule,
      inputBasisActivityId: f.input().context.basisActivityId, generationOptions: {}, inputOverride: null, actualInputTokens: inputTokens,
      cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
      normalHot: { status: prior === null ? 'no-prior' : 'unknown', referenceInputHash: null, referenceInputTokens: prior, normalMissTokens: null } })
    const first = begin(70, null), firstEnd = classifiedEnd(f, first, 0)
    expect(acceptLocalCallEntry(f.db, local(firstEnd, { inputTokens: 70 })).changed).toBe(true)
    const second = begin(100, 70), end = classifiedEnd(f, second, 1)
    f.db.prepare("INSERT INTO foreground_tier_boundaries VALUES (?,?,?,1,?,100,NULL,NULL,'unknown')").run(second.routeId, second.originalPriceActivityId,
      f.db.prepare('SELECT activityId FROM enrollments').get()!.activityId!, end)
    const before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(() => acceptLocalCallEntry(f.db, local(end, { inputTokens: 101 }))).toThrow('actual tier boundary length')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    const accepted = acceptLocalCallEntry(f.db, local(end))
    expect(f.db.prepare('SELECT tierOrdinal FROM local_measurements WHERE activityId=?').get(accepted.acceptance.measurementActivityId)!.tierOrdinal).toBe(1n)
    expect(f.db.prepare('SELECT inputTokens,normalMissTokens,supportStatus FROM foreground_tier_boundaries').get()).toEqual({ inputTokens: 100n, normalMissTokens: null, supportStatus: 'unknown' })
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('detaches exact input and rejects malformed/missing/unsafe readings before a transaction', () => {
    const original = local(1), saved = prepareLocalCallEntry(original)
    Object.assign(original, { inputTokens: 999 }); expect(saved.inputTokens).toBe(100)
    expect(() => prepareLocalCallEntry({ ...saved, cacheRead: -1 })).toThrow('absolute call-entry')
    expect(() => prepareLocalCallEntry({ ...saved, reasoningTokens: Number.MAX_SAFE_INTEGER, visibleOutputTokens: 1 })).toThrow('overflow')
    expect(() => prepareLocalCallEntry({ ...saved, cacheRead: 100, cacheWrite: 1 })).toThrow('exceed')
    expect(() => prepareLocalCallEntry({ ...saved, fakePhase: 'complete' } as AcceptLocalCallEntry)).toThrow('exact call-entry shape')
    expect(() => prepareProviderCallEntry({ dependsOnActivityId: activityId(1), quantities: { ...usage, uncachedInput: Number.MAX_SAFE_INTEGER } })).toThrow('overflow')
    expect(() => prepareProviderCallEntry({ dependsOnActivityId: activityId(1), quantities: { ...usage, cacheWrite: undefined } as unknown as ProviderQuantities })).toThrow('lossless JSON')
    expect(() => prepareProviderCallEntry({ dependsOnActivityId: activityId(1), quantities: { ...usage, output: -0 } })).toThrow('lossless')
  })

  it('rejects a start without end, missing promised cache and damaged measurement parents instead of turning them into unknown', () => {
    const f = fixture(), call = f.fore()
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: call.startActivityId, quantities: usage })).toThrow('actual assistant raw source')
    const source = f.finish(call)
    f.db.prepare('DELETE FROM call_cache_inputs WHERE callStartActivityId=?').run(call.startActivityId)
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('promised pre-pull')
    const g = fixture(), other = g.finish(g.fore()), entry = acceptLocalCallEntry(g.db, local(other.endActivityId))
    g.db.exec('PRAGMA foreign_keys=OFF'); g.db.prepare('DELETE FROM activities WHERE activityId=?').run(entry.acceptance.measurementActivityId)
    expect(() => acceptLocalCallEntry(g.db, local(other.endActivityId))).toThrow('damaged accepted local')
    expect(g.db.prepare('SELECT COUNT(*) n FROM local_prefixes').get()!.n).toBe(1n)
  })

  it('requires every existing complete prefix and never replaces a missing predecessor with empty-group zero', () => {
    const f = fixture(), first = f.finish(f.fore()), one = acceptProviderCallEntry(f.db, { dependsOnActivityId: first.endActivityId, quantities: usage })
    f.db.prepare('DELETE FROM provider_prefixes WHERE entryActivityId=?').run(one.acceptance.measurementActivityId)
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: first.endActivityId, quantities: usage })).toThrow('lost its original prefix')
    const secondCall = f.fore(), second = f.finish(secondCall), before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: second.endActivityId, quantities: usage })).toThrow('predecessor lost its complete')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(secondCall.startActivityId)).toHaveLength(2)
    expect(counts(f)!.providerIncompleteCalls).toBe(1n)
  })

  it('rejects a corrupted accepted prefix and a resurrected pending obligation without repairing either on replay', () => {
    const f = fixture(), call = f.fore(), source = f.finish(call), accepted = acceptLocalCallEntry(f.db, local(source.endActivityId))
    f.db.prepare('DELETE FROM local_prefixes WHERE entryActivityId=?').run(accepted.acceptance.measurementActivityId)
    f.db.prepare(`INSERT INTO local_prefixes VALUES (${Array(14).fill('?').join(',')})`).run(accepted.acceptance.measurementActivityId, call.routeId, 100, 0, 0, 6, ...Array(8).fill(0))
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('prefix contradicts its original predecessor')
    expect(prefixValues(f, 'local', accepted.acceptance.measurementActivityId)[3]).toBe(6n)
    const g = fixture(), otherCall = g.fore(), other = g.finish(otherCall)
    acceptProviderCallEntry(g.db, { dependsOnActivityId: other.endActivityId, quantities: usage })
    g.db.prepare("INSERT INTO pending_call_calculations VALUES (?,'provider')").run(otherCall.startActivityId)
    expect(() => acceptProviderCallEntry(g.db, { dependsOnActivityId: other.endActivityId, quantities: usage })).toThrow('retained an uncompleted calculator')
    expect(g.db.prepare("SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? AND calculator='provider'").get(otherCall.startActivityId)).toBeDefined()
    expect(counts(g)!.providerIncompleteCalls).toBe(0n)
  })

  it('rolls back the new measurement/prefix, incomplete count, pending deletion and quality conversion on a downstream failure', () => {
    const f = fixture(), source = f.finish(f.fore()), before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    f.db.exec("CREATE TRIGGER controlled_quality_failure BEFORE INSERT ON quality_usage_totals WHEN NEW.tierOrdinal IS NOT NULL BEGIN SELECT RAISE(ABORT,'controlled quality failure'); END")
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('controlled quality failure')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM local_prefixes').get()!.n).toBe(0n)
    expect(counts(f)).toEqual({ localIncompleteCalls: 1n, providerIncompleteCalls: 1n })
    expect(f.db.prepare('SELECT * FROM pending_call_calculations').all()).toHaveLength(2)
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    expect(f.db.isTransaction).toBe(false)
  })

  it('fails a missing pending responsibility atomically instead of silently completing it', () => {
    const f = fixture(), call = f.fore(), source = f.finish(call)
    f.db.prepare("DELETE FROM pending_call_calculations WHERE callStartActivityId=? AND calculator='local'").run(call.startActivityId)
    const before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(() => acceptLocalCallEntry(f.db, local(source.endActivityId))).toThrow('pending calculator responsibility')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT COUNT(*) n FROM local_prefixes').get()!.n).toBe(0n)
    expect(counts(f)!.localIncompleteCalls).toBe(1n)
  })

  it('rejects unsafe new cumulative quantities while preserving already accepted immutable prefixes', () => {
    const f = fixture(), first = f.finish(f.fore()), maximum = { uncachedInput: Number.MAX_SAFE_INTEGER, cacheRead: 0, cacheWrite: 0, output: 0 }
    const old = acceptProviderCallEntry(f.db, { dependsOnActivityId: first.endActivityId, quantities: maximum }), second = f.finish(f.fore())
    const before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: second.endActivityId, quantities: { ...maximum, uncachedInput: 1 } })).toThrow('overflow')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(prefixValues(f, 'provider', old.acceptance.measurementActivityId)[0]).toBe(BigInt(Number.MAX_SAFE_INTEGER))
    expect(counts(f)!.providerIncompleteCalls).toBe(1n)
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals WHERE tierOrdinal IS NULL').get()!.unresolvedCalls).toBe(2n)
  })

  it('uses bounded effective-entry index predecessors and prefix PK reads rather than history scans or body materialization', () => {
    const f = fixture(), source = f.finish(f.fore()), prepare = f.db.prepare.bind(f.db), statements: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { statements.push(sql); return prepare(sql) })
    const measured = acceptLocalCallEntry(f.db, local(source.endActivityId)); acceptProviderCallEntry(f.db, { dependsOnActivityId: source.endActivityId, quantities: usage })
    for (const calculator of ['local', 'provider']) {
      const query = statements.find(sql => sql.startsWith(`SELECT activityId FROM ${calculator}_measurements WHERE`) && sql.includes('priceActivityId=? AND tierOrdinal=?') && sql.includes('activityId<?'))!
      const plan = prepare('EXPLAIN QUERY PLAN ' + query).all(source.originalPrice!.activityId, 0, measured.acceptance.measurementActivityId + 10).map(row => row.detail).join('\n')
      expect(plan).toContain(`${calculator}_measurements_valid_entry`); expect(plan).toContain('SEARCH')
      expect(plan).not.toContain('TEMP B-TREE')
      expect(query).toContain('LIMIT 1')
    }
    expect(statements.some(sql => /SUM\(|COUNT\(|GROUP BY/i.test(sql))).toBe(false)
    expect(statements.some(sql => /SELECT\s+(?:\w+\.)?\*.*request_payloads|SELECT.*(?:streamOutcomeJson|assembledResponseJson)/i.test(sql))).toBe(false)
  })
})
