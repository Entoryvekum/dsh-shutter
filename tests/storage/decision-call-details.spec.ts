import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { acceptReplacement, adoptBefore, readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { readCallDetails, prepareCallDetailSelection } from '../../src/storage/reads/call-detail-reads.js'
import { captureDecisionEconomics, completeDecision } from '../../src/storage/maintenance/decisions.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { ApplicationSource, ApplicationTarget, CompleteDecision } from '../../src/storage/maintenance/maintenance-types.js'
import { applicationsFixture } from './applications-fixture.js'
import { overviewFixture } from './overview-fixture.js'
import { createBlockStart } from '../../src/source/block-tag.js'
import { controlOverrides } from './control-overrides-fixture.js'

const fixtures: { close(): Promise<void> }[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
async function fixture(options: Parameters<typeof applicationsFixture>[0] = {}) { const f = await applicationsFixture(options); fixtures.push(f); return f }
const selection = (id: ReturnType<typeof activityId>) => ({ kind: 'decision-task' as const, taskStartActivityId: id })
function finishDecision(f: Awaited<ReturnType<typeof fixture>>, task: ReturnType<typeof f.task>, c = 0) {
  const source = captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] })
  const reference = source.tier.previewSource?.reference, hash = (value: number) => Buffer.alloc(32, value).toString('base64url')
  const input: CompleteDecision = { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, lowerTolerance: 0.1,
    plan: { inputTokens: source.task.context.inputTokens, planTokens: 50, rewritePosition: 10, inputHash: hash(1), planHash: hash(2), coverage: task.choices.map((choice, index) => ({ id: String(choice.blockNumber), ranges: [{ start: 20 + index * 50, end: 40 + index * 50 }], start: 20 + index * 50, end: 40 + index * 50 })) },
    economics: { basisActivityId: source.basisActivityId, liveReferences: [], routes: source.cache.routes.map(route => ({ routeId: route.routeId, comparisons: route.alternatives.map(alternative => ({ source: alternative.source,
      referenceInputHash: alternative.source.kind === 'call' ? hash(route.routeId + 2) : null, sharedPrefixTokens: alternative.source.kind === 'none' ? 0 : alternative.source.kind === 'unassociated' ? null : c })) })),
      preview: source.tier.previewSource === null ? null : reference?.kind === 'no-prior' ? { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
        : reference?.kind === 'unknown' || reference?.inputTokens === null ? { status: 'unknown', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
          : { status: 'known', referenceInputHash: hash(9), referenceInputTokens: reference!.inputTokens, normalMissTokens: source.task.context.inputTokens - reference!.inputTokens! } } }
  return { input, result: completeDecision(f.db, input) }
}

/** Actual public carrier/SQL receipt with controlled Native after readings. This is not a
 * model/checkpoint/driver execution; the historical source transaction is real. */
function receive(f: Awaited<ReturnType<typeof fixture>>, source: ApplicationSource, target: ApplicationTarget, last: boolean) {
  const nodes = f.session.surface.nodes, from = nodes.indexOf(SessionSeq(target.receipt?.seq ?? target.original[0]!.seq)), to = nodes.indexOf(SessionSeq(target.receipt?.seq ?? target.original.at(-1)!.seq)), seqs = nodes.slice(from, to + 1)
  const message = buildReplacementCarrier({ decisionKey: source.decisionKey, ownerSessionId: f.paths.sessionId, choice: target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: target.choice.targetRepresentation === 'hidden' ? null : target.choice.targetRepresentation })
  if (from < 0 || to < from) throw new Error('Formal actual carrier source')
  const append = { surfaceOp: { op: 'replace' as const, startSeq: seqs[0]!, endSeq: seqs.at(-1)! }, sourceEventSeqs: seqs }
  const event = message.role === 'system' ? f.session.append('system/message', { turn: 1, step: 1, message }, append) : f.session.append('user/message', message, append)
  return acceptReplacement(f.db, { decisionActivityId: source.decisionActivityId, blockNumber: target.choice.blockNumber, event,
    after: last ? { beforeMeasurementActivityId: source.before!.measurement.activityId, rawEnd: rawCut(event.seq + 1), inputTokens: 80, history: { measurementActivityId: source.before!.measurement.foregroundHistoryMeasurementActivityId } } : null }).acceptance
}

describe('addressed historical decision/task details', () => {
  it('separates summary and decision sources and never infers a running/completed decision from a call', async () => {
    const f = await fixture(), open = f.task(), id = open.started.taskStartActivityId, count = f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n
    const summary = readCallDetails(f.db, { kind: 'summary-task', taskStartActivityId: activityId(Number(f.db.prepare("SELECT startActivityId FROM summary_batches LIMIT 1").get()!.startActivityId)) })
    expect(summary.task).toMatchObject({ kind: 'summary', source: { endActivityId: expect.any(Number) } }); expect(summary.decision).toBeNull(); expect(summary.summaryResults).toHaveLength(2)
    const detail = readCallDetails(f.db, selection(id))
    expect(detail.task).toMatchObject({ kind: 'decision', source: { startActivityId: id, endActivityId: null, compression: null } })
    expect(detail.decision).toBeNull(); expect(detail.summaryResults).toEqual([]); expect(detail.calls.map(call => call.startActivityId)).toEqual([open.call.startActivityId])
    expect(detail.task).not.toHaveProperty('status'); expect(f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n).toBe(count)
    const call = readCallDetails(f.db, { kind: 'call', startActivityId: open.call.startActivityId })
    expect(call.task).toBeNull(); expect(call.decision).toBeNull()
    expect(() => readCallDetails(f.db, { kind: 'summary-task', taskStartActivityId: id })).toThrow('summary task does not exist')
    expect(() => readCallDetails(f.db, selection(f.call.startActivityId))).toThrow('task does not exist')
    const mutable = selection(id), fixed = prepareCallDetailSelection(mutable); mutable.taskStartActivityId = activityId(999999)
    expect(fixed).toEqual(selection(id)); expect(() => prepareCallDetailSelection({ ...fixed, all: true } as never)).toThrow(TypeError)
  })

  it('returns all-renewal NA without a plan, while force and the static model rule remain independent', async () => {
    const f = await fixture(), d = f.renew(), task = activityId(Number(f.db.prepare('SELECT resultOfActivityId FROM activities WHERE activityId=?').get(d)!.resultOfActivityId))
    const first = readCallDetails(f.db, selection(task)).decision!
    expect(first).toMatchObject({ activityId: d, decisionKey: JSON.stringify(['decision-source', task]), force: true, lowerTolerance: 0.1,
      modelRule: JSON.stringify(['fixed-source-cache-v1', 'common-support-v1', 'token-quality-v1']), plan: null, authorizedBlockNumbers: [], cacheEvidence: [], tierTerms: [], uncachedTargets: [], receipts: [] })
    expect(first.choices).toEqual(f.input.targets.map(target => ({ blockNumber: target.blockNumber, hash: Buffer.alloc(32, target.blockNumber).toString('base64url'), targetRepresentation: 'raw', retentionLevel: 2 })))
    expect(Object.values(first.amounts)).toEqual(Array.from({ length: 5 }, () => ({ status: 'not-applicable', amount: null })))
    f.measure(450)
    expect(readCallDetails(f.db, selection(task)).decision).toEqual(first)
  })

  it('reads accepted choices, known zero/NULL amounts and original p/c/ranges without recalculation or adding a subtotal', async () => {
    const f = await fixture(), completed = f.complete(), detail = readCallDetails(f.db, selection(completed.task.started.taskStartActivityId)), decision = detail.decision!
    expect(decision.choices).toEqual(completed.input.choices); expect(decision.force).toBe(true); expect(decision.authorizedBlockNumbers).toEqual([1, 2])
    expect(decision.plan).toEqual({ activityId: completed.result.acceptance.planMeasurementActivityId, dependsOnActivityId: completed.task.end.endActivityId, basisActivityId: f.source.context.basisActivityId, inputTokens: 50 })
    expect(decision.amounts.Hquality).toEqual({ status: 'known', amount: 0 }); expect(decision.amounts.Kcache).toEqual({ status: 'known', amount: 0 })
    const referenceHash = Buffer.alloc(32, 3).toString('base64url')
    expect(decision.cacheEvidence).toContainEqual({ routeId: 1, priceActivityId: expect.any(Number), postTierOrdinal: 0, referenceStatus: 'observed', referenceInputHash: referenceHash,
      sharedPrefixTokens: 0, rewritePosition: 10, rebuildTokens: 0, intersectionStatus: 'none', alternatives: [{ qualification: 'observed', referenceInputHash: referenceHash, sharedPrefixTokens: 0 }] })
    expect(decision.uncachedTargets).toEqual([{ blockNumber: 1, classification: 'uncached', rangeStart: 20, rangeEnd: 40 }, { blockNumber: 2, classification: 'uncached', rangeStart: 70, rangeEnd: 90 }])
    expect(decision.amounts.Hkv).not.toHaveProperty('knownSubtotal'); expect(detail.task).toMatchObject({ source: { compression: { before: null, completion: null } } })
    const changed = f.foreground({ ...f.price, fixedCost: 8 }); f.finish(changed)
    expect(readCallDetails(f.db, selection(completed.task.started.taskStartActivityId)).decision).toEqual(decision)
  })

  it('preserves original unknown cache amounts under force rather than replacing them with zero', async () => {
    const f = await fixture(), task = f.task(undefined, undefined, { provider: 'unpriced', model: 'unseen' }, true), completed = f.completeTask(task)
    const detail = readCallDetails(f.db, selection(task.started.taskStartActivityId)).decision!
    expect(detail.activityId).toBe(completed.d); expect(detail.amounts.Bnow).toEqual({ status: 'unknown', amount: null }); expect(detail.amounts.Kcache).toEqual({ status: 'unknown', amount: null })
    expect(detail.cacheEvidence.some(route => route.priceActivityId === null && route.postTierOrdinal === null)).toBe(true)
  })

  it('keeps the adopted R01 unknown term even after later local output arrives', async () => {
    const f = await fixture(), price = { fixedCost: 7, tiers: [f.price.tiers[0]!, { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 }] }
    const low = f.foreground(price), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(price, 280, 'unknown'), highEnd = f.finish(high, 280), measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true)
    finishDecision(f, task)
    const first = readCallDetails(f.db, selection(task.started.taskStartActivityId)).decision!
    expect(first.amounts.J).toEqual({ status: 'unknown', amount: null })
    expect(first.tierTerms).toEqual([{ tierOrdinal: 1, boundarySettlementActivityId: highEnd.endActivityId, previewMeasurementActivityId: null,
      supportStartActivityId: expect.any(Number), priorEvidenceCalls: expect.any(Number), inputTokens: 280, normalMissTokens: null, hotReferenceInputHash: null, outputMeasurementActivityId: null, termStatus: 'unknown' }])
    f.local(highEnd.endActivityId, 280)
    expect(readCallDetails(f.db, selection(task.started.taskStartActivityId)).decision).toEqual(first)
  })

  it('retains all ordered uncertain alternatives and original rejected geometry without inventing authorization', async () => {
    const f = await fixture(), price = { ...f.price, fixedCost: 1000 }
    const observed = f.foreground(price); f.finish(observed)
    // Keep rejection independent of cache costs on any other route.
    f.foreground(price)
    const task = f.task(), accepted = finishDecision(f, task, 300), first = readCallDetails(f.db, selection(task.started.taskStartActivityId))
    expect(accepted.result.acceptance.authorizedBlockNumbers).toEqual([]); expect(first.task).toMatchObject({ source: { compression: null } })
    expect(first.decision!.cacheEvidence[0]).toMatchObject({ referenceStatus: 'uncertain', sharedPrefixTokens: 300, rewritePosition: 10,
      alternatives: [{ qualification: 'observed', sharedPrefixTokens: 300 }, { qualification: 'uncertain', sharedPrefixTokens: 300 }] })
    expect(first.decision!.uncachedTargets.every(target => target.classification === 'cached')).toBe(true)
    expect(first.decision!.authorizedBlockNumbers).toEqual([])
  })

  it('returns the adopted local-output address and real boundary quantities rather than a later estimate', async () => {
    const f = await fixture(), price = { fixedCost: 7, tiers: [f.price.tiers[0]!, { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 }] }
    const low = f.foreground(price), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(price, 280, 'known'), highEnd = f.finish(high, 280), output = f.local(highEnd.endActivityId, 280, 8), measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true)
    finishDecision(f, task)
    const detail = readCallDetails(f.db, selection(task.started.taskStartActivityId)).decision!
    expect(detail.amounts.J.status).toBe('approximate'); expect(detail.tierTerms[0]).toMatchObject({ boundarySettlementActivityId: highEnd.endActivityId,
      inputTokens: 280, normalMissTokens: 180, hotReferenceInputHash: Buffer.alloc(32, 1).toString('base64url'), outputMeasurementActivityId: output.acceptance.measurementActivityId, termStatus: 'known' })
    f.db.exec('PRAGMA foreign_keys=OFF'); f.db.prepare('DELETE FROM activities WHERE activityId=?').run(output.acceptance.measurementActivityId)
    expect(() => readCallDetails(f.db, selection(task.started.taskStartActivityId))).toThrow('actual local output source')
  })

  it('reads permanent before/partial/final-after sources unchanged after later current context and price adoption', async () => {
    const f = await fixture(), completed = f.complete(), request = selection(completed.task.started.taskStartActivityId), original = readCallDetails(f.db, request).decision!
    const adopted = adoptBefore(f.db, f.reading(completed.d)).acceptance
    let pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    const partial = receive(f, pending, pending.targets[0]!, false), midway = readCallDetails(f.db, request)
    expect(midway.task).toMatchObject({ source: { compression: { before: { measurementActivityId: adopted.measurementActivityId, adoptionActivityId: adopted.adoptionActivityId, inputTokens: 299 }, completion: null } } })
    expect(midway.decision!.receipts).toEqual([{ blockNumber: 1, raw: partial.raw }])
    pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    const last = receive(f, pending, pending.targets[0]!, true), final = readCallDetails(f.db, request)
    expect(final.task).toMatchObject({ source: { compression: { receivedTargets: 2, completion: { receipt: last.raw, afterMeasurementActivityId: last.afterMeasurementActivityId, inputTokens: 80 } } } })
    expect(final.decision).toEqual({ ...original, receipts: [{ blockNumber: 1, raw: partial.raw }, { blockNumber: 2, raw: last.raw }] })
    f.measure(401)
    const changed = f.foreground({ ...f.price, fixedCost: 11 }); f.finish(changed)
    const later = readCallDetails(f.db, request)
    expect(later.task).toEqual(final.task); expect(later.decision).toEqual(final.decision); expect(midway.task).toMatchObject({ source: { compression: { completion: null } } })
  })

  it('does not replace a completed visible decision detail with a later real downgrade of its current block', async () => {
    const f = await fixture(), choices = f.input.targets.map(target => ({ blockNumber: target.blockNumber, hash: Buffer.alloc(32, target.blockNumber).toString('base64url'), targetRepresentation: 'reduced' as const, retentionLevel: 1 as const }))
    const first = f.complete(choices), request = selection(first.task.started.taskStartActivityId)
    adoptBefore(f.db, f.reading(first.d))
    for (let index = 0; index < 2; index++) {
      const pending = readPendingApplications(f.db, { decisionActivityId: first.d }).applications[0]!
      receive(f, pending, pending.targets[0]!, index === 1)
    }
    const original = readCallDetails(f.db, request), cut = rawCut(f.session.seq), capture = captureContext(f.db, { rawEnd: cut, blockNumbers: [] })
    const measured = acceptPrecheck(f.db, { context: { basisActivityId: capture.basisActivityId, dependsOnActivityId: capture.dependsOnActivityId!, inputTokens: 200, controlOverrides: null },
      history: { dependsOnActivityId: capture.dependsOnActivityId!, reading: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: cut, anchorOffset: 0 } },
      blocks: f.input.targets.map(target => ({ blockNumber: target.blockNumber, sourceRepresentation: 'reduced', ratingActivityId: activityId(Number(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=?').get(target.blockNumber)!.currentRatingActivityId)),
        rawContextTokens: 120, reducedContextTokens: 60, minimalContextTokens: 30, hiddenContextTokens: 10, prefixContextTokens: 5 })) }).acceptance
    const later = f.task(measured.contextMeasurementActivityId, measured.samples.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId })), undefined, true), completed = finishDecision(f, later)
    adoptBefore(f.db, f.reading(completed.result.acceptance.decisionActivityId))
    const pending = readPendingApplications(f.db, { decisionActivityId: completed.result.acceptance.decisionActivityId }).applications[0]!
    receive(f, pending, pending.targets[0]!, false)
    expect(f.db.prepare('SELECT representation FROM blocks WHERE number=1').get()!.representation).toBe('hidden')
    const reread = readCallDetails(f.db, request)
    expect(reread.task).toEqual(original.task); expect(reread.decision).toEqual(original.decision)
  })

  it.each(['mI', 'auth', 'before', 'receipt', 'after', 'plan', 'response'] as const)('hard-fails a selected promised %s parent without changing facts', async damage => {
    const f = await fixture(), completed = f.complete(), adopted = adoptBefore(f.db, f.reading(completed.d)).acceptance
    let pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    receive(f, pending, pending.targets[0]!, false); pending = readPendingApplications(f.db, { decisionActivityId: completed.d }).applications[0]!
    const last = receive(f, pending, pending.targets[0]!, true)
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (damage === 'mI') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.accepted.contextMeasurementActivityId)
    else if (damage === 'auth') f.db.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=? AND blockNumber=1').run(completed.d)
    else if (damage === 'before') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(adopted.adoptionActivityId)
    else if (damage === 'receipt') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(last.raw.activityId)
    else if (damage === 'after') f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(last.afterMeasurementActivityId!)
    else if (damage === 'plan') f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(completed.result.acceptance.planMeasurementActivityId!)
    else f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(completed.task.end.endActivityId)
    const count = f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n
    let failure: unknown
    try { readCallDetails(f.db, selection(completed.task.started.taskStartActivityId)) } catch (cause) { failure = cause }
    expect(failure).toBeInstanceOf(Error); expect((failure as Error).name).toBe('Error'); expect(f.db.isTransaction).toBe(false)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n).toBe(count)
  })

  it('uses indexed selected vectors without reading unrelated large controls/responses or current economic sources', async () => {
    const f = await fixture({ controls: controlOverrides({ tools: [{ name: 'large', description: 'x'.repeat(70000), parameters: { type: 'object' } }] }) })
    const completed = f.completeTask(f.task(undefined, f.input.targets.slice(0, 1), undefined, true))
    // A second real task has a deliberately broken response; addressed selection must not touch it.
    const other = f.task(undefined, f.input.targets.slice(1)); f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(other.end.endActivityId)
    const queries: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    expect(readCallDetails(f.db, selection(completed.task.started.taskStartActivityId)).decision!.activityId).toBe(completed.d)
    const vector = queries.find(sql => sql.startsWith('SELECT evidence.*'))!, plan = prepare('EXPLAIN QUERY PLAN ' + vector).all(completed.d).map(row => String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH evidence USING (COVERING )?INDEX sqlite_autoindex_decision_cache_evidence/); expect(plan).not.toContain('SCAN')
    expect(queries.filter(sql => sql.startsWith('SELECT streamOutcomeJson,assembledResponseJson'))).toHaveLength(1)
    expect(queries.join('\n')).not.toMatch(/SELECT controlOverridesJson|reading\.\*|quality_usage_totals|foreground_waiting_history|foreground_tier_status/)
    expect(prepare('SELECT length(assembledResponseJson) AS n FROM maintenance_responses WHERE endActivityId=?').get(completed.task.end.endActivityId)!.n).toBeGreaterThan(65536n)
    expect(() => readCallDetails(f.db, selection(other.started.taskStartActivityId))).toThrow('actual response')
  })

  it('checks summary raw parts against original sourceEnd cut even when original task basis includes a later real message', async () => {
    const f = await overviewFixture(); fixtures.push(f)
    const seal = f.sealed()
    f.ordinary(f.session.append('user/message', createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')), { surfaceOp: 'append' }))
    const event = f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('later header context') }, { surfaceOp: 'append' }), later = f.ordinary(event).acceptance.raw
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] }), task = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: fixed.basisActivityId, instruction: 'same old seal', blockNumbers: [blockNumber(1)] })!
    const startTag = activityId(Number(f.db.prepare('SELECT activityId FROM raw_events WHERE seq=(SELECT startTagSeq FROM blocks WHERE number=1)').get()!.activityId))
    const input = { taskStartActivityId: task.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null,
      parts: [{ sourceEventActivityId: startTag }], cacheInput: { referenceStatus: 'none' as const, referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' as const } }
    const call = beginMaintenanceCall(f.db, input)
    expect(readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId }).calls[0]!.parts).toEqual([{ raw: expect.objectContaining({ activityId: startTag }) }])
    expect(later.activityId).toBeLessThanOrEqual(fixed.basisActivityId)
    expect(() => beginMaintenanceCall(f.db, { ...input, parts: [{ sourceEventActivityId: later.activityId }] })).toThrow('fixed task input')
    // Explicit fault injection replaces the immutable part row; no legal writer can emit it.
    f.db.prepare('DELETE FROM maintenance_input_parts WHERE callStartActivityId=?').run(call.startActivityId)
    f.db.prepare('INSERT INTO maintenance_input_parts(callStartActivityId,ordinal,sourceEventActivityId) VALUES (?,0,?)').run(call.startActivityId, later.activityId)
    expect(() => readCallDetails(f.db, { kind: 'call', startActivityId: call.startActivityId })).toThrow('promised original source')
  })
})
