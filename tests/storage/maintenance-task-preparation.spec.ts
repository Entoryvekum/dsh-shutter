import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { beginDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { prepareMaintenanceTaskPreparation, readMaintenanceTaskPreparation } from '../../src/storage/maintenance/maintenance-task-preparation.js'
import { readMaintenanceTaskSource } from '../../src/storage/maintenance/task-sources.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'
import { decisionTaskFixture } from './decision-task-fixture.js'
import { applicationsFixture } from './applications-fixture.js'

const fixtures: { close(): Promise<void> }[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
async function summaryFixture() { const f = await overviewFixture(); fixtures.push(f); return f }
async function decisionFixture() { const f = await applicationsFixture(); fixtures.push(f); return f }

describe('original pre-model maintenance execution sources', () => {
  it('keeps null original members after their true start at the original seal cut despite later headers and summary completion', async () => {
    const f = await summaryFixture(); f.sealed(1)
    let emptySeq: number | undefined
    const seal = f.sealed(2, () => {
      const original = f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
      f.ordinary(original); emptySeq = original.seq
    })
    if (emptySeq === undefined) throw new Error('The real start did not admit its null member')
    f.ordinary(f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'changed', model: 'after-seal' } } }))
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    const batch = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: fixed.basisActivityId, instruction: 'original instruction', blockNumbers: [blockNumber(2)] })!
    const original = readMaintenanceTaskPreparation(f.db, { taskStartActivityId: batch.batchStartActivityId })
    expect(original.purpose).toBe('summary'); expect(original.rawEnd).toBeLessThan(f.session.seq)
    expect(original.targets[0]!.original[0]!.seq).toBe(original.targets[0]!.startRaw.seq)
    expect(original.targets[0]!.startRaw.seq).toBeLessThan(emptySeq)
    expect(original.targets[0]!.original.map(ref => ref.seq)).toContain(emptySeq)
    expect(original.targets[0]!.endRaw.seq + 1).toBe(original.rawEnd)
    const other = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: fixed.basisActivityId, instruction: 'independent accepted task', blockNumbers: [blockNumber(2)] })!
    const call = beginMaintenanceCall(f.db, { taskStartActivityId: other.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null, parts: [{ payload: 'actual independent input' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
    const end = finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true, response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'actual accepted records' }], replayMessage: null, retainedToolCalls: null } }).acceptance
    const validation = recordSummaryValidation(f.db, { callEndActivityId: end.endActivityId, diagnostic: null, targets: [{ blockNumber: blockNumber(2), status: 'accepted', reason: null }] })
    completeSummary(f.db, { batchStartActivityId: other.batchStartActivityId, results: [{ blockNumber: blockNumber(2), reduced: 'reduced', minimal: 'minimal', retentionLevel: 0, acceptedAtValidationActivityId: validation.validationActivityId, audit: auditFixture(2, original.targets[0]!.hash) }] })
    expect(readMaintenanceTaskPreparation(f.db, { taskStartActivityId: batch.batchStartActivityId })).toEqual(original)
    expect(() => readMaintenanceTaskPreparation(f.db, { taskStartActivityId: other.batchStartActivityId })).toThrow('Completed maintenance task')
    // Internal cold graph semantics deliberately still accept the real completed task.
    expect(transaction(f.db, false, () => readMaintenanceTaskSource(f.db, other.batchStartActivityId))).toMatchObject({ purpose: 'summary', rawEnd: original.rawEnd, endActivityId: expect.any(Number) })
  })

  it('locates the open block and latest user block at the decision cut, even after later input', async () => {
    const f = await decisionTaskFixture({ protectLast: true })
    fixtures.push(f)
    const task = beginDecisionTask(f.db, { ...f.input, targets: f.input.targets.slice(0, 1) })
    f.user('later input in block 3')
    const source = readMaintenanceTaskPreparation(f.db, { taskStartActivityId: task.taskStartActivityId })
    expect(source).toMatchObject({ purpose: 'decision', openBlock: 3, latestUserBlock: 2 })
    expect(source.targets.map(target => target.blockNumber)).toEqual([1])
  })

  it('returns original mI/history/frozen prepared samples before any decision call and ignores later current rating/context', async () => {
    const f = await decisionFixture(), before = f.db.prepare('SELECT COUNT(*) AS n FROM maintenance_calls').get()!.n
    const task = beginDecisionTask(f.db, f.input), source = readMaintenanceTaskPreparation(f.db, { taskStartActivityId: task.taskStartActivityId })
    if (source.purpose !== 'decision') throw new Error('Expected real original decision source')
    expect(source.context).toMatchObject({ activityId: f.accepted.contextMeasurementActivityId, inputTokens: 300 })
    expect(source.history.activityId).toBe(task.foregroundHistoryMeasurementActivityId)
    expect(source.context.foregroundHistoryMeasurementActivityId).toBe(source.history.activityId)
    expect(source.history.reading.tokens).toBe(f.source.history.reading.tokens)
    expect(source.schedulingRoute).toMatchObject({ provider: 'p', model: 'm' }); expect(source.force).toBe(false)
    expect(source.targets.map(target => target.sample.activityId)).toEqual(f.input.targets.map(target => target.measurementActivityId))
    expect(source.targets[0]!.sample.activityId).toBeGreaterThan(source.basisActivityId) // lawful late initial-summary hypothesis
    expect(source.targets[0]!.sample.sourceRepresentation).toBe('raw')
    expect(source.targets[0]!.summary).toMatchObject({ reducedPayloadId: expect.any(String), minimalPayloadId: expect.any(String) })
    expect(source.targets[0]!.rating).toEqual({ activityId: source.targets[0]!.sample.ratingActivityId, retentionLevel: 0,
      foregroundHistoryMeasurementActivityId: f.seals.at(-1)!.foregroundHistoryMeasurementActivityId, ratedAtTokens: 10000 })
    expect(source.targets[0]!.rating.ratedAtTokens).not.toBe(source.history.reading.tokens)
    expect(source.targets[0]!.rating.activityId).toBeGreaterThan(source.basisActivityId) // lawful initial-summary hypothesis, not a future renewal
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM maintenance_calls').get()!.n).toBe(before)
    expect(source).not.toHaveProperty('callEndActivityId'); expect(source).not.toHaveProperty('controls')
    const renewed=f.renew(); f.measure()
    expect(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=1').get()!.currentRatingActivityId).toBe(BigInt(renewed))
    expect(source.targets[0]!.rating.activityId).not.toBe(renewed)
    expect(readMaintenanceTaskPreparation(f.db, { taskStartActivityId: task.taskStartActivityId })).toEqual(source)
  })

  it.each(['rating-row','rating-clock','rating-raw','late-renewal'] as const)('hard-fails its original %s instead of borrowing current or task history',async broken=>{
    const f=await decisionFixture(),task=beginDecisionTask(f.db,f.input),source=readMaintenanceTaskPreparation(f.db,{taskStartActivityId:task.taskStartActivityId})
    if(source.purpose!=='decision') throw new Error('Actual decision preparation union')
    const original=source.targets[0]!,renewal=broken==='late-renewal' ? f.renew() : null
    f.db.exec('PRAGMA foreign_keys=OFF')
    if(broken==='rating-row') f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=?').run(original.rating.activityId,original.blockNumber)
    else if(broken==='rating-clock') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(original.rating.foregroundHistoryMeasurementActivityId)
    else if(broken==='rating-raw') f.db.prepare('DELETE FROM raw_events WHERE activityId=(SELECT dependsOnActivityId FROM foreground_history_measurements WHERE activityId=?)').run(original.rating.foregroundHistoryMeasurementActivityId)
    else {
      // Explicit damaged immutable sample: a later real renewal is not the legal late
      // initial-summary hypothesis. Never weaken the normal writer's one-fill/CHECK rules.
      const row=f.db.prepare('SELECT * FROM block_measurements WHERE activityId=?').get(original.sample.activityId)!
      f.db.exec('PRAGMA ignore_check_constraints=ON')
      f.db.prepare('DELETE FROM block_measurements WHERE activityId=?').run(original.sample.activityId)
      f.db.prepare('INSERT INTO block_measurements VALUES (?,?,?,?,?,?,?,?,?)').run(row.activityId!,row.blockNumber!,row.contextMeasurementActivityId!,renewal!,row.rawContextTokens!,row.reducedContextTokens!,row.minimalContextTokens!,row.hiddenContextTokens!,row.prefixContextTokens!)
    }
    let failure:unknown
    try {readMaintenanceTaskPreparation(f.db,{taskStartActivityId:task.taskStartActivityId})}catch(cause){failure=cause}
    expect(failure).toBeInstanceOf(Error);expect((failure as Error).name).toBe('Error');expect(f.db.isTransaction).toBe(false)
  })

  it('detaches exact selectors, rejects completed/missing tasks without assigning execution, and reads no response/control/payload body', async () => {
    const f = await decisionFixture(), task = beginDecisionTask(f.db, f.input), original = { taskStartActivityId: task.taskStartActivityId }, fixed = prepareMaintenanceTaskPreparation(original)
    original.taskStartActivityId = activityId(999999); expect(fixed.taskStartActivityId).toBe(task.taskStartActivityId)
    const postModelImpostor = { ...fixed, callEndActivityId: task.taskStartActivityId }
    expect(() => prepareMaintenanceTaskPreparation(postModelImpostor)).toThrow('exact task identity')
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    readMaintenanceTaskPreparation(f.db, fixed)
    expect(queries.join('\n')).not.toMatch(/payloadJson|ResponseJson|SELECT controlOverridesJson|currentRatingActivityId|quality_usage_totals|price_tiers/)
    expect(() => readMaintenanceTaskPreparation(f.db, original)).toThrow('does not exist')
    vi.restoreAllMocks()
    const d = f.renew(), completed = activityId(Number(f.db.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(d)!.resultOfActivityId))
    expect(() => readMaintenanceTaskPreparation(f.db, { taskStartActivityId: completed })).toThrow('Completed maintenance task')
    expect(transaction(f.db, false, () => readMaintenanceTaskSource(f.db, completed)).endActivityId).toBe(d)
    expect(f.db.isTransaction).toBe(false)
  })

  it.each(['task-parent', 'sample-parent', 'summary-payload', 'route', 'history', 'original-member'] as const)('hard-fails a promised %s source instead of substituting current or empty input', async broken => {
    const f = await decisionFixture(), task = beginDecisionTask(f.db, f.input)
    const source = readMaintenanceTaskPreparation(f.db, { taskStartActivityId: task.taskStartActivityId })
    if (source.purpose !== 'decision') throw new Error('Expected original decision source')
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (broken === 'task-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(task.taskStartActivityId)
    else if (broken === 'sample-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(source.targets[0]!.sample.activityId)
    else if (broken === 'summary-payload') f.db.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(source.targets[0]!.summary.minimalPayloadId)
    else if (broken === 'route') f.db.prepare('DELETE FROM routes WHERE routeId=?').run(source.schedulingRoute.routeId)
    else if (broken === 'history') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(source.history.activityId)
    else f.db.prepare('DELETE FROM raw_events WHERE seq=?').run(source.targets[0]!.original[1]!.seq)
    let failure: unknown
    try { readMaintenanceTaskPreparation(f.db, { taskStartActivityId: task.taskStartActivityId }) } catch (cause) { failure = cause }
    expect(failure).toBeInstanceOf(Error); expect((failure as Error).name).toBe('Error'); expect(f.db.isTransaction).toBe(false)
  })
})
