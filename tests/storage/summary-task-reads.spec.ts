import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { prepareSummaryTaskSelection, readSummaryTasks } from '../../src/storage/reads/summary-task-reads.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { SummaryBatchStart } from '../../src/storage/maintenance/maintenance-types.js'
import type { SummaryTaskSelection } from '../../src/storage/reads/summary-task-reads.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'

const fixtures: Awaited<ReturnType<typeof overviewFixture>>[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const fixture of fixtures.splice(0)) await fixture.close() })
async function fixture() { const value = await overviewFixture(); fixtures.push(value); return value }
type Fixture = Awaited<ReturnType<typeof fixture>>
function selection(f: Fixture, patch: Partial<SummaryTaskSelection> = {}): SummaryTaskSelection {
  return { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.session.seq) }, afterStartActivityId: null, limit: 20, openTaskStartActivityIds: [], ...patch }
}
function begin(f: Fixture, seal: ReturnType<Fixture['sealed']>, numbers = [1]) {
  const view = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
  const batch = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: view.basisActivityId, instruction: 'original source instruction', blockNumbers: numbers.map(blockNumber) })
  if (batch === null) throw new Error('Fresh read fixture unexpectedly reused completed results')
  return batch
}
function response(f: Fixture, batch: SummaryBatchStart, success: boolean) {
  const call = beginMaintenanceCall(f.db, { taskStartActivityId: batch.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null,
    parts: [{ payload: 'actual selected input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
  return finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: success ? 'complete' : 'error', pullObserved: true,
    response: { streamOutcome: success ? { finish: { kind: 'stop' } } : { error:{code:'PROVIDER',message:'actual failed invocation'} }, assembledResponse:[{type:'text',text:'large actual response '.repeat(4096)}], replayMessage: null, retainedToolCalls: null } }).acceptance
}
function complete(f: Fixture, batch: SummaryBatchStart) {
  const end = response(f, batch, true), validation = recordSummaryValidation(f.db, { callEndActivityId: end.endActivityId, diagnostic: { retained: 'large diagnostic '.repeat(4096) },
    targets: batch.blockNumbers.map(number => ({ blockNumber: number, status: 'accepted', reason: null })) })
  return completeSummary(f.db, { batchStartActivityId: batch.batchStartActivityId, results: batch.blockNumbers.map(number => {
    const hash = String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(number)!.hash)
    return { blockNumber: number, reduced: 'Evidence', minimal: 'Memory', retentionLevel: 0, acceptedAtValidationActivityId: validation.validationActivityId, audit: auditFixture(number, hash, 'Evidence', 'Memory') }
  }) }).acceptance
}

describe('loaded-range summary task reads', () => {
  it('places a late summary at the concurrent foreground settlement without moving its source or delaying acceptance', async () => {
    const f = await fixture(), batch = begin(f, f.sealed())
    const original = selection(f), source = readSummaryTasks(f.db,original).items[0]!.anchor
    f.sealed(2)
    const call = f.fore(), result = complete(f,batch)
    const pending = readSummaryTasks(f.db, selection(f)).items[0]!
    expect(pending.endActivityId).toBe(result.completionActivityId)
    expect(pending.awaitingForeground).toBe(true)
    const waiting = selection(f,{rawRange:{fromSeq:rawSeq(f.session.seq-1),toSeq:rawCut(f.session.seq)}})
    expect(readSummaryTasks(f.db,waiting).items).toEqual([pending])
    f.finish(call)
    expect(readSummaryTasks(f.db,waiting).items).toEqual([])
    expect(readSummaryTasks(f.db,{...waiting,openTaskStartActivityIds:[pending.startActivityId]}).refreshed[0]?.awaitingForeground).toBe(false)
    const tail = selection(f,{rawRange:{fromSeq:rawSeq(f.session.seq-1),toSeq:rawCut(f.session.seq)}})
    const latest = readSummaryTasks(f.db,tail).items
    expect(latest).toHaveLength(1)
    expect(latest[0]).toMatchObject({anchor:source,awaitingForeground:false,displayAnchor:{seq:f.session.seq-1,eventType:'assistant/attempt'},blockNumbers:[1]})
    expect(readSummaryTasks(f.db,original).items).toEqual([])
    f.sealed(3)
    expect(readSummaryTasks(f.db,tail).items).toEqual(latest)
  })
  it('returns real task starts and frozen original raw anchors, never manufacturing running state or reading input/response bodies', async () => {
    const f = await fixture(), seal = f.sealed(), batch = begin(f, seal), failed = response(f, batch, false)
    const statements: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { statements.push(sql); return prepare(sql) })
    const page = readSummaryTasks(f.db, selection(f))
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ startActivityId: batch.batchStartActivityId, endActivityId: null, sourceEndActivityId: seal.sealActivityId, basisActivityId: batch.basisActivityId, blockNumbers: [1] })
    expect(page.items[0]!.anchor.seq).toBe(f.session.seq - 1)
    expect(page.items[0]!.anchor.activityId).not.toBe(seal.sealActivityId)
    expect(page.items[0]).not.toHaveProperty('status')
    expect(page.nextCursor).toBe(batch.batchStartActivityId); expect(page.hasMore).toBe(false)
    expect(statements.some(sql => /Json|payloadJson|SELECT \*/.test(sql))).toBe(false)
    expect(statements.some(sql => sql.includes('maintenance_responses'))).toBe(false)
    expect(failed.endActivityId).toBeGreaterThan(page.items[0]!.startActivityId)
  })

  it('refreshes a previously returned open task to a late real completion even when there are no newer starts', async () => {
    const f = await fixture(), batch = begin(f, f.sealed()), input = selection(f), first = readSummaryTasks(f.db, input)
    const accepted = complete(f, batch), later = readSummaryTasks(f.db, { ...input, afterStartActivityId: first.nextCursor, openTaskStartActivityIds: [batch.batchStartActivityId] })
    expect(first.items[0]!.endActivityId).toBeNull()
    expect(later.items).toEqual([]); expect(later.refreshed).toHaveLength(1)
    expect(later.refreshed[0]!.endActivityId).toBe(accepted.completionActivityId)
    expect(later.nextCursor).toBe(first.nextCursor)
    expect(later.refreshed[0]!.anchor).toEqual(first.items[0]!.anchor)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('finds a newly started old-source retry after the cursor has passed a later-source task', async () => {
    const f = await fixture(), one = begin(f, f.sealed(1)); response(f, one, false)
    const two = begin(f, f.sealed(2), [2]); response(f, two, false)
    const initial = readSummaryTasks(f.db, selection(f))
    expect(initial.items.map(task => task.startActivityId)).toEqual([one.batchStartActivityId, two.batchStartActivityId])
    const retry = beginSummaryBatch(f.db, { kind: 'retry', retryOfBatchStartActivityId: one.batchStartActivityId })!
    const page = readSummaryTasks(f.db, selection(f, { afterStartActivityId: initial.nextCursor, openTaskStartActivityIds: [one.batchStartActivityId, two.batchStartActivityId] }))
    expect(page.items.map(task => task.startActivityId)).toEqual([retry.batchStartActivityId])
    expect(page.items[0]!.sourceEndActivityId).toBe(one.sourceEndActivityId)
    expect(page.items[0]!.anchor.seq).toBeLessThan(initial.items[1]!.anchor.seq)
    expect(page.refreshed.map(task => task.startActivityId)).toEqual([one.batchStartActivityId, two.batchStartActivityId])
  })

  it('retains the original last-source anchor when a retry has only an earlier remaining target', async () => {
    const f = await fixture(); f.sealed(1)
    const second = f.sealed(2), original = begin(f, second, [1, 2]); response(f, original, false)
    const independent = begin(f, second, [2]); complete(f, independent)
    const retry = beginSummaryBatch(f.db, { kind: 'retry', retryOfBatchStartActivityId: original.batchStartActivityId })!
    const page = readSummaryTasks(f.db, selection(f, { afterStartActivityId: independent.batchStartActivityId }))
    expect(retry.blockNumbers).toEqual([1]); expect(page.items).toHaveLength(1)
    expect(page.items[0]!.blockNumbers).toEqual([1]); expect(page.items[0]!.sourceEndActivityId).toBe(second.sealActivityId)
    expect(page.items[0]!.anchor.seq).toBe(f.session.seq - 1)
  })

  it('paginates by actual summary starts within independent loaded ranges without introducing a global activity page', async () => {
    const f = await fixture(), firstSeal = f.sealed(1), one = begin(f, firstSeal); response(f, one, false)
    const two = begin(f, f.sealed(2), [2]); response(f, two, false)
    const retry = beginSummaryBatch(f.db, { kind: 'retry', retryOfBatchStartActivityId: one.batchStartActivityId })!
    const input = selection(f, { limit: 1 }), first = readSummaryTasks(f.db, input), second = readSummaryTasks(f.db, { ...input, afterStartActivityId: first.nextCursor }), third = readSummaryTasks(f.db, { ...input, afterStartActivityId: second.nextCursor })
    expect([first, second, third].map(page => page.items[0]!.startActivityId)).toEqual([one.batchStartActivityId, two.batchStartActivityId, retry.batchStartActivityId])
    expect([first, second, third].map(page => page.hasMore)).toEqual([true, true, false])
    const earlier = selection(f, { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(first.items[0]!.anchor.seq + 1) } })
    expect(readSummaryTasks(f.db, earlier).items.map(task => task.startActivityId)).toEqual([one.batchStartActivityId, retry.batchStartActivityId])
    const later = selection(f, { rawRange: { fromSeq: second.items[0]!.anchor.seq, toSeq: rawCut(f.session.seq) } })
    expect(readSummaryTasks(f.db, later).items.map(task => task.startActivityId)).toEqual([two.batchStartActivityId])
    expect(() => readSummaryTasks(f.db, { ...later, openTaskStartActivityIds: [one.batchStartActivityId] })).toThrow('outside the loaded raw range')
  })

  it('fixes exact input, rejects duplicate/wrong-domain/unavailable selections, and never repairs them into empty pages', async () => {
    const f = await fixture(), task = begin(f, f.sealed()), original = selection(f, { openTaskStartActivityIds: [task.batchStartActivityId] }), fixed = prepareSummaryTaskSelection(original)
    Object.assign(original.rawRange, { toSeq: 0 }); expect(fixed.rawRange.toSeq).toBe(f.session.seq)
    expect(() => prepareSummaryTaskSelection({ ...fixed, openTaskStartActivityIds: [task.batchStartActivityId, task.batchStartActivityId] })).toThrow('repeats')
    expect(() => prepareSummaryTaskSelection({ ...fixed, rawRange: { fromSeq: rawSeq(10), toSeq: rawCut(2) } })).toThrow('reversed')
    expect(() => prepareSummaryTaskSelection({ ...fixed, limit: 0 })).toThrow('limit')
    expect(() => prepareSummaryTaskSelection({ ...fixed, limit: 1, allActivities: true } as SummaryTaskSelection)).toThrow('shape')
    const future = readSummaryTasks(f.db, { ...fixed, rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.session.seq + 1) } })
    expect(future.requestedRawRange.toSeq).toBe(f.session.seq + 1)
    expect(future.rawRange.toSeq).toBe(f.session.seq); expect(future.acceptedRawEnd).toBe(f.session.seq)
    const foreground = f.fore()
    expect(() => readSummaryTasks(f.db, { ...fixed, openTaskStartActivityIds: [foreground.startActivityId] })).toThrow('summary task does not exist')
    expect(() => readSummaryTasks(f.db, { ...fixed, openTaskStartActivityIds: [activityId(999999)] })).toThrow('summary task does not exist')
    expect(f.db.isTransaction).toBe(false)
  })

  it('returns the explicit SQL intersection for displayed future closers, future-only and empty loaded windows without writing intake', async () => {
    const f = await fixture(), task = begin(f, f.sealed()), R = f.session.seq
    const before = f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n
    for (const requested of [{fromSeq:rawSeq(0),toSeq:rawCut(R+2)}, {fromSeq:rawSeq(R+1),toSeq:rawCut(R+3)},
      {fromSeq:rawSeq(R+2),toSeq:rawCut(R+2)}, {fromSeq:rawSeq(1),toSeq:rawCut(1)}]) {
      const page = readSummaryTasks(f.db, selection(f, {rawRange:requested}))
      expect(page.requestedRawRange).toEqual(requested)
      expect(page.acceptedRawEnd).toBe(R)
      expect(page.rawRange).toEqual({fromSeq:Math.min(requested.fromSeq,R),toSeq:Math.min(requested.toSeq,R)})
      expect(page.items.map(item=>item.startActivityId)).toEqual(requested.fromSeq===0 ? [task.batchStartActivityId] : [])
    }
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT MAX(seq) AS seq FROM raw_events').get()!.seq).toBe(BigInt(R-1))
    expect(f.db.isTransaction).toBe(false)
  })

  it('keeps the original requested window while SQL intake advances and new starts enter its previously clipped suffix', async () => {
    const f = await fixture(), task = begin(f, f.sealed()), original = selection(f, {rawRange:{fromSeq:rawSeq(0),toSeq:rawCut(f.session.seq+100)}})
    const first = readSummaryTasks(f.db, original), later = begin(f, f.sealed(2), [2])
    const page = readSummaryTasks(f.db, {...original,afterStartActivityId:first.nextCursor,openTaskStartActivityIds:[task.batchStartActivityId]})
    expect(page.requestedRawRange).toEqual(first.requestedRawRange)
    expect(page.acceptedRawEnd).toBeGreaterThan(first.acceptedRawEnd)
    expect(page.rawRange.toSeq).toBe(f.session.seq)
    expect(page.items.map(item=>item.startActivityId)).toEqual([later.batchStartActivityId])
    expect(page.refreshed.map(item=>item.startActivityId)).toEqual([task.batchStartActivityId])
  })

  it('fails a damaged actual raw tail instead of using the displayed range as intake proof', async () => {
    const f=await fixture();begin(f,f.sealed())
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM activities WHERE activityId=(SELECT activityId FROM raw_events ORDER BY seq DESC LIMIT 1)').run()
    expect(()=>readSummaryTasks(f.db,selection(f))).toThrow('Invalid persisted raw identity')
    expect(f.db.isTransaction).toBe(false)
  })

  it('fails missing completion/actual parent facts and an unpublished target without returning healthy empty state', async () => {
    const f = await fixture(), task = begin(f, f.sealed()), completeTask = complete(f, task)
    f.db.exec('PRAGMA foreign_keys=OFF'); f.db.prepare('DELETE FROM summary_results WHERE completionActivityId=?').run(completeTask.completionActivityId)
    expect(() => readSummaryTasks(f.db, selection(f))).toThrow('complete accepted results')
    const g = await fixture(), open = begin(g, g.sealed())
    g.db.exec('PRAGMA foreign_keys=OFF'); g.db.prepare('DELETE FROM activities WHERE activityId=?').run(open.batchStartActivityId)
    expect(() => readSummaryTasks(g.db, selection(g))).toThrow('actual fixed source')
    const h = await fixture(); h.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM enrollments')
    expect(() => readSummaryTasks(h.db, selection(h))).toThrow('not managed')
  })

  it('uses the actual raw-range and source/start indexes amid unrelated task sources, and reopens read-only without body scans', async () => {
    const f = await fixture(), oldSeal = f.sealed(1)
    for (let index = 0; index < 32; index++) begin(f, oldSeal)
    const current = begin(f, f.sealed(2), [2]), input = selection(f, { rawRange: { fromSeq: rawSeq(f.session.seq - 1), toSeq: rawCut(f.session.seq) }, limit: 2 })
    const prepare = f.db.prepare.bind(f.db), sql: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(statement => { sql.push(statement); return prepare(statement) })
    const page = readSummaryTasks(f.db, input)
    expect(page.items.map(task => task.startActivityId)).toEqual([current.batchStartActivityId])
    const query = sql.find(statement => statement.startsWith('SELECT startActivityId FROM summary_batches INDEXED'))!
    const plan = prepare('EXPLAIN QUERY PLAN ' + query).all(current.sourceEndActivityId, 0, 3).map(row => String(row.detail)).join('\n')
    expect(plan).toContain('SEARCH summary_batches USING INDEX summary_batches_source_end'); expect(plan).not.toContain('TEMP B-TREE')
    const range = sql.find(statement => statement.startsWith('SELECT sealActivityId FROM blocks WHERE'))!
    expect(prepare('EXPLAIN QUERY PLAN ' + range).all(input.rawRange.fromSeq, input.rawRange.toSeq).map(row => String(row.detail)).join('\n')).toMatch(/SEARCH blocks .*endTagSeq/)
    const completeQuery = sql.find(statement => statement.includes('FROM summary_batches WHERE endActivityId BETWEEN'))!
    const endPlan = prepare('EXPLAIN QUERY PLAN '+completeQuery).all(1,20,0).map(row=>String(row.detail)).join('\n')
    expect(endPlan).toMatch(/SEARCH summary_batches .*endActivityId/)
    expect(endPlan).not.toMatch(/SCAN|TEMP B-TREE/)
    expect(sql.some(statement => /payloadJson|ResponseJson|diagnosticJson|generationOptionsJson|COUNT\(|GROUP BY|SUM\(/.test(statement))).toBe(false)
    const reader = new DatabaseSync(f.paths.databasePath, { readOnly: true, readBigInts: true })
    try { expect(readSummaryTasks(reader, input)).toEqual(page) } finally { reader.close() }
  })
})
