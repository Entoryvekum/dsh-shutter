import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { readPrecheckTargets, preparePrecheckTargets } from '../../src/storage/maintenance/precheck-targets.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch, completeSummary, recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { summaryBatches } from '../../src/runtime/summary-batches.js'
import { decisionTaskFixture } from './decision-task-fixture.js'
import { overviewFixture } from './overview-fixture.js'
import { auditFixture } from '../preparation-record-fixture.js'

const fixtures: {close():Promise<void>}[] = []
async function fixture(options: Parameters<typeof decisionTaskFixture>[0] = {}) { const f = await decisionTaskFixture(options); fixtures.push(f); return f }
afterEach(async () => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.close() })

/** Native/model readings below are controlled counterparts. Public raw/seal, actual
 * summary, context/sample/expiry and volume/interval transactions are real commands. */
describe('fixed ordinary-context execution target selections', () => {
  it.for([-200, 200])('refreshes old-I preparation aggregates without adopting a newer seal or its signed sample %i', async (delta) => {
    const f = await fixture({ count: 1 })
    const input = { contextMeasurementActivityId: f.accepted.contextMeasurementActivityId, purpose: 'samples' as const }
    const original = readPrecheckTargets(f.db, input)
    const tag = createBlockStart(2, Buffer.alloc(32, 2).toString('base64url'))
    // The fixture already has the real B2 start; only its genuine body/end and seal are new.
    f.ordinary(f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('later sealed block') }, { surfaceOp: 'append' }))
    const end = f.session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' })
    f.ordinary(end)
    sealBlock(f.db, { blockNumber: blockNumber(2), endEvent: end, history: {
      tokens: 5000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0,
    } })
    const later = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    const reading = { context: { basisActivityId: later.basisActivityId, dependsOnActivityId: later.dependsOnActivityId!, inputTokens: 300, controlOverrides: null },
      history: { dependsOnActivityId: later.dependsOnActivityId!, reading: {
        tokens: 5000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0,
      } } }
    const newer = acceptPrecheck(f.db, { ...reading, blocks: [] }).acceptance
    expect(readPrecheckTargets(f.db, { ...input, contextMeasurementActivityId: newer.contextMeasurementActivityId }))
      .toMatchObject({ statistics: { sealedBlocks: 2, summarizedBlocks: 1 }, volume: { pendingMeasurements: 1 } })
    const scoped = () => readPrecheckTargets(f.db, input)
    expect(scoped()).toMatchObject({ statistics: original.statistics, volume: original.volume, blocks: [] })
    // Both signs are real first samples. Neither may affect an earlier fixed input.
    acceptPrecheck(f.db, { ...reading, blocks: [{ blockNumber: blockNumber(2), sourceRepresentation: 'raw', ratingActivityId: null,
      rawContextTokens: 500 + delta, hiddenContextTokens: 500, reducedContextTokens: null, minimalContextTokens: null, prefixContextTokens: 0 }] })
    expect(scoped()).toMatchObject({ statistics: original.statistics, volume: original.volume, blocks: [] })
    const plan = f.db.prepare('EXPLAIN QUERY PLAN SELECT number FROM blocks WHERE sealActivityId>? LIMIT 1').all(later.basisActivityId)
    expect(plan.map(row => String(row.detail)).join('\n')).toMatch(/SEARCH blocks USING.*sealActivityId/)
  })

  it('retains original continuous samples rather than later complete measurements and separates read tail from original bI', async () => {
    const f = await fixture(), original = f.accepted.samples
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    const later = acceptPrecheck(f.db, { context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens: 320, controlOverrides: null },
      history: { measurementActivityId: f.accepted.foregroundHistoryMeasurementActivityId }, blocks: original.map(sample => ({ blockNumber: sample.blockNumber, sourceRepresentation: sample.sourceRepresentation,
        ratingActivityId: sample.ratingActivityId, rawContextTokens: 140, reducedContextTokens: 80, minimalContextTokens: 40, hiddenContextTokens: 20, prefixContextTokens: 15 })) }).acceptance
    const before = f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n, input = { contextMeasurementActivityId: later.contextMeasurementActivityId, purpose: 'economic' as const }
    const value = readPrecheckTargets(f.db, input)
    if (value.purpose !== 'economic') throw new Error('Actual selector lost its purpose')
    expect(value.context.basisActivityId).toBe(fixed.basisActivityId); expect(value.basisActivityId).toBeGreaterThan(value.context.activityId)
    expect(value.rawEnd).toBe(f.session.seq); expect(value.missing).toEqual([])
    expect(value.candidates.map(target => target.interval.sample)).toEqual(original)
    expect(value.candidates.map(target => target.block.block.sample!.activityId)).toEqual(later.samples.map(sample => sample.activityId))
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM activities').get()!.n).toBe(before)
    const detached = preparePrecheckTargets(input); input.contextMeasurementActivityId = activityId(999999); expect(detached.contextMeasurementActivityId).toBe(later.contextMeasurementActivityId)
  })

  it('selects newly expired L1 prepared blocks only after real context/history acceptance, with same-I mI reuse and independent new sample A', async () => {
    const f = await fixture({ retention: 1 }), first = readPrecheckTargets(f.db, { contextMeasurementActivityId: f.accepted.contextMeasurementActivityId, purpose: 'economic' })
    expect(first).toMatchObject({ candidates: [], missing: [] })
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] }), reading = { context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens: 300, controlOverrides: null },
      history: { dependsOnActivityId: fixed.dependsOnActivityId!, reading: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } } }
    const ordinary = acceptPrecheck(f.db, { ...reading, blocks: [] }).acceptance, selected = readPrecheckTargets(f.db, { contextMeasurementActivityId: ordinary.contextMeasurementActivityId, purpose: 'economic' })
    if (selected.purpose !== 'economic') throw new Error('Actual economic selector lost its purpose')
    expect(selected.missing.map(target => target.block.blockNumber)).toEqual([1, 2]); expect(selected.candidates).toEqual([])
    expect(selected.missing.every(target => target.block.expiryActivityId !== null)).toBe(true)
    const accepted = acceptPrecheck(f.db, { ...reading, blocks: selected.missing.map(target => ({ blockNumber: target.block.blockNumber, sourceRepresentation: 'raw', ratingActivityId: target.block.rating!.activityId,
      rawContextTokens: 120, reducedContextTokens: 60, minimalContextTokens: 30, hiddenContextTokens: 10, prefixContextTokens: 5 })) }).acceptance
    expect(accepted.contextMeasurementActivityId).toBe(ordinary.contextMeasurementActivityId); expect(new Set(accepted.samples.map(sample => sample.activityId)).size).toBe(2)
    expect(accepted.samples.every(sample => sample.activityId > ordinary.contextMeasurementActivityId)).toBe(true)
    const final = readPrecheckTargets(f.db, { contextMeasurementActivityId: ordinary.contextMeasurementActivityId, purpose: 'economic' })
    expect(final).toMatchObject({ missing: [], candidates: accepted.intervals.map(interval => ({ interval })) })
  })

  it('selects only the pending seals at the first 64K input, then switches to signed first volumes', async () => {
    const f = await overviewFixture()
    fixtures.push(f)
    function position(number: number, inputTokens: number) {
      const seal = f.sealed(number)
      const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
      const accepted = acceptPrecheck(f.db, {
        context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens, controlOverrides: null },
        history: { measurementActivityId: seal.foregroundHistoryMeasurementActivityId }, blocks: [],
      }).acceptance
      return { seal, fixed, contextMeasurementActivityId: accepted.contextMeasurementActivityId }
    }
    const first = position(1, 63999)
    expect(readPrecheckTargets(f.db, { purpose: 'batches', contextMeasurementActivityId: first.contextMeasurementActivityId }))
      .toMatchObject({ initial: null, pending: [] })
    const threshold = position(2, 64000)
    const third = position(3, 100000)
    const last = position(4, 140000)
    const targets = readPrecheckTargets(f.db, { purpose: 'batches', contextMeasurementActivityId: last.contextMeasurementActivityId })
    if (targets.purpose !== 'batches') throw new Error('Expected recovery selection')
    expect(targets.initial).toEqual({
      context: { basisActivityId: threshold.fixed.basisActivityId },
      sourceEndActivityId: threshold.seal.sealActivityId, blockNumbers: [1, 2],
    })
    expect(targets.pending).toMatchObject([
      { blockNumber: 3, volume: { context: { activityId: third.contextMeasurementActivityId }, rawEnd: third.fixed.rawEnd } },
      { blockNumber: 4, volume: { context: { activityId: last.contextMeasurementActivityId }, rawEnd: last.fixed.rawEnd } },
    ])
    const suffix = readPrecheckTargets(f.db, { purpose: 'batches', afterSeal: threshold.seal.sealActivityId, contextMeasurementActivityId: last.contextMeasurementActivityId })
    expect(suffix).toMatchObject({ initial: null, pending: targets.pending })
    expect(() => preparePrecheckTargets({ purpose: 'samples', afterSeal: threshold.seal.sealActivityId, contextMeasurementActivityId: last.contextMeasurementActivityId })).toThrow()
    const measure = vi.fn(async () => 32000)
    const batches = summaryBatches(targets, new AbortController().signal, measure)
    expect((await batches.next()).value).toEqual(targets.initial)
    expect(measure).not.toHaveBeenCalled()
    expect((await batches.next()).value).toMatchObject({ blockNumbers: [3, 4], sourceEndActivityId: last.seal.sealActivityId })
    expect(measure).toHaveBeenCalledTimes(2)
    expect((await batches.next()).done).toBe(true)
  })

  it('preserves negative volume, includes the crossing seal and never carries surplus into the tail', async () => {
    const pending = [63000, -1000, 1000, 1000, 74000, 54000].map((volume, index) => ({
      blockNumber: blockNumber(index + 1), sealActivityId: activityId(index + 10), volume,
    }))
    const batches = summaryBatches({ initial: null, pending }, new AbortController().signal)
    const results = []
    for await (const batch of batches) results.push(batch)
    expect(results.map(batch => batch.blockNumbers)).toEqual([[1,2,3,4],[5]])
    expect(results.map(batch => batch.sourceEndActivityId)).toEqual([13,14])
  })

  it('uses 70K all-volume including protected blocks while only 20K unprepared waiting contributes, then reads no old missing/member history', async () => {
    const f = await fixture({ count: 1 })
    for (let number = 2; number <= 4; number++) {
      const tag = createBlockStart(number, Buffer.alloc(32, number).toString('base64url'))
      if (number !== 2) f.ordinary(f.session.append('user/message', tag, { surfaceOp: 'append' }))
      if (number === 3) f.user('protect this real unprepared block')
      f.ordinary(f.session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('actual unprepared content') }, { surfaceOp: 'append' }))
      const end = f.session.append('user/message', createBlockEnd(readBlockTag(tag)!), { surfaceOp: 'append' }); f.ordinary(end)
      sealBlock(f.db, { blockNumber: blockNumber(number), endEvent: end, history: { tokens: number * 5000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } })
    }
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] }), reading = { context: { basisActivityId: fixed.basisActivityId, dependsOnActivityId: fixed.dependsOnActivityId!, inputTokens: 70000, controlOverrides: null },
      history: { dependsOnActivityId: fixed.dependsOnActivityId!, reading: { tokens: 20000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } } }
    const first = acceptPrecheck(f.db, { ...reading, blocks: [] }).acceptance, missing = readPrecheckTargets(f.db, { contextMeasurementActivityId: first.contextMeasurementActivityId, purpose: 'samples' })
    if (missing.purpose !== 'samples') throw new Error('Actual volume selector lost its purpose')
    expect(missing.blocks.map(target => target.block.blockNumber)).toEqual([2, 3, 4]); expect(missing.blocks[1]!.block.protection.latestUserInputActivityId).not.toBeNull()
    acceptPrecheck(f.db, { ...reading, blocks: missing.blocks.map(target => ({ blockNumber: target.block.blockNumber, sourceRepresentation: 'raw', ratingActivityId: null,
      rawContextTokens: 70000, reducedContextTokens: null, minimalContextTokens: null, hiddenContextTokens: target.block.blockNumber === 3 ? 20000 : target.block.blockNumber === 4 ? 50000 : 70000, prefixContextTokens: 0 })) })
    const queries: string[] = [], prepare = f.db.prepare.bind(f.db)
    vi.spyOn(f.db, 'prepare').mockImplementation(sql => { queries.push(sql); return prepare(sql) })
    const ready = readPrecheckTargets(f.db, { contextMeasurementActivityId: first.contextMeasurementActivityId, purpose: 'samples' })
    expect(ready).toMatchObject({ blocks: [], volume: { pendingTokens: 70000, pendingMeasurements: 0 }, statistics: { unpreparedWaitingTokens: 20000 } })
    const query = queries.find(sql => sql.includes('INDEXED BY blocks_missing_volume'))!, plan = prepare('EXPLAIN QUERY PLAN ' + query).all({ ':basis': fixed.basisActivityId }).map(row => String(row.detail)).join('\n')
    for (const index of ['blocks_missing_volume', 'blocks_unexpired', 'blocks_missing_candidate', 'block_measurements_complete']) expect(plan).toContain(index)
    expect(plan).not.toMatch(/SCAN block_measurements|SCAN blocks(?:$|\n)/)
    expect(queries.filter(sql => sql !== query).join('\n')).not.toMatch(/block_sources|tool_calls|block_measurements|FROM blocks WHERE number=/)
    const all = readPrecheckTargets(f.db, { contextMeasurementActivityId: first.contextMeasurementActivityId, purpose: 'summary' })
    expect(all).toMatchObject({ blockNumbers: [2, 3, 4], sourceEndActivityId: expect.any(Number) })
    const targets = readPrecheckTargets(f.db, { purpose: 'batches', contextMeasurementActivityId: first.contextMeasurementActivityId })
    if (targets.purpose !== 'batches') throw new Error('Expected recovery selection')
    expect(targets.pending.map(target => target.volume)).toEqual([0, 50000, 20000])
    const batches = summaryBatches(targets, new AbortController().signal)
    expect((await batches.next()).value).toMatchObject({blockNumbers:[2,3,4]})
    expect((await batches.next()).done).toBe(true)
  })

  it('does not turn a later real raw prefix into this input, and rejects bad ingress while keeping managed queries healthy', async () => {
    const f = await fixture(), input = { contextMeasurementActivityId: f.accepted.contextMeasurementActivityId, purpose: 'economic' as const }, selected = readPrecheckTargets(f.db, input)
    expect(() => preparePrecheckTargets({ ...input, all: true } as never)).toThrow(TypeError)
    expect(() => readPrecheckTargets(f.db, { ...input, contextMeasurementActivityId: f.call.startActivityId })).toThrow('ordinary context')
    f.ordinary(f.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'later real input' }] }), { surfaceOp: 'append' }))
    const later=readPrecheckTargets(f.db,input)
    expect(later.context).toEqual(selected.context);expect(later.rawEnd).toBe(selected.rawEnd);expect(later.basisActivityId).toBeGreaterThan(selected.basisActivityId)
    expect(later).toMatchObject({purpose:'economic',candidates:selected.purpose==='economic' ? selected.candidates : []})
  })

  it('continues the original I after a real followup while BG waits outside Ordered, using only late-initial summary as a new hypothesis',async()=>{
    const f=await overviewFixture();fixtures.push(f)
    const sealed=f.sealed(1)
    f.ordinary(f.session.append('user/message',createBlockStart(2,Buffer.alloc(32,2).toString('base64url')),{surfaceOp:'append'}))
    f.ordinary(f.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'original current block2'}]}),{surfaceOp:'append'}))
    const ordered=new OrderedSession(),network=Promise.withResolvers<void>(),first=await ordered.reserve(()=>rawCut(f.session.seq),cut=>{
      const fixed=captureContext(f.db,{rawEnd:cut,blockNumbers:[]}),reading={context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:300,controlOverrides:null},
        history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:6000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:cut,anchorOffset:0}}}
      const ordinary=acceptPrecheck(f.db,{...reading,blocks:[]}).acceptance,targets=readPrecheckTargets(f.db,{contextMeasurementActivityId:ordinary.contextMeasurementActivityId,purpose:'samples'})
      return {reading,ordinary,targets,cut,fixed}
    })
    if(first.targets.purpose!=='samples') throw new Error('Original unprepared source selection')
    const original=first.targets.blocks[0]!,batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:sealed.sealActivityId,basisActivityId:first.fixed.basisActivityId,instruction:'real pending BG',blockNumbers:[blockNumber(1)]})!
    const call=beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'real fixed BG input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    let completed=false
    const background=(async()=>{await network.promise;return ordered.reserve(()=>undefined,()=>{
      const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'actual scripted summary'}],replayMessage:null,retainedToolCalls:null}}).acceptance
      const checked=recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
      const result=completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:[{blockNumber:blockNumber(1),acceptedAtValidationActivityId:checked.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(1,original.block.hash!)}]}).acceptance
      completed=true;return result
    })})()
    void background.catch(()=>undefined)
    try {
      // The network owner is outside Ordered: this actual notification/raw acceptance
      // must complete while the same original I continues to wait for BG.
      await ordered.reserve(()=>f.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'real followup while BG pending'}]}),{surfaceOp:'append'}),event=>f.ordinary(event))
      expect(completed).toBe(false);network.resolve();const C=await background
      const continued=await ordered.reserve(()=>first,held=>{
        const ordinary=acceptPrecheck(f.db,{...held.reading,blocks:[]}).acceptance
        expect(ordinary.contextMeasurementActivityId).toBe(held.ordinary.contextMeasurementActivityId)
        const selected=readPrecheckTargets(f.db,{contextMeasurementActivityId:ordinary.contextMeasurementActivityId,purpose:'economic'})
        if(selected.purpose!=='economic') throw new Error('Late initial selection domain')
        expect(selected.missing.map(target=>target.block.blockNumber)).toEqual([1])
        const target=selected.missing[0]!
        expect(target.sources).toEqual(original.sources);expect(target.block.hash).toBe(original.block.hash);expect(target.block.sealActivityId).toBe(original.block.sealActivityId)
        expect(target.block.summary!.completionActivityId).toBe(C.completionActivityId);expect(target.block.rating!.activityId).toBe(C.completionActivityId);expect(C.completionActivityId).toBeGreaterThan(held.fixed.basisActivityId)
        const measured=acceptPrecheck(f.db,{...held.reading,blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:C.completionActivityId,rawContextTokens:300,reducedContextTokens:120,minimalContextTokens:60,hiddenContextTokens:20,prefixContextTokens:5}]}).acceptance
        expect(measured.contextMeasurementActivityId).toBe(ordinary.contextMeasurementActivityId);expect(measured.intervals).toHaveLength(1)
        return readPrecheckTargets(f.db,{contextMeasurementActivityId:ordinary.contextMeasurementActivityId,purpose:'economic'})
      })
      expect(continued.rawEnd).toBe(first.cut);expect(continued.context.basisActivityId).toBe(first.fixed.basisActivityId)
      expect(continued).toMatchObject({missing:[],candidates:[{interval:{sample:{basisActivityId:first.fixed.basisActivityId,sourceRepresentation:'raw'}}}]})
    } finally {network.resolve();await background;expect(await ordered.close()).toEqual([])}
  })

  it('does not reconnect an old protected I after its real open tool closes, while a genuinely new input can request new samples',async()=>{
    const f=await fixture({openTool:true}),old={contextMeasurementActivityId:f.accepted.contextMeasurementActivityId,purpose:'economic' as const},before=readPrecheckTargets(f.db,old)
    expect(before).toMatchObject({missing:[],candidates:[]})
    f.ordinary(f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:ToolCallId('task-spanning-tool'),content:[{type:'text',text:'real later tool result'}],isError:false})},{surfaceOp:'append'}))
    expect(readPrecheckTargets(f.db,old)).toMatchObject({missing:[],candidates:[]})
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}),fresh=acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:300,controlOverrides:null},history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:12000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},blocks:[]}).acceptance
    const next=readPrecheckTargets(f.db,{contextMeasurementActivityId:fresh.contextMeasurementActivityId,purpose:'economic'})
    expect(next).toMatchObject({missing:[{block:{blockNumber:1}},{block:{blockNumber:2}}],candidates:[]})
  })

  it.each(['context', 'sample', 'expiry'] as const)('fails selected promised %s parents rather than returning unavailable or substituting a sample', async broken => {
    const f = await fixture(); f.db.exec('PRAGMA foreign_keys=OFF')
    const target = f.accepted.samples[0]!
    if (broken === 'context') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.accepted.contextMeasurementActivityId)
    else if (broken === 'sample') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(target.activityId)
    else f.db.prepare('DELETE FROM activities WHERE activityId=(SELECT expiryActivityId FROM blocks WHERE number=1)').run()
    let failure: unknown
    try { readPrecheckTargets(f.db, { contextMeasurementActivityId: f.accepted.contextMeasurementActivityId, purpose: 'economic' }) } catch (cause) { failure = cause }
    expect(failure).toBeInstanceOf(Error); expect((failure as Error).name).toBe('Error'); expect(f.db.isTransaction).toBe(false)
  })
})
