import { readPrecheckTargets } from '../../src/storage/maintenance/precheck-targets.js'
import { capturePrecheckEconomics } from '../../src/storage/maintenance/precheck-economics.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureDecisionEconomics, completeDecision, prepareCaptureDecisionEconomics, prepareCompleteDecision } from '../../src/storage/maintenance/decisions.js'
import type { CaptureDecisionEconomics, CompleteDecision, DecisionEconomicSources } from '../../src/storage/maintenance/maintenance-types.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'
import { accountingFixture } from './accounting-fixture.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { prepareMaintenanceResponse } from '../../src/maintenance/maintenance-response.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { DomainCommandRejected } from '../../src/storage/core/sql-domain.js'

const fixtures: Awaited<ReturnType<typeof decisionEconomicFixture>>[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })
async function fixture(options: Parameters<typeof decisionEconomicFixture>[0] = {}) { const f = await decisionEconomicFixture(options); fixtures.push(f); return f }
const hash = (n: number) => Buffer.alloc(32, n).toString('base64url')
function witnesses(source: DecisionEconomicSources, shared = 0): CompleteDecision {
  const D = source.task.targets.filter(target => target.choice.targetRepresentation !== target.interval.sample.sourceRepresentation)
  const reference = source.tier.previewSource?.reference
  return { taskStartActivityId: source.task.taskStartActivityId, callEndActivityId: source.task.callEndActivityId, choices: source.task.targets.map(target => target.choice),
    plan: { inputTokens: source.task.context.inputTokens, planTokens: 50, rewritePosition: 10, inputHash: hash(1), planHash: hash(2),
      coverage: D.map((target, i) => ({ id: String(target.choice.blockNumber), ranges: [{ start: 20 + i * 50, end: 40 + i * 50 }], start: 20 + i * 50, end: 40 + i * 50 })) },
    economics: { basisActivityId: source.basisActivityId, liveReferences: [], routes: source.cache.routes.map(route => ({ routeId: route.routeId, comparisons: route.alternatives.map(alternative => ({ source: alternative.source,
      referenceInputHash: alternative.source.kind === 'call' ? hash(route.routeId + 2) : null,
      sharedPrefixTokens: alternative.source.kind === 'none' ? 0 : alternative.source.kind === 'unassociated' ? null : shared })) })),
      preview: source.tier.previewSource === null ? null : reference?.kind === 'no-prior' ? { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
        : reference?.kind === 'unknown' || reference?.inputTokens === null ? { status: 'unknown', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null }
          : { status: 'known', referenceInputHash: hash(9), referenceInputTokens: reference!.inputTokens, normalMissTokens: source.task.context.inputTokens - reference!.inputTokens! } } }
}
async function fresh(options: Parameters<typeof decisionEconomicFixture>[0] = {}, force = false, route?: { provider: string; model: string }) {
  const f = await fixture(options), task = f.task(undefined, undefined, route, force)
  const capture: CaptureDecisionEconomics = { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] }
  const source = captureDecisionEconomics(f.db, capture)
  return { ...f, task, capture, source, input: witnesses(source) }
}
function retryThreshold(f: Pick<Awaited<ReturnType<typeof fixture>>, 'db'|'measure'>) {
  const result = readPrecheckTargets(f.db, { purpose: 'economic', contextMeasurementActivityId: f.measure().contextMeasurementActivityId })
  if (result.purpose !== 'economic') throw new Error('Expected an economic read')
  return result.retryAfterEconomicRefusal
}
async function completedRealTerm() {
  const f = await fixture(), price = { fixedCost: 7, tiers: [
    { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
    { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 },
  ] }, low = f.foreground(price), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
  const high = f.foreground(price, 280, 'known'), highEnd = f.finish(high, 280), output = f.local(highEnd.endActivityId, 280, 8), measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true)
  const input = witnesses(captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] }))
  return { ...f, high, highEnd, output, input, result: completeDecision(f.db, input) }
}

describe('complete original decision / frozen economics / permanent authorization transaction', () => {
  it('prepares complete capture ingress without SQL and detaches choices/live proof before submission', async () => {
    const f = await fresh(), mutable = structuredClone(f.capture) as any
    mutable.liveReferences = [{ startActivityId: f.task.call.startActivityId, participation: 'pulled' }]
    const input = prepareCaptureDecisionEconomics(mutable)
    mutable.choices.pop(); mutable.liveReferences[0].participation = 'unpulled'
    expect(input.choices).toEqual(f.capture.choices)
    expect(input.liveReferences).toEqual([{ startActivityId: f.task.call.startActivityId, participation: 'pulled' }])
    for (const bad of [{ ...f.capture, extra: true }, { ...f.capture, taskStartActivityId: 0 }, { ...f.capture, callEndActivityId: -1 },
      { ...f.capture, choices: [] }, { ...f.capture, choices: [{ ...f.capture.choices[0]!, targetRepresentation: 'hidden', retentionLevel: 1 }] },
      { ...f.capture, planInputTokens: -1 }, { ...f.capture, liveReferences: [{ startActivityId: 1, participation: 'unknown' }] }]) {
      expect(() => prepareCaptureDecisionEconomics(bad as CaptureDecisionEconomics)).toThrow(TypeError)
    }
  })

  it('captures without writing and atomically accepts distinct actual plan→decision facts and permanent D authorization', async () => {
    const f = await fresh(), before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    expect(captureDecisionEconomics(f.db, f.capture)).toEqual(f.source)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    const accepted = completeDecision(f.db, f.input)
    expect(accepted.changed).toBe(true); expect(accepted.acceptance.authorizedBlockNumbers).toEqual([1, 2])
    const { decisionActivityId: d, planMeasurementActivityId: m } = accepted.acceptance
    expect(m).not.toBeNull(); expect(m!).toBeLessThan(d)
    expect(f.db.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(d)).toEqual({ kind: 'decision', resultOfActivityId: BigInt(f.input.taskStartActivityId) })
    expect(f.db.prepare('SELECT kind,dependsOnActivityId,basisActivityId,inputTokens,decisionTaskStartActivityId FROM local_measurements WHERE activityId=?').get(m!)).toEqual({ kind: 'plan', dependsOnActivityId: BigInt(f.input.callEndActivityId), basisActivityId: BigInt(f.source.task.context.basisActivityId), inputTokens: 50n, decisionTaskStartActivityId: BigInt(f.input.taskStartActivityId) })
    expect(f.db.prepare('SELECT decisionKey,modelRule,Hquality FROM decisions WHERE activityId=?').get(d)).toEqual({ decisionKey: JSON.stringify(['decision-source', f.input.taskStartActivityId]), modelRule: JSON.stringify(['fixed-source-cache-v1', 'common-support-v1', 'token-quality-v1']), Hquality: 0 })
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(2n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_uncached_targets').get()!.n).toBe(2n)
    expect(f.db.prepare("SELECT representation FROM blocks WHERE number=1").get()!.representation).toBe('raw')
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(completeDecision(f.db, f.input)).toEqual({ acceptance: accepted.acceptance, changed: false })
  })

  it('accepts all-renewal L1–4 with NA and no plan/cache/monetary reads, exits old intervals and keeps original common history', async () => {
    const f = await fresh(), input: CompleteDecision = { ...f.input, choices: f.input.choices.map(choice => ({ ...choice, targetRepresentation: 'raw', retentionLevel: choice.blockNumber === 1 ? 1 : 4 })), plan: null, economics: null }
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const result = completeDecision(f.db, input), d = result.acceptance.decisionActivityId
    expect(result.acceptance).toMatchObject({ planMeasurementActivityId: null, authorizedBlockNumbers: [] })
    // WaitingChanges must still read original group keys/ordinals to remove H. It must not
    // capture prices/rates, cache comparisons or provider quality economics for an empty D.
    expect(queries.some(sql => /FROM (price_adoptions|quality_usage_totals|call_cache_inputs)/.test(sql) || sql.includes('hitPrice') || sql.includes('fixedCost'))).toBe(false)
    expect(prepare('SELECT Hkv,Hquality,J,Bnow,Kcache,HStatus,qualityStatus,JStatus,BStatus,KStatus,netMeasurementActivityId FROM decisions').get()).toEqual({ Hkv: null, Hquality: null, J: null, Bnow: null, Kcache: null, HStatus: 'not-applicable', qualityStatus: 'not-applicable', JStatus: 'not-applicable', BStatus: 'not-applicable', KStatus: 'not-applicable', netMeasurementActivityId: null })
    expect(prepare('SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=? ORDER BY blockNumber').all(d)).toEqual([{ retentionLevel: 1n, foregroundHistoryMeasurementActivityId: BigInt(f.source.task.foregroundHistoryMeasurementActivityId) }, { retentionLevel: 4n, foregroundHistoryMeasurementActivityId: BigInt(f.source.task.foregroundHistoryMeasurementActivityId) }])
    expect(prepare('SELECT candidateMeasurementActivityId,expiryActivityId FROM blocks WHERE number<=2').all()).toEqual([{ candidateMeasurementActivityId: null, expiryActivityId: null }, { candidateMeasurementActivityId: null, expiryActivityId: null }])
    expect(prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(0n)
    expect(retryThreshold(f)).toBe(false)
    expect(completeDecision(f.db, input).changed).toBe(false)
  })

  it('holds a single retry flag across repeated unknown economics and full renewal', async () => {
    const f = await fixture()
    const route = { provider: 'new', model: 'never-priced' }
    expect(retryThreshold(f)).toBe(false)
    for (let attempt = 0; attempt < 2; attempt++) {
      const task = f.task(f.measure().contextMeasurementActivityId, undefined, route)
      const input = witnesses(task.read())
      expect(completeDecision(f.db, input).acceptance.authorizedBlockNumbers).toEqual([])
      expect(completeDecision(f.db, input).changed).toBe(false)
      expect(retryThreshold(f)).toBe(true)
    }
    const renew = f.task(f.measure().contextMeasurementActivityId)
    completeDecision(f.db, { taskStartActivityId: renew.started.taskStartActivityId, callEndActivityId: renew.end.endActivityId,
      choices: renew.choices.map(choice => ({...choice, targetRepresentation: 'raw', retentionLevel: 4})), plan: null, economics: null })
    expect(retryThreshold(f)).toBe(true)
  })

  it('waits for completion even after a subsequent forced authorization', async () => {
    const f = await fixture()
    const denied = f.task(undefined, undefined, {provider:'new', model:'never-priced'})
    completeDecision(f.db, witnesses(denied.read()))
    const forced = f.task(f.measure().contextMeasurementActivityId, undefined, undefined, true)
    expect(completeDecision(f.db, witnesses(forced.read())).acceptance.authorizedBlockNumbers).toEqual([1,2])
    expect(retryThreshold(f)).toBe(true)
  })

  it('renews only unchanged members while economic rejection keeps degraded choices and their original H interval', async () => {
    const f = await fresh(), choices = f.input.choices.map(choice => choice.blockNumber === 1 ? { ...choice, targetRepresentation: 'raw' as const, retentionLevel: 2 as const } : choice)
    const source = captureDecisionEconomics(f.db, { ...f.capture, choices }), input = witnesses(source, 300)
    const result = completeDecision(f.db, input)
    expect(result.acceptance.authorizedBlockNumbers).toEqual([])
    expect(f.db.prepare('SELECT candidateMeasurementActivityId,currentRatingActivityId,expiryActivityId FROM blocks WHERE number=1').get()).toEqual({ candidateMeasurementActivityId: null, currentRatingActivityId: BigInt(result.acceptance.decisionActivityId), expiryActivityId: null })
    expect(f.db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=2').get()!.candidateMeasurementActivityId).toBe(BigInt(f.source.task.targets[1]!.interval.sample.activityId))
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(60n)
    const old = f.accepted.contextMeasurementActivityId
    const read = (contextMeasurementActivityId: typeof old) => {
      const current = readPrecheckTargets(f.db, {purpose:'economic', contextMeasurementActivityId})
      if (current.purpose !== 'economic') throw new Error('Expected economic candidates')
      expect(current.retryAfterEconomicRefusal).toBe(contextMeasurementActivityId !== old)
      const targets = current.candidates.map(({interval: {sample}}) => ({blockNumber:sample.blockNumber, measurementActivityId:sample.activityId}))
      const captured = capturePrecheckEconomics(f.db,{contextMeasurementActivityId, targets, schedulingRoute:{provider:'changed',model:'new'}, planInputTokens:50, liveReferences:[]})
      expect(captured.targets.map(t=>t.targetRepresentation)).toEqual(current.candidates.map(t=>t.targetRepresentation))
      return captured.targets.map(t=>t.targetRepresentation)
    }
    expect(read(old)).toEqual(['reduced'])
    expect(read(f.measure(301).contextMeasurementActivityId)).toEqual(['reduced'])
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(60n)
    expect(f.db.prepare('SELECT targetRepresentation FROM decision_choices WHERE decisionActivityId=? ORDER BY blockNumber').all(result.acceptance.decisionActivityId)).toEqual([{ targetRepresentation: 'raw' }, { targetRepresentation: 'reduced' }])
    expect(completeDecision(f.db, input).changed).toBe(false)
  })

  it('accepts final visible downgraded L3 choices without applying their representation or rating early', async () => {
    const f = await fresh(), choices = f.input.choices.map(choice => ({ ...choice, targetRepresentation: 'reduced' as const, retentionLevel: 3 as const }))
    const input = witnesses(captureDecisionEconomics(f.db, { ...f.capture, choices })), result = completeDecision(f.db, input)
    expect(result.acceptance.authorizedBlockNumbers).toEqual([1, 2])
    expect(f.db.prepare('SELECT targetRepresentation,retentionLevel FROM decision_choices ORDER BY blockNumber').all()).toEqual([{ targetRepresentation: 'reduced', retentionLevel: 3n }, { targetRepresentation: 'reduced', retentionLevel: 3n }])
    expect(f.db.prepare('SELECT representation,currentRatingActivityId FROM blocks WHERE number<=2').all()).toEqual(f.source.task.targets.map(target => ({ representation: 'raw', currentRatingActivityId: BigInt(target.interval.sample.ratingActivityId!) })))
    expect(completeDecision(f.db, input)).toEqual({ acceptance: result.acceptance, changed: false })
  })

  it('preserves unknown K/B under force without adding an economic refusal or inventing zero', async () => {
    const f = await fresh({}, true, { provider: 'new', model: 'never-priced' }), result = completeDecision(f.db, f.input)
    expect(result.acceptance.authorizedBlockNumbers).toEqual([1, 2])
    expect(f.db.prepare('SELECT Kcache,KStatus,Bnow,BStatus FROM decisions').get()).toEqual({ Kcache: null, KStatus: 'unknown', Bnow: null, BStatus: 'unknown' })
    expect(completeDecision(f.db, f.input)).toEqual({ acceptance: result.acceptance, changed: false })
  })

  it('stores unknown quality as NULL while the existing policy ignores only that item', async () => {
    const f = await fixture(), foreground = f.foreground(); f.finish(foreground)
    const measured = f.measure(500000), task = f.task(measured.contextMeasurementActivityId)
    const source = captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] })
    const result = completeDecision(f.db, witnesses(source))
    expect(result.acceptance.authorizedBlockNumbers).toEqual([1, 2])
    expect(f.db.prepare('SELECT qualityStatus,Hquality FROM decisions').get()).toEqual({ qualityStatus: 'unknown', Hquality: null })
  })

  it('freezes R01 unknown J under force, unaffected by later local output completion', async () => {
    const f = await fixture(), price = { fixedCost: 7, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
      { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 },
    ] }, low = f.foreground(price), lowEnd = f.finish(low); f.local(lowEnd.endActivityId)
    const high = f.foreground(price, 280, 'unknown'), highEnd = f.finish(high, 280), measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true)
    const source = captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] }), input = witnesses(source)
    const result = completeDecision(f.db, input)
    expect(result.acceptance.authorizedBlockNumbers).toEqual([1, 2])
    expect(f.db.prepare('SELECT J,JStatus FROM decisions').get()).toEqual({ J: null, JStatus: 'unknown' })
    expect(f.db.prepare('SELECT boundarySettlementActivityId,previewMeasurementActivityId,normalMissTokens,outputMeasurementActivityId,termStatus FROM decision_tier_terms').get()).toEqual({ boundarySettlementActivityId: BigInt(highEnd.endActivityId), previewMeasurementActivityId: null, normalMissTokens: null, outputMeasurementActivityId: null, termStatus: 'unknown' })
    f.local(highEnd.endActivityId, 280, 8)
    expect(completeDecision(f.db, input)).toEqual({ acceptance: result.acceptance, changed: false })
    expect(f.db.prepare('SELECT J,JStatus FROM decisions').get()).toEqual({ J: null, JStatus: 'unknown' })
  })

  it('matches ordered source keys for uncertain vectors, preserving qualification separately from known-zero route costs', async () => {
    const f = await fixture(); f.foreground()
    const task = f.task(), source = captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] })
    const input = witnesses(source), reversed = structuredClone(input) as any
    reversed.economics.routes[0].comparisons.reverse()
    expect(() => completeDecision(f.db, reversed)).toThrow('source/order')
    const result = completeDecision(f.db, { ...input, economics: { ...input.economics!, routes: [...input.economics!.routes].reverse() } })
    const stored = f.db.prepare('SELECT referenceStatus,referenceAlternativesJson FROM decision_cache_evidence WHERE routeId=1').get()!
    expect(stored.referenceStatus).toBe('uncertain')
    expect(JSON.parse(String(stored.referenceAlternativesJson)).map((value: { qualification: string }) => value.qualification)).toEqual(['observed', 'uncertain'])
    expect(completeDecision(f.db, input)).toEqual({ acceptance: result.acceptance, changed: false })
  })

  it('preserves an adopted real J term with its actual same-end local output source on replay', async () => {
    const f = await completedRealTerm(), { highEnd, output, input, result } = f
    expect(f.db.prepare('SELECT JStatus FROM decisions').get()!.JStatus).toBe('approximate')
    expect(f.db.prepare('SELECT boundarySettlementActivityId,outputMeasurementActivityId FROM decision_tier_terms').get()).toEqual({ boundarySettlementActivityId: BigInt(highEnd.endActivityId), outputMeasurementActivityId: BigInt(output.acceptance.measurementActivityId) })
    const later = f.foreground({ ...f.price, fixedCost: 999 }); f.finish(later)
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    expect(completeDecision(f.db, input)).toEqual({ acceptance: result.acceptance, changed: false })
    const point = queries.find(sql => sql.includes('FROM foreground_tier_boundaries AS boundary'))!
    const pointPlan = prepare('EXPLAIN QUERY PLAN ' + point).all(highEnd.endActivityId, 1).map(row => String(row.detail)).join('\n')
    expect(pointPlan).toMatch(/SEARCH boundary USING INDEX .*crossingSettlementActivityId=\? AND tierOrdinal=\?/)
    expect(pointPlan).not.toContain('SCAN')
    const price = queries.find(sql => sql.includes('FROM price_adoptions AS price'))!
    const pricePlan = prepare('EXPLAIN QUERY PLAN ' + price).all(f.high.routeId, f.high.startActivityId).map(row => String(row.detail)).join('\n')
    expect(price).toContain('price.activityId<?'); expect(pricePlan).toMatch(/SEARCH price USING COVERING INDEX .*routeId=\? AND activityId<\?/)
    expect(pricePlan).not.toContain('SCAN')
    expect(queries.some(sql => /hitPrice|missPrice|outputPrice|fixedCost|FROM quality_usage_totals|FROM pending_applications|FROM activities ORDER BY activityId DESC LIMIT 1/.test(sql))).toBe(false)
    // Deliberate persisted-source damage; an absent promised O is not legal missing evidence.
    f.db.exec('PRAGMA foreign_keys=OFF'); f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(output.acceptance.measurementActivityId)
    expect(() => completeDecision(f.db, input)).toThrow('actual local output source')
  })

  it.each(['call-start', 'price-adoption', 'crossed-tier'] as const)('rejects a missing permanent real J %s parent without treating it as a disposable reference', async parent => {
    const f = await completedRealTerm()
    expect(completeDecision(f.db, f.input)).toEqual({ acceptance: f.result.acceptance, changed: false })
    f.db.exec('PRAGMA foreign_keys=OFF')
    if (parent === 'call-start') f.db.prepare('DELETE FROM foreground_requests WHERE startActivityId=?').run(f.high.startActivityId)
    else if (parent === 'price-adoption') f.db.prepare('DELETE FROM price_adoptions WHERE activityId=?').run(f.high.originalPriceActivityId)
    else f.db.prepare('DELETE FROM price_tiers WHERE priceActivityId=? AND tierOrdinal=1').run(f.high.originalPriceActivityId)
    let cause: unknown; try { completeDecision(f.db, f.input) } catch (error) { cause = error }
    expect(cause).toBeInstanceOf(Error); expect(cause).not.toBeInstanceOf(DomainCommandRejected)
  })

  it('treats a stored choice upgrading its historical reduced sample as damage rather than a new downgrade conflict', () => {
    const f = accountingFixture()
    try {
      // Existing complete typed receipt/after facts isolate historical sample decoding;
      // all following precheck/task/call/completion commands are real domain writers.
      const after = f.installAfter(), original = f.input(), sample = acceptPrecheck(f.db, { ...original,
        history: { dependsOnActivityId: original.context.dependsOnActivityId, reading: { tokens: 12000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } },
        blocks: [{ blockNumber: blockNumber(1), sourceRepresentation: 'reduced', ratingActivityId: after.receiptActivityId, rawContextTokens: 100, reducedContextTokens: 60, minimalContextTokens: 20, hiddenContextTokens: 10, prefixContextTokens: 80 }] }).acceptance
      const task = beginDecisionTask(f.db, { contextMeasurementActivityId: sample.contextMeasurementActivityId, schedulingRoute: { provider: 'p', model: 'm' }, force: false,
        targets: [{ blockNumber: blockNumber(1), measurementActivityId: sample.samples[0]!.activityId }] })
      const call = beginMaintenanceCall(f.db, { taskStartActivityId: task.taskStartActivityId, route: { provider: 'p', model: 'm' }, price: f.rule(), generationOptions: {}, baseCallStartActivityId: null,
        parts: [{ payload: 'complete unchanged reduced choice' }], cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } })
      const end = finishMaintenanceCall(f.db, { startActivityId: call.startActivityId, endKind: 'complete', pullObserved: true,
        response: prepareMaintenanceResponse({ streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'renew reduced' }], replayMessage: null, retainedToolCalls: null }) }).acceptance
      const input: CompleteDecision = { taskStartActivityId: task.taskStartActivityId, callEndActivityId: end.endActivityId, choices: [{ blockNumber: blockNumber(1), hash: 'A'.repeat(43), targetRepresentation: 'reduced', retentionLevel: 2 }], plan: null, economics: null }
      const result = completeDecision(f.db, input)
      expect(completeDecision(f.db, input)).toEqual({ acceptance: result.acceptance, changed: false })
      // Deliberate stored-content corruption, matching the supplied bad choice so this
      // tests historical direction independently of the ordinary replay content conflict.
      f.db.exec('DROP TRIGGER decision_choices_immutable')
      f.db.prepare("UPDATE decision_choices SET targetRepresentation='raw' WHERE decisionActivityId=?").run(result.acceptance.decisionActivityId)
      let cause: unknown; try { completeDecision(f.db, { ...input, choices: [{ ...input.choices[0]!, targetRepresentation: 'raw', retentionLevel: 2 }] }) } catch (error) { cause = error }
      expect(cause).toBeInstanceOf(Error); expect(cause).not.toBeInstanceOf(DomainCommandRejected)
      expect((cause as Error).message).toContain('illegally restores')
    } finally { f.db.close() }
  })

  it('persists known-zero versus unknown signed subset H without reusing a whole-set cancellation', async () => {
    const f = await fixture({ openTool: true }); f.closeTool(null)
    const measured = f.measure(1000, 'signed', undefined, 500); f.unassociated()
    const targets = measured.samples.map(sample => ({ blockNumber: sample.blockNumber, measurementActivityId: sample.activityId }))
    const task = f.task(measured.contextMeasurementActivityId, targets), capture: CaptureDecisionEconomics = { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] }
    const cancelled = task.choices.map(choice => ({ ...choice, targetRepresentation: 'reduced' as const, retentionLevel: 2 as const }))
    const first = completeDecision(f.db, witnesses(captureDecisionEconomics(f.db, { ...capture, choices: cancelled })))
    expect(f.db.prepare('SELECT Hkv,HStatus FROM decisions WHERE activityId=?').get(first.acceptance.decisionActivityId)).toEqual({ Hkv: 0, HStatus: 'known' })
    expect(first.acceptance.authorizedBlockNumbers).toEqual([])
    const next = f.task(measured.contextMeasurementActivityId, targets)
    const choices = next.choices.map(choice => choice.blockNumber === 2 ? { ...choice, targetRepresentation: 'raw' as const, retentionLevel: 2 as const } : choice)
    const second = completeDecision(f.db, witnesses(captureDecisionEconomics(f.db, { ...capture, taskStartActivityId: next.started.taskStartActivityId, callEndActivityId: next.end.endActivityId, choices })))
    expect(f.db.prepare('SELECT Hkv,HStatus FROM decisions WHERE activityId=?').get(second.acceptance.decisionActivityId)).toEqual({ Hkv: null, HStatus: 'unknown' })
    expect(f.db.prepare('SELECT Hkv,HStatus FROM decisions WHERE activityId=?').get(first.acceptance.decisionActivityId)).toEqual({ Hkv: 0, HStatus: 'known' })
  })

  it('persists only an actually adopted preview mI/G/hash and ignores its unpersisted reference length on replay', async () => {
    const f = await fixture(), price = { fixedCost: 7, tiers: [
      { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
      { tierOrdinal: 1, lowerBoundTokens: 256, hitPrice: 0.05, missPrice: 0.1, outputPrice: 0.2 },
    ] }, low = f.foreground(price), end = f.finish(low); f.local(end.endActivityId)
    const measured = f.measure(), task = f.task(measured.contextMeasurementActivityId, undefined, undefined, true), input = witnesses(captureDecisionEconomics(f.db, { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId, choices: task.choices, planInputTokens: 50, liveReferences: [] }))
    const result = completeDecision(f.db, input)
    expect(f.db.prepare('SELECT boundarySettlementActivityId,previewMeasurementActivityId,normalMissTokens,hotReferenceInputHash FROM decision_tier_terms').get()).toEqual({ boundarySettlementActivityId: null, previewMeasurementActivityId: BigInt(measured.contextMeasurementActivityId), normalMissTokens: 200n, hotReferenceInputHash: hash(9) })
    const replay = structuredClone(input) as any; replay.economics.preview.referenceInputTokens = 99
    expect(completeDecision(f.db, replay)).toEqual({ acceptance: result.acceptance, changed: false })
    replay.economics.preview.normalMissTokens++
    expect(() => completeDecision(f.db, replay)).toThrow('Conflicting completed adopted preview')
  })

  it.each([[false,300],[true,300],[false,301],[true,301]] as const)('excludes nonpositive net from economic refusals (force %s, plan %i)', async (force,planTokens) => {
    const f = await fresh({}, force), input = { ...f.input, plan: { ...f.input.plan!, planTokens } }
    const result = completeDecision(f.db, input)
    expect(result.acceptance.planMeasurementActivityId).not.toBeNull(); expect(result.acceptance.authorizedBlockNumbers).toEqual([])
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_choices').get()!.n).toBe(2n)
    expect(completeDecision(f.db, input).changed).toBe(false)
    expect(retryThreshold(f)).toBe(false)
  })

  it.each([false,true])('excludes a late hard stop from economic refusals (force %s)', async force => {
    const f = await fresh({}, force); f.measure(896000); f.measure(400)
    const source = captureDecisionEconomics(f.db, f.capture), input = witnesses(source), result = completeDecision(f.db, input)
    expect(result.acceptance.authorizedBlockNumbers).toEqual([])
    expect(f.db.prepare('SELECT qualityStatus,Hquality FROM decisions').get()).toEqual({ qualityStatus: 'not-applicable', Hquality: null })
    expect(completeDecision(f.db, input).changed).toBe(false)
    expect(retryThreshold(f)).toBe(false)
  })

  it('rejects an advanced tail before any plan or choices are accepted, and requires an explicit new capture', async () => {
    const f = await fresh(); f.measure()
    expect(() => completeDecision(f.db, f.input)).toThrow('actual fixed tail')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    expect(f.db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
    const updated = witnesses(captureDecisionEconomics(f.db, f.capture))
    expect(completeDecision(f.db, updated).changed).toBe(true)
  })

  it.each(['minimal', 'distilled', 'hidden'] as const)(
    'rejects raw to %s at capture and commit without consuming the task',
    async (targetRepresentation) => {
      const f = await fresh({}, targetRepresentation === 'hidden')
      const choices = f.input.choices.map((choice, i) =>
        i === 0
          ? choice
          : targetRepresentation === 'hidden'
            ? { ...choice, targetRepresentation, retentionLevel: null }
            : { ...choice, targetRepresentation, retentionLevel: 4 as const },
      )
      const before = f.db.prepare('SELECT COUNT(*) n FROM activities').get()
      expect(() => captureDecisionEconomics(f.db, { ...f.capture, choices })).toThrow(
        'choose raw or reduced',
      )
      expect(() => completeDecision(f.db, { ...f.input, choices })).toThrow('choose raw or reduced')
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
      expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
      expect(completeDecision(f.db, f.input).changed).toBe(true)
    },
  )

  it.each(['wrong-source', 'missing-route', 'duplicate-route', 'observed-unknown', 'wrong-length', 'wrong-coverage', 'coverage-order', 'visible-L0', 'hidden-rating'] as const)('rejects %s witnesses without a partial accepted decision', async kind => {
    const f = await fresh(), input = structuredClone(f.input) as any
    if (kind === 'wrong-source') input.economics.routes[0].comparisons[0].source.callStartActivityId++
    else if (kind === 'missing-route') input.economics.routes.pop()
    else if (kind === 'duplicate-route') input.economics.routes.push(input.economics.routes[0])
    else if (kind === 'observed-unknown') { input.economics.routes[0].comparisons[0].referenceInputHash = null; input.economics.routes[0].comparisons[0].sharedPrefixTokens = null }
    else if (kind === 'wrong-length') input.plan.inputTokens++
    else if (kind === 'wrong-coverage') input.plan.coverage[0].id = '999'
    else if (kind === 'coverage-order') input.plan.coverage.reverse()
    else if (kind === 'visible-L0') input.choices[0] = { ...input.choices[0], targetRepresentation: 'raw', retentionLevel: 0 }
    else input.choices[0] = { ...input.choices[0], targetRepresentation: 'hidden', retentionLevel: 1 }
    expect(() => completeDecision(f.db, input)).toThrow()
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(f.input.taskStartActivityId)!.endActivityId).toBeNull()
  })

  it('rolls back plan/d/first choice and renewal interval changes when a later choice write fails', async () => {
    const f = await fresh(), choices = f.input.choices.map(choice => choice.blockNumber === 1 ? { ...choice, targetRepresentation: 'raw' as const, retentionLevel: 2 as const } : choice)
    const input = witnesses(captureDecisionEconomics(f.db, { ...f.capture, choices })), previous = f.db.prepare('SELECT * FROM session_statistics').get(), prepare = f.db.prepare.bind(f.db), failure = new Error('second choice failed')
    const spy = vi.spyOn(f.db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (sql === 'INSERT INTO decision_choices VALUES (?,?,?,?,?,?,?)') { const run = statement.run.bind(statement); vi.spyOn(statement, 'run').mockImplementation((...args: unknown[]) => { if (args[1] === 2) throw failure; return run(...args as never[]) }) }
      return statement
    })
    expect(() => completeDecision(f.db, input)).toThrow(failure); spy.mockRestore()
    expect(f.db.prepare('SELECT * FROM session_statistics').get()).toEqual(previous)
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    expect(f.db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=1').get()!.candidateMeasurementActivityId).toBe(BigInt(f.source.task.targets[0]!.interval.sample.activityId))
    expect(completeDecision(f.db, input).changed).toBe(true)
  })

  it('replays permanent authorization after late price/usage/exhaustion without querying current economics or requiring discarded reference addresses', async () => {
    const f = await fresh({}, true), result = completeDecision(f.db, f.input), later = f.foreground({ ...f.price, fixedCost: 100 }); f.finish(later)
    f.measure(896000)
    const replayInput = structuredClone(f.input) as any
    replayInput.economics.basisActivityId = 0; replayInput.economics.liveReferences = []
    replayInput.plan.inputHash = hash(77); replayInput.plan.planHash = hash(78)
    for (const route of replayInput.economics.routes) for (const comparison of route.comparisons) if (comparison.source.kind === 'call') comparison.source.callStartActivityId = 999999
    for (const span of replayInput.plan.coverage) span.ranges = [{ start: span.start, end: span.start + 1 }, { start: span.start + 1, end: span.end }]
    const prepare = f.db.prepare.bind(f.db), queries: string[] = []
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    expect(completeDecision(f.db, replayInput)).toEqual({ acceptance: result.acceptance, changed: false })
    // The sole historical mI reader may prove its old raw predecessor with <=bI. Only a
    // fresh activities tail or mutable economic query would re-capture/rejudge the decision.
    expect(queries.some(sql => /FROM (price_adoptions|price_tiers|quality_usage_totals|foreground_waiting_history|pending_applications)/.test(sql) || sql.includes('FROM activities ORDER BY activityId DESC LIMIT 1'))).toBe(false)
    expect(prepare('SELECT COUNT(*) n FROM authorized_applications').get()!.n).toBe(2n)
  })

  it('does not confuse immutable completed content conflicts with damaged stored source promises', async () => {
    const f = await fresh(), result = completeDecision(f.db, f.input)
    expect(() => completeDecision(f.db, { ...f.input, lowerTolerance: 0.2 } as CompleteDecision)).toThrow()
    const wrong = structuredClone(f.input) as any; wrong.economics.routes[0].comparisons[0].sharedPrefixTokens = 1
    expect(() => completeDecision(f.db, wrong)).toThrow('Conflicting completed ordered')
    const changedPlan = { ...f.input, plan: { ...f.input.plan!, planTokens: 51 } }
    expect(() => completeDecision(f.db, changedPlan)).toThrow('Conflicting completed plan')
    f.db.exec('PRAGMA foreign_keys=OFF'); f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(result.acceptance.planMeasurementActivityId!)
    let error: unknown; try { completeDecision(f.db, f.input) } catch (cause) { error = cause }
    expect((error as Error).name).toBe('Error'); expect((error as Error).message).toContain('Completed plan')
  })

  it('detaches strict complete input before callers mutate their Native arrays', async () => {
    const f = await fresh(), mutable = structuredClone(f.input) as any, detached = prepareCompleteDecision(mutable)
    mutable.plan.coverage[0].ranges[0].start++; mutable.choices.pop(); mutable.economics.routes.pop()
    expect(detached).toEqual(f.input)
    expect(completeDecision(f.db, detached).changed).toBe(true)
  })
})
