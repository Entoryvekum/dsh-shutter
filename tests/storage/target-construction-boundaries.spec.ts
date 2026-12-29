import { testSession } from '../test-session.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { constructionMaterial, targetConstructionFixture } from './target-construction-fixture.js'
import { constructTarget } from '../../src/storage/reconstruction/target-reconstruction.js'
import { prepareTargetReconstruction } from '../../src/storage/reconstruction/target-reconstruction-selection.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { finishForegroundCall, finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { adoptBefore } from '../../src/storage/maintenance/applications.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { JsonValue } from '../../src/storage/primitives.js'

afterEach(() => vi.restoreAllMocks())
const cache = { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' } as const
function sealThird(f: Awaited<ReturnType<typeof targetConstructionFixture>>) {
  const hash = Buffer.alloc(32, 3).toString('base64url'), end = f.session.append('user/message', createBlockEnd(readBlockTag(createBlockStart(3, hash))!), { surfaceOp: 'append' }); f.ordinary(end)
  return sealBlock(f.db, { blockNumber: blockNumber(3), endEvent: end, history: { tokens: 15000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } }).acceptance
}

describe('target reconstruction source boundaries', () => {
  it.each(['same-session', 'child'] as const)('retains a late unadopted context without moving the %s quality baseline', async mode => {
    const f = await targetConstructionFixture()
    try {
      const first = f.seals[0]!
      const raw = f.db.prepare('SELECT activityId FROM raw_events WHERE activityId<=? ORDER BY activityId DESC LIMIT 1').get(first.sealActivityId)!
      const late = acceptPrecheck(f.db, {
        context: { basisActivityId: activityBasis(first.sealActivityId), dependsOnActivityId: activityId(Number(raw.activityId)), inputTokens: 77, controlOverrides: null },
        history: { measurementActivityId: first.foregroundHistoryMeasurementActivityId }, blocks: [],
      }).acceptance.contextMeasurementActivityId
      const material = f.material(undefined, mode)
      const input = prepareTargetReconstruction(material)
      const t = f.target(mode === 'child' ? 'late-child' : f.paths.sessionId)
      constructTarget(t.db, t.paths, 'decision-meter', input)
      const query = "SELECT * FROM local_measurements WHERE kind='context' ORDER BY activityId"
      const rows = t.db.prepare(query).all()
      expect(rows).toEqual(f.db.prepare(query).all())
      expect(rows.find(row => row.activityId === BigInt(late))).toMatchObject({
        inputTokens: 77n, foregroundHistoryMeasurementActivityId: null, baselineMeasurementActivityId: null,
      })
      expect(rows.filter(row => row.baselineMeasurementActivityId === row.activityId)).toHaveLength(1)
      const facts = material.facts.map(fact => fact.kind === 'local-measurement' && fact.activityId === late
        ? { ...fact, measurement: { ...fact.measurement, foregroundHistoryMeasurementActivityId: first.foregroundHistoryMeasurementActivityId } } : fact)
      expect(() => prepareTargetReconstruction({ ...material, facts })).toThrow('history/baseline/task union')
    } finally { await f.close() }
  })

  it.each([{ mode: 'same-session', C: 0 }, { mode: 'child', C: 0 }, { mode: 'same-session', C: 3 }, { mode: 'child', C: 3 }] as const)('preserves the distinct $mode C=$C root rule and allocation holes', async ({ mode, C }) => {
    const f = await targetConstructionFixture()
    try {
      const parent = f.target('early-parent'), session = testSession(SessionId(parent.paths.sessionId))
      const prefix = [session.append('turn/start', { turn: 1 }), session.append('step/start', { turn: 1, step: 1 }),
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('pre-management 😀') }, { surfaceOp: 'append' }),
        session.append('step/end', { turn: 1, step: 1 }), session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
      initializeSession(parent.db, parent.paths, 'decision-meter', prepareInitialization({ rawEvents: prefix, routes: [{ provider: 'p', model: 'm', price: f.price }] }))
      parent.db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='activities'").run(1000n)
      const material = constructionMaterial(parent.db, prefix.slice(0, C), mode), input = prepareTargetReconstruction({ ...material,
        initialRoutes: mode === 'child' ? [{ provider: 'new', model: 'child', price: f.price }] : null }), t = f.target(mode === 'child' ? 'new-child' : parent.paths.sessionId)
      expect(input.boundary.T).toBeLessThan(input.boundary.source.enrollmentActivityId)
      const output = constructTarget(t.db, t.paths, 'decision-meter', input)
      expect(t.db.prepare('SELECT seq FROM raw_events ORDER BY seq').all()).toEqual(Array.from({ length: C }, (_, seq) => ({ seq: BigInt(seq) })))
      expect(t.db.prepare('SELECT * FROM blocks').all()).toEqual([])
      if (mode === 'child' && C === 3) {
        // Prepared is internal, not an alternate external source selector. Damage its final
        // unreferenced raw after preparation: a healthy shorter SQL prefix cannot prove C.
        for (const missingSeq of [C - 1, 1]) {
          const damaged = f.target('damaged-child'), removed = input.facts.find(fact => fact.kind === 'raw-event' && fact.raw.seq === missingSeq)!
          expect(() => constructTarget(damaged.db, damaged.paths, 'decision-meter', { ...input, facts: input.facts.filter(fact => fact !== removed) }))
            .toThrow('fixed complete raw prefix')
          expect(damaged.db.prepare("SELECT 1 FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").get()).toBeUndefined()
        }
      }
      if (mode === 'child') {
        expect(output.identity.enrollmentActivityId).toBe(1001)
        expect(t.db.prepare('SELECT provider,model FROM routes').all()).toEqual([{ provider: 'new', model: 'child' }])
        expect(t.db.prepare('SELECT activityId FROM price_adoptions').get()!.activityId).toBe(1002n)
      } else {
        expect(output.identity.enrollmentActivityId).toBe(material.boundary.source.enrollmentActivityId)
        expect(t.db.prepare('SELECT activityId FROM activities ORDER BY activityId').all()).toEqual(input.facts.map(fact => ({ activityId: BigInt(fact.activityId) })))
      }
      expect(t.db.prepare("SELECT typeof(seq) AS type,seq FROM sqlite_sequence WHERE name='activities'").get()).toEqual({ type: 'integer', seq: mode === 'child' ? 1002n : 1000n })
      expect(t.db.prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume').get()).toEqual({ pendingTokens: 0n, pendingMeasurements: 0n })
      if (mode === 'same-session') {
        const nextInput = prepareTargetReconstruction(constructionMaterial(t.db, input.rawPrefix)), next = f.target(t.paths.sessionId)
        expect(nextInput.boundary.S).toBeLessThan(nextInput.boundary.allocationFloor)
        constructTarget(next.db, next.paths, 'decision-meter', nextInput)
        expect(next.db.prepare("SELECT typeof(seq) AS type,seq FROM sqlite_sequence WHERE name='activities'").get()).toEqual({ type: 'integer', seq: 1000n })
      }
    } finally { await f.close() }
  })

  it('retains R01 unknown first crossing, R02 complete provider usage and independent partial local evidence', async () => {
    const f = await targetConstructionFixture()
    try {
      const rule = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
        { tierOrdinal: 1, lowerBoundTokens: 200, hitPrice: 0.2, missPrice: 0.4, outputPrice: 0.5 }] }
      const low = f.finish(f.foreground(rule, 100), 100); f.local(low.endActivityId, 100, null)
      const high = f.finish(f.foreground(rule, 300, 'unknown'), 300); f.local(high.endActivityId, 300)
      const unassociated = f.unassociated(true, {inputTokens:7,outputTokens:3})
      acceptProviderCallEntry(f.db, { dependsOnActivityId: unassociated.activityId, quantities: { uncachedInput: 7, cacheRead: 0, cacheWrite: 0, output: 3 } })
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT * FROM foreground_tier_boundaries').all()).toEqual(f.db.prepare('SELECT * FROM foreground_tier_boundaries').all())
      expect(t.db.prepare('SELECT supportStatus,normalMissTokens FROM foreground_tier_boundaries').get()).toEqual({ supportStatus: 'unknown', normalMissTokens: null })
      expect(t.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput FROM provider_measurements WHERE dependsOnActivityId=?').get(unassociated.activityId))
        .toEqual({ priceActivityId: null, tierOrdinal: null, uncachedInput: 7n })
      expect(t.db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all()).toEqual(f.db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all())
      expect(t.db.prepare('SELECT * FROM local_prefixes ORDER BY entryActivityId').all()).toEqual(f.db.prepare('SELECT * FROM local_prefixes ORDER BY entryActivityId').all())
    } finally { await f.close() }
  })

  it('keeps historical NULL end participation and permits newly recoverable local pending without filling old evidence', async () => {
    const f = await targetConstructionFixture()
    try {
      const call = f.foreground(), end = finishForegroundCall(f.db, { startActivityId: call.startActivityId, source: 'continuous-recovery', inputTokens: null,
        pullObserved: null, end: { kind: 'abandoned', terminal: { error: 'lost owner, no observed provider material' } } }).acceptance
      const input = prepareTargetReconstruction(f.material()), t = f.target()
      expect(f.db.prepare("SELECT 1 FROM pending_call_calculations WHERE callStartActivityId=? AND calculator='local'").get(call.startActivityId)).toBeUndefined()
      constructTarget(t.db, t.paths, 'decision-meter', input)
      expect(t.db.prepare('SELECT endPullObserved,endActivityId FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)).toEqual({ endPullObserved: null, endActivityId: BigInt(end.endActivityId) })
      expect(t.db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(call.startActivityId)).toEqual([{ calculator: 'local' }, { calculator: 'provider' }])
      expect(t.db.prepare("SELECT 1 FROM local_measurements WHERE kind='call' AND dependsOnActivityId=?").get(end.endActivityId)).toBeUndefined()
    } finally { await f.close() }
  })

  it('keeps A→B→A adoptions and late original-tier prefixes independent of provider whole-input classification', async () => {
    const f = await targetConstructionFixture()
    try {
      const A = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 },
        { tierOrdinal: 1, lowerBoundTokens: 200, hitPrice: 0.2, missPrice: 0.4, outputPrice: 0.5 }] }
      const first = f.foreground(A, 100), firstEnd = f.finish(first, 100)
      const B = { fixedCost: 1, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.3, missPrice: 0.7, outputPrice: 0.9 }] }
      f.finish(f.foreground(B, 100), 100, false)
      const third = f.foreground(A, 300), thirdEnd = f.finish(third, 300)
      f.local(thirdEnd.endActivityId, 300)
      acceptProviderCallEntry(f.db, { dependsOnActivityId: thirdEnd.endActivityId, quantities: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 2 } })
      f.local(firstEnd.endActivityId, 100)
      acceptProviderCallEntry(f.db, { dependsOnActivityId: firstEnd.endActivityId, quantities: { uncachedInput: 250, cacheRead: 0, cacheWrite: 0, output: 4 } })
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all()).toEqual(f.db.prepare('SELECT * FROM price_adoptions ORDER BY activityId').all())
      expect(first.originalPriceActivityId).not.toBe(third.originalPriceActivityId)
      for (const table of ['local_prefixes', 'provider_prefixes', 'quality_usage_totals', 'call_accounting_counts']) {
        expect(t.db.prepare('SELECT * FROM '+table).all()).toEqual(f.db.prepare('SELECT * FROM '+table).all())
      }
      expect(t.db.prepare("SELECT tierOrdinal FROM local_measurements WHERE kind='call' AND dependsOnActivityId=?").get(firstEnd.endActivityId)).toEqual({ tierOrdinal: 0n })
      expect(t.db.prepare('SELECT tierOrdinal FROM provider_measurements WHERE dependsOnActivityId=?').get(firstEnd.endActivityId)).toEqual({ tierOrdinal: 1n })
    } finally { await f.close() }
  })

  it('installs real original instruction identities and ignores parent mutations after the fixed material was detached', async () => {
    const f = await targetConstructionFixture()
    try {
      // The worker currently owns instruction writes. This explicit typed source counterpart
      // supplies their genuine PK/FK grammar, not a public command or lifecycle demonstration.
      const silence = f.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid
      f.db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,?)").run(silence, canonicalJson({ test: 'typed instruction source' }))
      const resume = f.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid
      f.db.prepare("INSERT INTO maintenance_instructions VALUES (?,'resume',?,NULL,NULL)").run(resume, silence)
      const input = prepareTargetReconstruction(f.material()), target = f.target(), S = input.boundary.S
      f.user('future raw outside fixed source'); f.foreground({ fixedCost: 5, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 9, missPrice: 10, outputPrice: 11 }] })
      constructTarget(target.db, target.paths, 'decision-meter', input)
      expect(target.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId).toBe(BigInt(S))
      expect(target.db.prepare('SELECT * FROM maintenance_instructions ORDER BY activityId').all()).toEqual(f.db.prepare('SELECT * FROM maintenance_instructions ORDER BY activityId').all())
      expect(target.db.prepare('SELECT MAX(seq) AS seq FROM raw_events').get()!.seq).toBe(BigInt(input.boundary.C - 1))
      expect(target.db.prepare('SELECT fixedCost FROM price_adoptions WHERE fixedCost=5').get()).toBeUndefined()
    } finally { await f.close() }
  })

  it('cuts end/a/completion at their real accepted positions rather than inheriting the parent final application state', async () => {
    const f = await targetConstructionFixture()
    try {
      const d = f.complete().d, unadopted = prepareTargetReconstruction(f.material())
      const adoption = adoptBefore(f.db, f.reading(d)).acceptance
      const first = f.receipt(d), C = rawCut(f.session.seq); f.receipt(d)
      const partial = prepareTargetReconstruction(f.material(C)), complete = prepareTargetReconstruction(f.material())
      const old = f.target(), cut = f.target(), full = f.target()
      constructTarget(old.db, old.paths, 'decision-meter', unadopted)
      expect(old.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(d))
        .toEqual({ beforeMeasurementActivityId: null, beforeAdoptionActivityId: null })
      constructTarget(cut.db, cut.paths, 'decision-meter', partial)
      expect(cut.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(d))
        .toEqual({ beforeMeasurementActivityId: BigInt(adoption.measurementActivityId), beforeAdoptionActivityId: BigInt(adoption.adoptionActivityId) })
      expect(cut.db.prepare('SELECT activityId FROM replacement_receipts').all()).toEqual([{ activityId: BigInt(first.acceptance.raw.activityId) }])
      expect(cut.db.prepare('SELECT * FROM compression_completions').all()).toEqual([])
      expect(cut.db.prepare('SELECT blockNumber FROM pending_applications WHERE decisionActivityId=?').all(d)).toEqual([{ blockNumber: 1n }])
      constructTarget(full.db, full.paths, 'decision-meter', complete)
      expect(full.db.prepare('SELECT * FROM pending_applications').all()).toEqual([])
      expect(full.db.prepare('SELECT * FROM compression_completions').all()).toEqual(f.db.prepare('SELECT * FROM compression_completions').all())
    } finally { await f.close() }
  })

  it('keeps an ordinary public SDK rewrite as raw only, without turning it into a receipt or a new original member', async () => {
    const f = await targetConstructionFixture()
    try {
      const original = f.session.surface.nodes[0]!, event = f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('SDK system prompt replacement 😀') },
        { surfaceOp: { op: 'replace', startSeq: original, endSeq: original }, sourceEventSeqs: [original] })
      const accepted = f.ordinary(event).acceptance.raw, t = f.target()
      constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT eventType,eventHash FROM raw_events WHERE activityId=?').get(accepted.activityId)).toEqual({ eventType: event.type, eventHash: accepted.eventHash })
      expect(t.db.prepare('SELECT * FROM block_sources WHERE seq=?').get(event.seq)).toBeUndefined()
      expect(t.db.prepare('SELECT * FROM replacement_receipts WHERE activityId=?').get(accepted.activityId)).toBeUndefined()
      expect(t.db.prepare('SELECT * FROM block_sources ORDER BY seq').all()).toEqual(f.db.prepare('SELECT * FROM block_sources ORDER BY seq').all())
    } finally { await f.close() }
  })

  it.each(['reduced', 'minimal'] as const)('retains final visible %s ratings and the original before/after control lineage', async representation => {
    const f = await targetConstructionFixture()
    try {
      const choices = f.input.targets.map(target => ({ blockNumber: target.blockNumber,
        hash: String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash), targetRepresentation: representation, retentionLevel: 4 as const }))
      const d = representation === 'reduced' ? f.complete(choices).d : f.authorizeFromReduced(choices)
      if (representation === 'reduced') adoptBefore(f.db, f.reading(d))
      f.receipt(d); f.receipt(d)
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT representation,rating.retentionLevel FROM blocks AS block JOIN block_ratings AS rating ON rating.activityId=block.currentRatingActivityId AND rating.blockNumber=block.number WHERE block.summaryActivityId IS NOT NULL ORDER BY block.number').all())
        .toEqual([{ representation, retentionLevel: 4n }, { representation, retentionLevel: 4n }])
      expect(t.db.prepare('SELECT * FROM compression_completions').all()).toEqual(f.db.prepare('SELECT * FROM compression_completions').all())
      expect(t.db.prepare('SELECT * FROM local_measurements ORDER BY activityId').all()).toEqual(f.db.prepare('SELECT * FROM local_measurements ORDER BY activityId').all())
    } finally { await f.close() }
  })

  it('keeps a lost old-period start and late provider bill out of the reconstructed after quality period', async () => {
    const f = await targetConstructionFixture()
    try {
      // The abandoned intent has no live stream owner. This domain-history test does not
      // assert that a live foreground execution may overlap a replacement baseline.
      const lost = f.foreground(), { d } = f.authorize(); f.receipt(d); f.receipt(d)
      const end = finishForegroundCall(f.db, { startActivityId: lost.startActivityId, source: 'continuous-recovery', inputTokens: 100, pullObserved: true,
        end: { kind: 'abandoned', terminal: {responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'usage',usage:{inputTokens:100,outputTokens:3}}]}]}}  } }).acceptance
      acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 3 } })
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual([])
      expect(t.db.prepare('SELECT * FROM provider_prefixes ORDER BY entryActivityId').all()).toEqual(f.db.prepare('SELECT * FROM provider_prefixes ORDER BY entryActivityId').all())
      expect(t.db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all()).toEqual(f.db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all())
    } finally { await f.close() }
  })

  it('rebuilds signed member contributions and real open-block/tool protection without changing sample identities', async () => {
    const f = await targetConstructionFixture({ openTool: true })
    try {
      f.closeTool('signed')
      sealThird(f)
      const start = f.session.append('user/message', createBlockStart(4, Buffer.alloc(32, 4).toString('base64url')), { surfaceOp: 'append' }); f.ordinary(start)
      f.user('actual original after start4 😀')
      const input = prepareTargetReconstruction(f.material()), t = f.target()
      constructTarget(t.db, t.paths, 'decision-meter', input)
      expect(t.db.prepare('SELECT hash,startTagSeq,sealActivityId FROM blocks WHERE number=4').get()).toEqual({ hash: Buffer.alloc(32, 4).toString('base64url'), startTagSeq: BigInt(start.seq), sealActivityId: null })
      expect(t.db.prepare('SELECT * FROM tool_calls').all()).toEqual(f.db.prepare('SELECT * FROM tool_calls').all())
      expect(t.db.prepare('SELECT * FROM economic_intervals ORDER BY measurementActivityId').all()).toEqual(f.db.prepare('SELECT * FROM economic_intervals ORDER BY measurementActivityId').all())
      expect(t.db.prepare('SELECT compressibleTokens FROM session_statistics').get()).toEqual(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get())
      const signed = t.db.prepare('SELECT rawContextTokens-reducedContextTokens AS delta FROM block_measurements WHERE activityId IN (?,?) ORDER BY blockNumber')
        .all(...input.facts.filter(fact => fact.kind === 'block-measurement' && fact.sample.rawContextTokens === 300).map(fact => fact.activityId))
      expect(signed).toEqual([{ delta: 100n }, { delta: -100n }])
    } finally { await f.close() }
  })

  it('distinguishes 70K total unprepared volume from 20K unprotected waiting using original first samples', async () => {
    const f = await targetConstructionFixture()
    try {
      sealThird(f)
      const start4 = createBlockStart(4, Buffer.alloc(32, 4).toString('base64url')); f.ordinary(f.session.append('user/message', start4, { surfaceOp: 'append' }))
      f.ordinary(f.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'protect fourth' }] }), { surfaceOp: 'append' }))
      const end4 = f.session.append('user/message', createBlockEnd(readBlockTag(start4)!), { surfaceOp: 'append' }); f.ordinary(end4)
      sealBlock(f.db, { blockNumber: blockNumber(4), endEvent: end4, history: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } })
      const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
      acceptPrecheck(f.db, { context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens: 100000, controlOverrides: null },
        history: { dependsOnActivityId: fixed.dependsOnActivityId!, reading: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } },
        blocks: [3, 4].map(number => ({ blockNumber: blockNumber(number), sourceRepresentation: 'raw', ratingActivityId: null, rawContextTokens: number === 3 ? 20000 : 50000,
          reducedContextTokens: null, minimalContextTokens: null, hiddenContextTokens: 0, prefixContextTokens: 0 })) })
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(t.db.prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume').get()).toEqual({ pendingTokens: 70000n, pendingMeasurements: 0n })
      expect(t.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()).toEqual({ unpreparedWaitingTokens: 20000n })
      expect(t.db.prepare('SELECT volumeMeasurementActivityId IS NOT NULL AS measured,unpreparedMeasurementActivityId IS NOT NULL AS waiting FROM blocks WHERE number=4').get()).toEqual({ measured: 1n, waiting: 0n })
    } finally { await f.close() }
  })

  it('supplements a complete T-after summary and preserves an unended response-only repair with its original price while discarding its cache reference', async () => {
    const f = await targetConstructionFixture()
    try {
      const seal = sealThird(f), basis = f.material().boundary.S
      const task = beginSummaryBatch(f.db, { kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: basis, instruction: 'fixed third summary', blockNumbers: [blockNumber(3)] })!
      const start = beginMaintenanceCall(f.db, { taskStartActivityId: task.batchStartActivityId, route: { provider: 'p', model: 'm' }, price: f.price, generationOptions: {}, baseCallStartActivityId: null,
        parts: [{ payload: 'actual fixed task input' }], cacheInput: cache })
      const response = JSON.parse(canonicalJson(createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'actual reusable output' }] }))) as JsonValue
      const end = finishMaintenanceCall(f.db, { startActivityId: start.startActivityId, endKind: 'complete', pullObserved: true,
        response: { streamOutcome: { finish: { kind: 'stop' } }, assembledResponse: [{ type: 'text', text: 'actual reusable output' }], replayMessage: response, retainedToolCalls: [] } }).acceptance
      const C = rawCut(f.session.seq)
      f.ordinary(f.session.append('user/message', createBlockStart(4, Buffer.alloc(32, 4).toString('base64url')), { surfaceOp: 'append' }))
      f.user('excluded frontier')
      const unrelated = f.foreground(); f.finish(unrelated)
      const repair = beginMaintenanceCall(f.db, { taskStartActivityId: task.batchStartActivityId, route: { provider: 'repair', model: 'engine' }, price: { ...f.price, fixedCost: 3 }, generationOptions: {},
        baseCallStartActivityId: start.startActivityId, parts: [{ responseEndActivityId: end.endActivityId }], cacheInput: { ...cache, referenceStatus: 'observed', referenceInputHash: Buffer.alloc(32, 8).toString('base64url'), sharedPrefixTokens: 5 } })
      const partial = prepareTargetReconstruction(f.material(C)), first = f.target()
      constructTarget(first.db, first.paths, 'decision-meter', partial)
      expect(first.db.prepare('SELECT baseCallStartActivityId,endActivityId FROM maintenance_calls WHERE startActivityId=?').get(repair.startActivityId)).toEqual({ baseCallStartActivityId: BigInt(start.startActivityId), endActivityId: null })
      expect(first.db.prepare('SELECT 1 FROM foreground_requests WHERE startActivityId=?').get(unrelated.startActivityId)).toBeUndefined()
      expect(first.db.prepare('SELECT fixedCost FROM price_adoptions WHERE activityId=?').get(repair.originalPriceActivityId)).toEqual({ fixedCost: 3 })
      // These are controlled original narrow comparison values, not a claim that Native
      // proved their relationship to the discarded foreground input in this SQL test.
      expect(first.db.prepare('SELECT referenceStatus,referenceInputHash,sharedPrefixTokens,estimationRule FROM call_cache_inputs WHERE callStartActivityId=?').get(repair.startActivityId))
        .toEqual({ referenceStatus: 'observed', referenceInputHash: Buffer.alloc(32, 8).toString('base64url'), sharedPrefixTokens: 5n, estimationRule: 'ideal-prefix-v1' })
      const validation = recordSummaryValidation(f.db, { callEndActivityId: end.endActivityId, diagnostic: null, targets: [{ blockNumber: blockNumber(3), status: 'accepted', reason: null }] })
      const completed = completeSummary(f.db, { batchStartActivityId: task.batchStartActivityId, results: [{ blockNumber: blockNumber(3), reduced: 'r3', minimal: 'm3', retentionLevel: 0,
        acceptedAtValidationActivityId: validation.validationActivityId, audit: auditFixture(3, Buffer.alloc(32, 3).toString('base64url'), 'r3', 'm3', 0) }] }).acceptance
      const whole = prepareTargetReconstruction(f.material(C)), second = f.target()
      expect(completed.completionActivityId).toBeGreaterThan(whole.boundary.T)
      constructTarget(second.db, second.paths, 'decision-meter', whole)
      expect(second.db.prepare('SELECT summaryActivityId,currentRatingActivityId FROM blocks WHERE number=3').get()).toEqual({ summaryActivityId: BigInt(completed.completionActivityId), currentRatingActivityId: BigInt(completed.completionActivityId) })
      expect(second.db.prepare('SELECT summarizedBlocks FROM session_statistics').get()).toEqual({ summarizedBlocks: 3n })
      expect(second.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { await f.close() }
  })

  it('rolls back a late actual SQL failure and leaves the source and empty target schema unchanged', async () => {
    const f = await targetConstructionFixture()
    try {
      const end = f.finish(f.foreground()); acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 3 } })
      const prepared = prepareTargetReconstruction(f.material()), source = canonicalJson(prepared), t = f.target(), prepare = t.db.prepare.bind(t.db), statements: string[] = [], exec = t.db.exec.bind(t.db)
      vi.spyOn(t.db, 'exec').mockImplementation(sql => { statements.push(sql); return exec(sql) })
      const failure = new Error('controlled SQL insertion failure')
      const injection = vi.spyOn(t.db, 'prepare').mockImplementation(sql => { if (sql.startsWith('INSERT INTO provider_measurements')) throw failure; return prepare(sql) })
      expect(() => constructTarget(t.db, t.paths, 'decision-meter', prepared)).toThrow(failure)
      expect(statements.filter(sql => /^(BEGIN|ROLLBACK|COMMIT)/.test(sql))).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK'])
      injection.mockRestore()
      expect(t.db.prepare("SELECT 1 FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").get()).toBeUndefined()
      expect(canonicalJson(prepareTargetReconstruction(f.material()))).toBe(source)
      constructTarget(t.db, t.paths, 'decision-meter', prepared)
      expect(t.db.prepare('SELECT * FROM provider_measurements').all()).toEqual(f.db.prepare('SELECT * FROM provider_measurements').all())
    } finally { await f.close() }
  })
})
