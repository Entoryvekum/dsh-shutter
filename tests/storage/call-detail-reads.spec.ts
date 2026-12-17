import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { acceptLocalCallEntry, acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { finishForegroundCall, finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { prepareCallDetailSelection, readCallDetails } from '../../src/storage/reads/call-detail-reads.js'
import { completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'
import type { ActivityId, JsonValue } from '../../src/storage/primitives.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'

const fixtures: Awaited<ReturnType<typeof overviewFixture>>[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const fixture of fixtures.splice(0)) await fixture.close() })
async function fixture() { const value = await overviewFixture(); fixtures.push(value); return value }
const usage = { uncachedInput: 180, cacheRead: 10, cacheWrite: 10, output: 7 }
const local = (end: ActivityId) => ({ dependsOnActivityId: end, inputTokens: 100, reasoningTokens: 2, visibleOutputTokens: 3, cacheRead: 0, cacheWrite: 100 })

describe('addressed actual call/task detail reads', () => {
  it('distinguishes an open call from a real no-pull zero bill without manufacturing measurements or completion stages', async () => {
    const f = await fixture(), start = f.fore(), first = readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]!
    expect(first.end).toBeNull(); expect(first.local).toBeNull(); expect(first.provider).toBeNull(); expect(first.pendingCalculations).toEqual([])
    expect(first.localBill).toEqual({ status: 'unknown', amount: null, knownSubtotal: 0 })
    const end = f.finish(start, 100, false), after = readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]!
    expect(first.end).toBeNull()
    expect(after.end).toEqual({ activityId: end.endActivityId, kind: 'abandoned', pullObserved: false, raw: null })
    expect(after.local).toBeNull(); expect(after.provider).toBeNull(); expect(after.pendingCalculations).toEqual([])
    expect(after.localBill).toEqual({ status: 'known', amount: 0, knownSubtotal: 0 }); expect(after.providerBill).toEqual(after.localBill)
    expect(after.terminal!.value).toEqual({ error: 'cancelled before first next' })
    expect(after.response).toBeNull()
  })

  it('shows original-rule independent input tiers and late provider acceptance without changing a prior returned snapshot', async () => {
    const f = await fixture(), first = f.fore(), end = f.finish(first)
    acceptLocalCallEntry(f.db, local(end.endActivityId))
    const before = readCallDetails(f.db, { kind: 'call', startActivityId: first.startActivityId }).calls[0]!
    expect(before.local!.tierOrdinal).toBe(0); expect(before.localBill.amount).toBe(21.5)
    expect(before.provider).toBeNull(); expect(before.providerBill.status).toBe('unknown'); expect(before.pendingCalculations).toEqual(['provider'])
    const changed = f.fore(f.rule(0.2)); f.finish(changed)
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    const detail = readCallDetails(f.db, { kind: 'call', startActivityId: first.startActivityId }).calls[0]!
    expect(detail.originalPrice.activityId).toBe(first.originalPriceActivityId)
    expect(detail.originalPrice.activityId).not.toBe(changed.originalPriceActivityId)
    expect(detail.provider!.tierOrdinal).toBe(1); expect(detail.provider!.quantities).toEqual(usage)
    expect(detail.providerBill.amount).toBe(190 * 0.1 + 10 * 0.05 + 7 * 0.2)
    expect(detail.localBill.amount).toBe(21.5); expect(detail.pendingCalculations).toEqual([])
    expect(detail.end!.raw).toEqual(end.raw); expect(detail.response).toBeNull(); expect(detail.terminal).toBeNull()
    expect(before.provider).toBeNull(); expect(before.pendingCalculations).toEqual(['provider'])
  })

  it.each([0, 40, 100])('records %i locally reused tokens and charges each remaining input token once', async sharedPrefixTokens => {
    const f = await fixture(), start = f.fore(f.rule(), 100, sharedPrefixTokens), end = f.finish(start)
    acceptLocalCallEntry(f.db, {
      ...local(end.endActivityId),
      cacheRead: sharedPrefixTokens,
      cacheWrite: 100 - sharedPrefixTokens,
    })
    const detail = readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]!
    expect(detail.local).toMatchObject({ cacheRead: sharedPrefixTokens, cacheWrite: 100 - sharedPrefixTokens })
    expect(detail.localBill.amount).toBeCloseTo(sharedPrefixTokens * 0.1 + (100 - sharedPrefixTokens) * 0.2 + 5 * 0.3)
    expect(detail.localBill.amount).toBeCloseTo(21.5 - sharedPrefixTokens * 0.1)
  })

  it('retains known local quantities with NULL send classification while complete provider usage stays independently billable', async () => {
    const f = await fixture(), start = f.fore()
    const end = finishForegroundCall(f.db, { startActivityId: start.startActivityId, source: 'continuous-recovery', inputTokens: 100, pullObserved: null,
      end: { kind: 'abandoned', terminal: { error: 'original participation observation unavailable' } } }).acceptance
    acceptLocalCallEntry(f.db, { ...local(end.endActivityId), reasoningTokens: 0, visibleOutputTokens: 0 })
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    const detail = readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]!
    expect(detail.end!.pullObserved).toBeNull()
    expect(detail.local).toMatchObject({ inputTokens: 100, reasoningTokens: 0, visibleOutputTokens: 0, priceActivityId: start.originalPriceActivityId, tierOrdinal: null })
    expect(detail.localBill.status).toBe('unknown'); expect(detail.providerBill.amount).toBeCloseTo(20.9)
    expect(detail.pendingCalculations).toEqual([])
  })

  it('preserves immutable partial final measurements separately from genuinely pending calculations', async () => {
    const f = await fixture(), start = f.fore(), end = f.finish(start)
    acceptLocalCallEntry(f.db, { ...local(end.endActivityId), reasoningTokens: null })
    acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: null })
    const detail = readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]!
    expect(detail.local).toMatchObject({ inputTokens: 100, visibleOutputTokens: 3, reasoningTokens: null, tierOrdinal: 0 })
    expect(detail.provider).toMatchObject({ quantities: null, tierOrdinal: null })
    expect(detail.localBill.status).toBe('unknown'); expect(detail.providerBill.status).toBe('unknown'); expect(detail.pendingCalculations).toEqual([])
    expect(() => acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })).toThrow('Conflicting')
    expect(readCallDetails(f.db, { kind: 'call', startActivityId: start.startActivityId }).calls[0]).toEqual(detail)
  })

  it('expands only one selected call without traversing its base, while a selected summary task returns its own cold responses, validations and actual audit', async () => {
    const f = await fixture(), failed = f.summary()
    const initialValidation = recordSummaryValidation(f.db, { callEndActivityId: failed.end.endActivityId, diagnostic: { monitoring: { anchors: 0, note: 'retained diagnostic, not a rejection policy' } },
      targets: [{ blockNumber: blockNumber(1), status: 'partial', reason: 'missing required result' }] })
    const call = beginMaintenanceCall(f.db, { taskStartActivityId: failed.task, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: failed.call.startActivityId,
      parts: [{ payload: 'actual repair input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const replay = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'actual reply' },{type:'reasoning',text:'selected body '.repeat(6000)}] }) as unknown as JsonValue
    const end = finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
      response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse:[{type:'text',text:'actual reply'},{type:'reasoning',text:'selected body '.repeat(6000)}], replayMessage: replay, retainedToolCalls: [] } }).acceptance
    const checked = recordSummaryValidation(f.db, { callEndActivityId: end.endActivityId, diagnostic: { sourceDiagnostics: 'monitoring remains readable' }, targets: [{ blockNumber: blockNumber(1), status: 'accepted', reason: null }] })
    const hash = String(f.db.prepare('SELECT hash FROM blocks WHERE number=1').get()!.hash)
    completeSummary(f.db, { batchStartActivityId: failed.task, results: [{ blockNumber: blockNumber(1), acceptedAtValidationActivityId: checked.validationActivityId, reduced: '', minimal: ' \n ', retentionLevel: 0, audit: auditFixture(1, hash, '', ' \n ') }] })
    const prepare = f.db.prepare.bind(f.db), statements: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { statements.push(sql); return prepare(sql) })
    const selected = readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId })
    expect(selected.calls).toHaveLength(1); expect(selected.calls[0]!.baseCallStartActivityId).toBe(failed.call.startActivityId)
    expect(selected.calls[0]!.parts).toEqual([{ payloadId: expect.any(String) }])
    expect(selected.calls[0]!.response!.replayMessage).toEqual(replay)
    expect(statements.filter(sql => sql.startsWith('SELECT streamOutcomeJson,assembledResponseJson'))).toHaveLength(1)
    const task = readCallDetails(f.db, { kind: 'summary-task', taskStartActivityId: failed.task })
    expect(task.calls.map(value => value.startActivityId)).toEqual([failed.call.startActivityId, call.startActivityId])
    expect(task.calls[0]!.validations[0]!.activityId).toBe(initialValidation.validationActivityId)
    expect(task.calls[0]!.validations[0]!.diagnostic).toMatchObject({ monitoring: { anchors: 0 } })
    expect(task.summaryResults).toHaveLength(1); expect(task.summaryResults[0]).toMatchObject({ reduced: '', minimal: ' \n ', retentionLevel: 0 })
    expect(task.calls[0]!.purpose).toBe('summary')
    const query = statements.find(sql => sql.startsWith('SELECT validation.activityId,validation.diagnosticJson'))!
    expect(prepare('EXPLAIN QUERY PLAN ' + query).all(end.endActivityId).map(row => String(row.detail)).join('\n')).toContain('summary_validations_call_end')
    const callQuery = statements.find(sql => sql.startsWith('SELECT startActivityId FROM maintenance_calls WHERE taskStartActivityId='))!
    expect(prepare('EXPLAIN QUERY PLAN ' + callQuery).all(failed.task).map(row => String(row.detail)).join('\n')).toContain('maintenance_calls_task')
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    // Deliberate dictionary damage remains fatal; it is not a new monitoring policy or unknown.
    const address = f.db.prepare('SELECT auditPayloadId FROM summary_results').get()!.auditPayloadId!
    f.db.exec('PRAGMA foreign_keys=OFF'); f.db.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(address)
    f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(address, 'null')
    expect(() => readCallDetails(f.db, { kind: 'summary-task', taskStartActivityId: failed.task })).toThrow('canonical address')
  })

  it('reads selected open input slots/ordered references without traversing a base or materializing referenced response/payload bodies', async () => {
    const f = await fixture(), task = f.summary()
    const first = beginMaintenanceCall(f.db, { taskStartActivityId: task.task, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ payload: 'first input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const replay = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'actual partial reply' },{type:'reasoning',text:'unrequested prior body '.repeat(6000)}] }) as unknown as JsonValue
    const response = finishMaintenanceCall(f.db, { startActivityId: first.startActivityId, endKind: 'complete', pullObserved: true,
      response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse:[{type:'text',text:'actual partial reply'},{type:'reasoning',text:'unrequested prior body '.repeat(6000)}], replayMessage: replay, retainedToolCalls: [] } }).acceptance
    const raw = activityId(Number(f.db.prepare("SELECT activityId FROM raw_events WHERE eventType='system/message' ORDER BY seq LIMIT 1").get()!.activityId))
    const generationOptions = { scalarOverrides: '{"set":{"temperature":0},"omit":[]}' }
    const next = beginMaintenanceCall(f.db, { taskStartActivityId: task.task, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions, baseCallStartActivityId: first.startActivityId,
      parts: [{ sourceEventActivityId: raw }, { responseEndActivityId: response.endActivityId }, { payload: 'repair instruction' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const prepare = f.db.prepare.bind(f.db), sql: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(statement => { sql.push(statement); return prepare(statement) })
    const value = readCallDetails(f.db, { kind: 'call', startActivityId: next.startActivityId }).calls[0]!
    expect(value.generationOptions).toEqual(generationOptions)
    expect(value.baseCallStartActivityId).toBe(first.startActivityId)
    expect(value.parts).toEqual([{ raw: expect.objectContaining({ activityId: raw, eventType: 'system/message' }) }, { replayEndActivityId: response.endActivityId }, { payloadId: expect.any(String) }])
    expect(value.end).toBeNull(); expect(value.response).toBeNull()
    expect(sql.some(statement => statement.includes('SELECT payloadJson') || statement.startsWith('SELECT streamOutcomeJson,assembledResponseJson'))).toBe(false)
  })

  it('does not touch another call body, and rejects noncanonical actual response content only when that call is selected', async () => {
    const f = await fixture(), healthy = f.summary()
    const other = beginMaintenanceCall(f.db, { taskStartActivityId: healthy.task, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ payload: 'other input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const response = finishMaintenanceCall(f.db, { startActivityId: other.startActivityId, endKind: 'error', pullObserved: true, response: { streamOutcome: { error:{code:'PROVIDER',message:'actual failure'} }, assembledResponse: null, replayMessage: null, retainedToolCalls: null } }).acceptance
    // Controlled corruption tests the explicit read boundary, never an accepted normal input.
    f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(response.endActivityId)
    f.db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson,assembledResponseJson) VALUES (?,\'{}\',\'{ }\')').run(response.endActivityId)
    expect(readCallDetails(f.db, { kind: 'call', startActivityId: healthy.call.startActivityId }).calls).toHaveLength(1)
    expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: other.startActivityId })).toThrow('corrupt canonical JSON')
  })

  it.each(['prefix', 'pending', 'response'] as const)('fails damaged selected %s evidence instead of treating it as legal unknown', async damage => {
    const f = await fixture()
    if (damage === 'response') {
      const task = f.summary(); f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(task.end.endActivityId)
      expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: task.call.startActivityId })).toThrow('actual response')
    } else {
      const call = f.fore(), end = f.finish(call)
      if (damage === 'prefix') { const entry = acceptLocalCallEntry(f.db, local(end.endActivityId)); f.db.prepare('DELETE FROM local_prefixes WHERE entryActivityId=?').run(entry.acceptance.measurementActivityId) }
      else f.db.prepare("DELETE FROM pending_call_calculations WHERE callStartActivityId=? AND calculator='provider'").run(call.startActivityId)
      expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId })).toThrow(damage === 'prefix' ? 'original prefix' : 'calculator obligations')
    }
    expect(f.db.isTransaction).toBe(false)
  })

  it('rejects wrong-domain/extraneous selectors and unmanaged targets, and reads the same selected call through a read-only reopened connection', async () => {
    const f = await fixture(), call = f.fore(), end = f.finish(call); acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: usage })
    expect(() => prepareCallDetailSelection({ kind: 'call', startActivityId: call.startActivityId, all: true } as never)).toThrow('exact')
    expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: end.endActivityId })).toThrow('actual call does not exist')
    expect(() => readCallDetails(f.db, { kind: 'summary-task', taskStartActivityId: call.startActivityId })).toThrow('summary task does not exist')
    const expected = readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId }), reader = new DatabaseSync(f.paths.databasePath, { readOnly: true, readBigInts: true })
    try { expect(readCallDetails(reader, { kind: 'call', startActivityId: call.startActivityId })).toEqual(expected) } finally { reader.close() }
    f.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM enrollments')
    expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: activityId(999999) })).toThrow('not managed')
  })
})
