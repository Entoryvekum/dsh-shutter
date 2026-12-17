import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { acceptReplacement, adoptBefore, readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { prepareDecisionTaskSelection, readDecisionTasks } from '../../src/storage/reads/decision-task-reads.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { ApplicationSource, ApplicationTarget } from '../../src/storage/maintenance/maintenance-types.js'
import type { DecisionTaskSelection } from '../../src/storage/reads/decision-task-reads.js'
import { applicationsFixture } from './applications-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'

const fixtures: Awaited<ReturnType<typeof applicationsFixture>>[] = []
async function fixture(options: Parameters<typeof applicationsFixture>[0] = {}) { const f = await applicationsFixture(options); fixtures.push(f); return f }
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
type Fixture = Awaited<ReturnType<typeof fixture>>
const selection = (f: Fixture, patch: Partial<DecisionTaskSelection> = {}): DecisionTaskSelection => ({ rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.session.seq) }, afterStartActivityId: null, limit: 20, openTaskStartActivityIds: [], ...patch })
/** Real public carrier and SQL receipt acceptance. The selected Native readings are controlled
 * counterparts; this is not a checkpoint/driver or model execution test. */
function receive(f: Fixture, source: ApplicationSource, target: ApplicationTarget, last: boolean) {
  const nodes = f.session.surface.nodes, first = nodes.indexOf(SessionSeq(target.receipt?.seq ?? target.original[0]!.seq)), end = nodes.indexOf(SessionSeq(target.receipt?.seq ?? target.original.at(-1)!.seq))
  const seqs = nodes.slice(first, end + 1)
  const message = buildReplacementCarrier({ decisionKey: source.decisionKey, ownerSessionId: f.paths.sessionId, choice: target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: null })
  if (first < 0 || end < first || message.role !== 'system') throw new Error('Selected formal hidden carrier is not on the actual surface')
  const event = f.session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: { op: 'replace', startSeq: seqs[0]!, endSeq: seqs.at(-1)! }, sourceEventSeqs: seqs })
  return acceptReplacement(f.db, { decisionActivityId: source.decisionActivityId, blockNumber: target.choice.blockNumber, event,
    after: last ? { beforeMeasurementActivityId: source.before!.measurement.activityId, rawEnd: rawCut(event.seq + 1), inputTokens: 80, history: { measurementActivityId: source.before!.measurement.foregroundHistoryMeasurementActivityId } } : null }).acceptance
}

describe('loaded original-I decision and actual compression task reads', () => {
  it('returns a real unfinished task at its original context raw anchor without inferring execution or reading large responses', async () => {
    const f = await fixture(), task = f.task(), queries: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const page = readDecisionTasks(f.db, selection(f))
    expect(page.items).toEqual([{ startActivityId: task.started.taskStartActivityId, endActivityId: null, contextMeasurementActivityId: f.accepted.contextMeasurementActivityId,
      anchor: expect.objectContaining({ activityId: f.source.context.dependsOnActivityId, seq: f.session.seq - 1 }), compression: null }])
    expect(page.items[0]).not.toHaveProperty('status'); expect(page.hasMore).toBe(false)
    expect(queries.join('\n')).not.toMatch(/ResponseJson|payloadJson|generationOptionsJson|SELECT controlOverridesJson|quality_usage_totals|price_tiers/)
    expect(queries.some(sql => sql.includes('maintenance_responses'))).toBe(false)
  })

  it('refreshes the same old start through d, actual d<m<a, partial receipt and final after instead of closing it at d', async () => {
    const f = await fixture(), task = f.task(undefined, undefined, undefined, true), input = selection(f), first = readDecisionTasks(f.db, input)
    const completed = f.completeTask(task), refresh = { ...input, afterStartActivityId: first.nextCursor, openTaskStartActivityIds: [task.started.taskStartActivityId] }
    const decision = readDecisionTasks(f.db, refresh)
    expect(decision.items).toEqual([]); expect(decision.refreshed[0]).toMatchObject({ endActivityId: completed.d, compression: { authorizedTargets: 2, receivedTargets: 0, before: null, completion: null } })
    const before = adoptBefore(f.db, f.reading(completed.d)).acceptance
    expect(completed.d).toBeLessThan(before.measurementActivityId); expect(before.measurementActivityId).toBeLessThan(before.adoptionActivityId)
    let pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    receive(f, pending, pending.targets[0]!, false)
    const partial = readDecisionTasks(f.db, refresh)
    expect(partial.refreshed[0]).toMatchObject({ compression: { receivedTargets: 1, before: { measurementActivityId: before.measurementActivityId, adoptionActivityId: before.adoptionActivityId, inputTokens: 299 }, completion: null } })
    pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    const accepted = receive(f, pending, pending.targets[0]!, true), final = readDecisionTasks(f.db, refresh)
    const tail = selection(f,{rawRange:{fromSeq:accepted.raw.seq,toSeq:rawCut(accepted.raw.seq+1)}})
    expect(readDecisionTasks(f.db,tail).items).toEqual(final.refreshed)
    expect(readDecisionTasks(f.db,input).items).toEqual([])
    expect(final.refreshed[0]).toMatchObject({ compression: { authorizedTargets: 2, receivedTargets: 2, before: { inputTokens: 299 }, completion: { receipt: accepted.raw, afterMeasurementActivityId: accepted.afterMeasurementActivityId, inputTokens: 80 } } })
    expect(final.refreshed[0]!.anchor).toEqual(first.items[0]!.anchor)
    expect(final.rawRange).toEqual(input.rawRange); expect(final.acceptedRawEnd).toBeGreaterThan(first.acceptedRawEnd)
    const reader = new DatabaseSync(f.paths.databasePath, { readOnly: true, readBigInts: true })
    try { expect(readDecisionTasks(reader, refresh)).toEqual(final) } finally { reader.close() }
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('keeps a true all-renewal completion without a compression even after later rating and context adoption', async () => {
    const f = await fixture(), d = f.renew(), task = activityId(Number(f.db.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(d)!.resultOfActivityId))
    const input = selection(f), first = readDecisionTasks(f.db, input)
    expect(first.items[0]).toMatchObject({ startActivityId: task, endActivityId: d, compression: null })
    f.measure(400)
    const later = readDecisionTasks(f.db, { ...input, afterStartActivityId: first.nextCursor, openTaskStartActivityIds: [task] })
    expect(later.refreshed[0]).toEqual(first.items[0])
  })

  it('uses start cursors for new tasks sharing an old I, preserves explicit clipping and rejects unrelated refresh IDs', async () => {
    const f = await fixture(), first = f.task(), second = f.task(), input = selection(f, { limit: 1, rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.session.seq + 3) } })
    const one = readDecisionTasks(f.db, input), two = readDecisionTasks(f.db, { ...input, afterStartActivityId: one.nextCursor })
    expect(one.items.map(row => row.startActivityId)).toEqual([first.started.taskStartActivityId]); expect(one.hasMore).toBe(true)
    expect(two.items.map(row => row.startActivityId)).toEqual([second.started.taskStartActivityId]); expect(two.hasMore).toBe(false)
    expect(one.requestedRawRange.toSeq).toBe(f.session.seq + 3); expect(one.rawRange.toSeq).toBe(f.session.seq)
    const empty = readDecisionTasks(f.db, { ...input, rawRange: { fromSeq: rawSeq(f.session.seq + 1), toSeq: rawCut(f.session.seq + 3) } })
    expect(empty.items).toEqual([]); expect(empty.rawRange).toEqual({ fromSeq: f.session.seq, toSeq: f.session.seq })
    expect(() => readDecisionTasks(f.db, { ...input, openTaskStartActivityIds: [first.call.startActivityId] })).toThrow('does not exist')
    expect(() => readDecisionTasks(f.db, { ...input, openTaskStartActivityIds: [activityId(999999)] })).toThrow('does not exist')
    expect(() => readDecisionTasks(f.db, { ...input, rawRange: { fromSeq: rawSeq(f.session.seq), toSeq: rawCut(f.session.seq + 1) }, openTaskStartActivityIds: [first.started.taskStartActivityId] })).toThrow('outside the loaded raw range')
  })

  it('detaches exact input and rejects bad unions and duplicate open IDs before SQL', async () => {
    const f = await fixture(), task = f.task(), input = selection(f, { openTaskStartActivityIds: [task.started.taskStartActivityId] }), fixed = prepareDecisionTaskSelection(input)
    Object.assign(input.rawRange, { toSeq: 0 }); expect(fixed.rawRange.toSeq).toBe(f.session.seq)
    for (const bad of [{ ...fixed, allActivities: true }, { ...fixed, limit: 0 }, { ...fixed, rawRange: { fromSeq: rawSeq(3), toSeq: rawCut(2) } }, { ...fixed, openTaskStartActivityIds: [task.started.taskStartActivityId, task.started.taskStartActivityId] }]) expect(() => prepareDecisionTaskSelection(bad)).toThrow(TypeError)
    expect(f.db.isTransaction).toBe(false)
  })

  it.each(['sample-rating', 'context', 'before', 'completion', 'after', 'receipt-parent'] as const)('fails a promised %s source without silently closing or hiding the row', async broken => {
    const f = await fixture(), completed = f.complete(), adopted = adoptBefore(f.db, f.reading(completed.d)).acceptance
    let pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    receive(f, pending, pending.targets[0]!, false); pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    const final = receive(f, pending, pending.targets[0]!, true), request = selection(f)
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (broken === 'sample-rating') f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=1').run(f.accepted.samples[0]!.ratingActivityId)
    else if (broken === 'context') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.accepted.contextMeasurementActivityId)
    else if (broken === 'before') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(adopted.adoptionActivityId)
    else if (broken === 'completion') f.db.prepare('DELETE FROM compression_completions WHERE activityId=?').run(final.raw.activityId)
    else if (broken === 'after') f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(final.afterMeasurementActivityId!)
    else f.db.prepare('DELETE FROM activities WHERE activityId=?').run(final.raw.activityId)
    let failure: unknown
    try { readDecisionTasks(f.db, request) } catch (cause) { failure = cause }
    expect(failure).toBeInstanceOf(Error); expect((failure as Error).name).toBe('Error'); expect(f.db.isTransaction).toBe(false)
  })

  it('uses the narrow source/task indexes amid unrelated contexts and actual large response/control material', async () => {
    const f = await fixture({ controls: controlOverrides({ tools: [{ name: 'large', description: 'x'.repeat(70000), parameters: { type: 'object' } }] }) }), task = f.task()
    const anchor = f.source.context.dependsOnActivityId, originalSeq = Number(f.db.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(anchor)!.seq)
    for (let index = 0; index < 12; index++) {
      f.ordinary(f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'p', model: 'm' } } }))
      f.task(f.measure().contextMeasurementActivityId)
    }
    const queries: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const page = readDecisionTasks(f.db, selection(f, { rawRange: { fromSeq: rawSeq(originalSeq), toSeq: rawCut(originalSeq + 1) }, limit: 2 }))
    expect(page.items.map(row => row.startActivityId)).toEqual([task.started.taskStartActivityId])
    const contextQuery = queries.find(sql => sql.startsWith('SELECT activityId FROM local_measurements WHERE') && sql.includes('dependsOnActivityId BETWEEN'))!
    const taskQuery = queries.find(sql => sql.startsWith('SELECT startActivityId FROM decision_tasks WHERE'))!
    const receiptQuery = queries.find(sql=>sql.startsWith('SELECT t.startActivityId FROM compression_completions'))!
    const contextPlan = prepare('EXPLAIN QUERY PLAN ' + contextQuery).all(anchor, anchor).map(row => String(row.detail)).join('\n')
    const taskPlan = prepare('EXPLAIN QUERY PLAN ' + taskQuery).all(f.accepted.contextMeasurementActivityId, 0, 3).map(row => String(row.detail)).join('\n')
    const receiptPlan = prepare('EXPLAIN QUERY PLAN '+receiptQuery).all(anchor,anchor,0).map(row=>String(row.detail)).join('\n')
    expect(contextPlan).toContain('USING COVERING INDEX local_measurements_context_source')
    expect(taskPlan).toContain('decision_tasks_context')
    expect(receiptPlan).toMatch(/SEARCH c USING INTEGER PRIMARY KEY/)
    for(const plan of [contextPlan,taskPlan,receiptPlan]) expect(plan).not.toMatch(/SCAN|TEMP B-TREE/)
    expect(queries.join('\n')).not.toMatch(/ResponseJson|payloadJson|controlOverridesJson|quality_usage_totals/)
    expect(prepare('SELECT length(assembledResponseJson) AS n FROM maintenance_responses WHERE endActivityId=?').get(task.end.endActivityId)!.n).toBeGreaterThan(65536n)
  })
})
