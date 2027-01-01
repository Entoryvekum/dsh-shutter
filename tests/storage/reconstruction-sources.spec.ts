import { validateReconstructionFactSources } from '../../src/storage/reconstruction/fact-ingress-validation.js'
import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { describe,expect,it,vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applicationsFixture } from './applications-fixture.js'
import { accountingFixture } from './accounting-fixture.js'
import { captureReconstructionSource,readReconstructionSourceBatch,prepareReconstructionCapture } from '../../src/storage/reconstruction/target-reconstruction-sources.js'
import { prepareReconstructionFact,prepareReconstructionSourceBatch } from '../../src/storage/reconstruction/reconstruction-ingress.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { beginSummaryBatch,completeSummary,recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { adoptBefore,acceptReplacement,readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityBasis, activityId, blockNumber, ACTIVITY_KINDS, rawCut } from '../../src/storage/primitives.js'
import type { ActivityId, RawCut } from '../../src/storage/primitives.js'
import type { ReconstructionBoundary,ReconstructionFact } from '../../src/storage/reconstruction/reconstruction-types.js'

const snapshot=(db:DatabaseSync)=>Object.fromEntries(SESSION_TABLE_NAMES.map(name=>[name,db.prepare('SELECT * FROM '+name).all()]))
function prefix(db:DatabaseSync,boundary:ReconstructionBoundary,limit=4):ReconstructionFact[] {
  const result:ReconstructionFact[]=[];let after=activityBasis(0)
  for(;;) {
    const page=readReconstructionSourceBatch(db,{kind:'prefix',boundary,afterActivityId:after,limit})
    if(page.kind!=='prefix') throw new Error('Wrong prefix batch')
    result.push(...page.facts);expect(db.isTransaction).toBe(false)
    if(!page.hasMore) return result
    expect(page.nextAfterActivityId).toBeGreaterThan(after);after=page.nextAfterActivityId
  }
}
function rootOf(db:DatabaseSync,boundary:ReconstructionBoundary) {
  const result=readReconstructionSourceBatch(db,{kind:'initialization-root',boundary})
  if(result.kind!=='initialization-root') throw new Error('Wrong root batch')
  return result
}
const noCache={referenceStatus:'none' as const,referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1' as const}
/** Actual SQL/source lifecycle; tokens/model observations remain controlled domain evidence,
 * with no claim that this source-only test has reconstructed/published a target or run Native. */
async function wholeSource() {
  const f=await applicationsFixture({count:1})
  const rule={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},{tierOrdinal:1,lowerBoundTokens:200,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
  const first=f.foreground(rule,100),end=f.finish(first);f.local(end.endActivityId)
  acceptProviderCallEntry(f.db,{dependsOnActivityId:end.endActivityId,quantities:{uncachedInput:60,cacheRead:40,cacheWrite:0,output:5}})
  const crossing=f.foreground(rule,300,'unknown'),crossEnd=f.finish(crossing,300)
  f.finish(f.foreground(rule),100,false)
  const opaque=f.unassociated(false)
  const completed=f.complete(),d=completed.d,before=adoptBefore(f.db,f.reading(d)).acceptance,source=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!,target=source.targets[0]!
  const sources=f.session.surface.nodes.slice(0,f.session.surface.nodes.findIndex(seq=>Number(seq)===target.original.at(-1)!.seq)+1)
  const message=buildReplacementCarrier({decisionKey:source.decisionKey,ownerSessionId:f.paths.sessionId,choice:{blockNumber:1,hash:target.choice.hash,targetRepresentation:'reduced'},text:'reduced'})
  if(message.role!=='user') throw new Error('Expected actual reduced carrier')
  const event=f.session.append('user/message',message,{surfaceOp:{op:'replace',startSeq:sources[0]!,endSeq:sources.at(-1)!},sourceEventSeqs:sources})
  const receipt=acceptReplacement(f.db,{decisionActivityId:d,blockNumber:target.choice.blockNumber,event,after:{beforeMeasurementActivityId:before.measurementActivityId,rawEnd:rawCut(event.seq+1),inputTokens:80,history:{measurementActivityId:source.before!.measurement.foregroundHistoryMeasurementActivityId}}}).acceptance
  // Source-kind counterparts only: the real instruction acceptance owner lives in the
  // worker command. These rows isolate kind/reason/resume-parent decoding, not response IO.
  const silence=transaction(f.db,true,()=>{
    const id=activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid))
    f.db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,NULL)").run(id);return id
  })
  transaction(f.db,true,()=>{
    const id=activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid))
    f.db.prepare("INSERT INTO maintenance_instructions VALUES (?,'resume',?,NULL,NULL)").run(id,silence)
  })
  return {...f,first,end,crossEnd,opaque,before,receipt,d}
}

describe('closed reconstruction sources and fixed short transactions',()=>{
  it('captures C0/T0 and the true floor without inventing an enrollment in the selected prefix',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-source-early-')),paths=sessionPaths(await materializeStorageRoot(directory),'early')
    const db=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true}),session=testSession(SessionId('early'))
    const raw=session.append('system/message',{turn:1,step:1,message:createSystemMessage('before enrollment')},{surfaceOp:'append'})
    const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:1,outputPrice:1}]}
    try {
      initializeSession(db,paths,'early-meter',prepareInitialization({rawEvents:[raw],routes:[{provider:'p',model:'m',price}]}))
      const before=snapshot(db),boundary=captureReconstructionSource(db,{rawEnd:rawCut(0)})
      expect(boundary).toMatchObject({S:3,C:0,T:0,allocationFloor:3,source:{enrollmentActivityId:2}})
      expect(prefix(db,boundary)).toEqual([])
      const root=rootOf(db,boundary)
      expect(root.root.enrollment.activityId).toBe(2);expect(root.root.price.activityId).toBe(3)
      expect(root.root.zeroGroups).toEqual([{activityId:3,routeId:1,priceActivityId:3,tierOrdinal:0,compressibleTokens:0,compressibleTokenCalls:0}])
      expect(snapshot(db)).toEqual(before);expect(db.isTransaction).toBe(false)
      // An explicit SQLite-floor counterpart models a prior allocator high-water mark,
      // without claiming that a complete reconstruction writer has run.
      db.prepare("UPDATE sqlite_sequence SET seq=500 WHERE name='activities'").run()
      const fixed=captureReconstructionSource(db,{rawEnd:rawCut(1)})
      expect(fixed).toMatchObject({S:3,T:3,allocationFloor:500})
      const future=db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid
      db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,NULL)").run(future)
      expect(readReconstructionSourceBatch(db,{kind:'prefix',boundary:fixed,afterActivityId:activityBasis(0),limit:10})).toMatchObject({nextAfterActivityId:3,hasMore:false})
    } finally {db.close();await rm(directory,{recursive:true,force:true})}
  })

  it('returns all 20 actual kinds, retains unknown R01/R02 and source-null semantics, and never exports current totals or mutable ends',async()=>{
    const f=await wholeSource()
    try {
      const before=snapshot(f.db),boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),facts=prefix(f.db,boundary,3)
      expect([...new Set(facts.map(fact=>fact.kind))].sort()).toEqual([...ACTIVITY_KINDS].sort())
      expect(facts.map(fact=>fact.activityId)).toEqual(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId').all().map(row=>Number(row.activityId)))
      for(const fact of facts) {
        expect(prepareReconstructionFact(fact)).toEqual(fact)
        expect(()=>prepareReconstructionFact({...fact,phase:'complete'} as unknown as ReconstructionFact)).toThrow()
        expect(fact).not.toHaveProperty('currentRatingActivityId');expect(fact).not.toHaveProperty('endActivityId')
        if(fact.kind==='foreground-request-start'||fact.kind==='maintenance-call-start'||fact.kind==='summary-batch-start') expect(fact).not.toHaveProperty('end')
        if(fact.kind==='decision') {expect(fact).not.toHaveProperty('beforeMeasurementActivityId');expect(fact.record.modelRule).not.toBe('force')}
      }
      const crossing=facts.find(fact=>fact.kind==='raw-event'&&fact.activityId===f.crossEnd.endActivityId)
      expect(crossing).toMatchObject({tierBoundaries:[{supportStatus:'unknown',normalMissTokens:null}]})
      if(crossing?.kind!=='raw-event') throw new Error('Expected real boundary raw')
      expect(()=>prepareReconstructionFact({...crossing,tierBoundaries:crossing.tierBoundaries.map(boundary=>({...boundary,normalMissTokens:0}))})).toThrow('support status/evidence')
      expect(facts.find(fact=>fact.kind==='raw-event'&&fact.activityId===f.opaque.activityId)).toMatchObject({settlement:{priceActivityId:null,tierOrdinal:null,hasBillingEvidence:false}})
      expect(facts.find(fact=>fact.kind==='local-measurement'&&fact.activityId===f.receipt.afterMeasurementActivityId)).toMatchObject({measurement:{kind:'after',controlOverrides:null},completion:{receiptActivityId:f.receipt.raw.activityId,decisionActivityId:f.d}})
      expect(facts.find(fact=>fact.kind==='before-adoption')).toMatchObject({decisionActivityId:f.d,measurementActivityId:f.before.measurementActivityId})
      expect(snapshot(f.db)).toEqual(before);expect(f.db.isTransaction).toBe(false)
    } finally {await f.close()}
  })

  it('does not absorb S-later ends or a newly adopted before with an old measurement, while the same fact always merges identically',async()=>{
    const f=await applicationsFixture({count:1})
    try {
      const d=f.complete().d,call=f.foreground(),reading=f.reading(d),old=acceptPrecheck(f.db,{context:reading.source.context,history:reading.source.history,blocks:[]}).acceptance
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),before=prefix(f.db,boundary)
      const ended=f.finish(call),adopted=adoptBefore(f.db,{decisionActivityId:d,source:{kind:'existing',measurementActivityId:old.contextMeasurementActivityId}}).acceptance
      f.ordinary(f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('S later append')},{surfaceOp:'append'}))
      const after=prefix(f.db,boundary,1)
      expect(after).toEqual(before)
      expect(after.some(fact=>fact.activityId===ended.endActivityId||fact.activityId===adopted.adoptionActivityId)).toBe(false)
      expect(after.find(fact=>fact.kind==='decision')).not.toHaveProperty('beforeMeasurementActivityId')
      expect(after.find(fact=>fact.kind==='foreground-request-start'&&fact.activityId===call.startActivityId)).not.toHaveProperty('endActivityId')
    } finally {await f.close()}
  })

  it('keeps summary continuation through S, including an unfinished repair and its original price, without pulling an unrelated call',async()=>{
    const f=accountingFixture()
    try {
      const seal=activityId(Number(f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId)),basis=activityBasis(Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId))
      const task=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:basis,instruction:'actual summary source',blockNumbers:[blockNumber(1)]})!.batchStartActivityId
      const call=beginMaintenanceCall(f.db,{taskStartActivityId:task,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'first actual summary input'}],cacheInput:noCache})
      finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}})
      const marker=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(marker)
      const repair=beginMaintenanceCall(f.db,{taskStartActivityId:task,route:{provider:'repair',model:'m2'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'real full repair input'}],cacheInput:noCache})
      const unrelated=f.fore(),boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(marker.seq)})
      const base=prefix(f.db,boundary),source=readReconstructionSourceBatch(f.db,{kind:'summary-continuation',boundary,batchStartActivityIds:[task]})
      if(source.kind!=='summary-continuation') throw new Error('Wrong continuation')
      expect(repair.startActivityId).toBeGreaterThan(boundary.T);expect(source.facts.find(fact=>fact.activityId===repair.startActivityId)).toMatchObject({kind:'maintenance-call-start',taskStartActivityId:task,baseCallStartActivityId:null})
      expect(source.facts.some(fact=>fact.activityId===unrelated.startActivityId)).toBe(false)
      for(const fact of source.facts) {const duplicate=base.find(old=>old.activityId===fact.activityId);if(duplicate!==undefined) expect(fact).toEqual(duplicate)}
      const prices=readReconstructionSourceBatch(f.db,{kind:'original-prices',boundary,callStartActivityIds:[call.startActivityId,repair.startActivityId]})
      expect(prices).toMatchObject({bindings:[{callStartActivityId:call.startActivityId,priceActivityId:call.originalPriceActivityId},{callStartActivityId:repair.startActivityId,priceActivityId:repair.originalPriceActivityId}]})
      expect(prices.kind==='original-prices'&&prices.prices.map(price=>price.activityId)).toContain(repair.originalPriceActivityId)
      finishMaintenanceCall(f.db,{startActivityId:repair.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}})
      expect(readReconstructionSourceBatch(f.db,{kind:'summary-continuation',boundary,batchStartActivityIds:[task]})).toEqual(source)
      expect(()=>readReconstructionSourceBatch(f.db,{kind:'original-prices',boundary,callStartActivityIds:[unrelated.startActivityId]})).toThrow('outside the selected prefix')
    } finally {f.db.close()}
  })

  it('retains volume-only evidence at S without creating an interval after a later summary',()=>{
    const f=accountingFixture()
    try {
      const accepted=acceptPrecheck(f.db,{...f.input(),blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:10,prefixContextTokens:5}]}).acceptance
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),all=prefix(f.db,boundary)
      const volume=all.find(fact=>fact.kind==='block-measurement'&&fact.activityId===accepted.samples[0]!.activityId)
      if(volume?.kind!=='block-measurement') throw new Error('Missing volume sample')
      expect(volume).toMatchObject({sample:{sourceRepresentation:'raw'},interval:null})
      expect(()=>validateReconstructionFactSources({...volume,interval:{measurementActivityId:volume.activityId,exitActivityId:null}})).toThrow('Interval source')
      const seal=activityId(Number(f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
      const task=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:boundary.S,instruction:'later actual summary',blockNumbers:[blockNumber(1)]})!
      const call=beginMaintenanceCall(f.db,{taskStartActivityId:task.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'fixed later summary input'}],cacheInput:noCache})
      const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
      const validation=recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
      const later=completeSummary(f.db,{batchStartActivityId:task.batchStartActivityId,results:[{blockNumber:blockNumber(1),acceptedAtValidationActivityId:validation.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(1,'A'.repeat(43),'reduced','minimal',0)}]}).acceptance
      expect(later.completionActivityId).toBeGreaterThan(boundary.S)
      expect(f.db.prepare('SELECT summaryActivityId FROM blocks WHERE number=1').get()!.summaryActivityId).toBe(BigInt(later.completionActivityId))
      expect(f.db.prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?').get(accepted.samples[0]!.activityId)).toBeUndefined()
      expect(prefix(f.db,boundary,1)).toEqual(all)
    } finally {f.db.close()}
  })

  it('keeps actual tool open/result identities while discarding the parent final protection range',async()=>{
    const f=await applicationsFixture({count:2,openTool:true})
    try {
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),old=prefix(f.db,boundary),opening=old.find(fact=>fact.kind==='raw-event'&&fact.openedTools.length>0)
      expect(opening).toMatchObject({openedTools:[{toolCallId:'task-spanning-tool'}],closedTools:[]})
      expect(opening).not.toHaveProperty('firstProtectedBlock');expect(opening).not.toHaveProperty('lastProtectedBlock')
      f.closeTool(null)
      expect(prefix(f.db,boundary)).toEqual(old)
      const later=prefix(f.db,captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}))
      expect(later.find(fact=>fact.kind==='raw-event'&&fact.closedTools.length>0)).toMatchObject({closedTools:[{eventActivityId:opening!.activityId,toolCallId:'task-spanning-tool'}]})
    } finally {await f.close()}
  })

  it('rejects broken initialization zero evidence and promised historical rating parents without repairing either source',async()=>{
    const f=await applicationsFixture({count:1})
    try {
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),sample=f.accepted.samples[0]!
      f.db.exec('PRAGMA foreign_keys=OFF')
      f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=?').run(sample.ratingActivityId!,sample.blockNumber)
      const broken=snapshot(f.db)
      expect(()=>readReconstructionSourceBatch(f.db,{kind:'prefix',boundary,afterActivityId:activityBasis(sample.activityId-1),limit:1})).toThrow('original rating/clock source')
      expect(snapshot(f.db)).toEqual(broken);expect(f.db.isTransaction).toBe(false)
      f.db.prepare('DELETE FROM foreground_waiting_history WHERE activityId=(SELECT MIN(activityId) FROM price_adoptions)').run()
      const rootBroken=snapshot(f.db)
      expect(()=>rootOf(f.db,boundary)).toThrow('complete real zero groups')
      expect(snapshot(f.db)).toEqual(rootBroken)
    } finally {await f.close()}
  })

  it('uses PK source ranges, point allocation/raw cuts, task-owned calls and original-rule seeks rather than an unbounded future suffix',async()=>{
    const f=await applicationsFixture({count:1})
    try {
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),trace:string[]=[],prepare=f.db.prepare.bind(f.db)
      const spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{trace.push(sql);return prepare(sql)})
      prefix(f.db,boundary,2)
      readReconstructionSourceBatch(f.db,{kind:'original-prices',boundary,callStartActivityIds:[f.call.startActivityId]})
      spy.mockRestore()
      expect(trace.some(sql=>/FROM (?:local_prefixes|provider_prefixes|quality_usage_totals|call_accounting_counts|session_statistics|preparation_volume|pending_applications)\b/.test(sql))).toBe(false)
      expect(trace.some(sql=>/COUNT\(/.test(sql))).toBe(false)
      const range=trace.find(sql=>sql==='SELECT activityId FROM activities WHERE activityId>? AND activityId<=? ORDER BY activityId LIMIT ?')!
      expect(f.db.prepare('EXPLAIN QUERY PLAN '+range).all(0,boundary.T,2).map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH activities USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/)
      const atS=trace.find(sql=>sql.includes('WHERE raw.activityId<=? ORDER BY raw.activityId DESC LIMIT 1'))!
      expect(f.db.prepare('EXPLAIN QUERY PLAN '+atS).all(boundary.S).map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH raw USING INTEGER PRIMARY KEY \(rowid<\?\)/)
      const first=trace.find(sql=>sql.includes('WHERE price.routeId=? AND price.activityId<? ORDER BY price.activityId DESC LIMIT 1'))!
      expect(f.db.prepare('EXPLAIN QUERY PLAN '+first).all(1,f.call.startActivityId).map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH price USING COVERING INDEX price_adoptions_route/)
      expect(trace.filter(sql=>sql==='SELECT tierOrdinal,lowerBoundTokens,hitPrice,missPrice,outputPrice FROM price_tiers WHERE priceActivityId=? ORDER BY tierOrdinal')).not.toHaveLength(0)
    } finally {vi.restoreAllMocks();await f.close()}
  })

  it('strictly detaches closed selections and rejects table/column channels or malformed facts before a SQL command',async()=>{
    const f=await applicationsFixture({count:1})
    try {
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),mutable={kind:'prefix' as const,boundary:structuredClone(boundary),afterActivityId:activityBasis(0),limit:2},fixed=prepareReconstructionSourceBatch(mutable)
      ;(mutable.boundary as {C:RawCut}).C=rawCut(0)
      expect(fixed.boundary.C).toBe(boundary.C)
      const spy=vi.spyOn(f.db,'prepare')
      for(const bad of [{...fixed,table:'activities'},{...fixed,kind:'dump'},{...fixed,limit:0},{...fixed,afterActivityId:boundary.T+1}]) expect(()=>readReconstructionSourceBatch(f.db,bad as typeof fixed)).toThrow()
      expect(spy).not.toHaveBeenCalled();spy.mockRestore()
      expect(()=>prepareReconstructionCapture({rawEnd:rawCut(0),extra:true} as unknown as {rawEnd:RawCut})).toThrow()
      const one=prefix(f.db,boundary)[0]!
      expect(()=>prepareReconstructionFact({...one,phase:'complete'} as unknown as ReconstructionFact)).toThrow()
      expect(()=>prepareReconstructionFact({...one,kind:'observation'} as unknown as ReconstructionFact)).toThrow()
    } finally {vi.restoreAllMocks();await f.close()}
  })

  it('shares the actual summary sourceEnd cut for promised raw parts rather than accepting a later source below task basis',()=>{
    const f=accountingFixture()
    try {
      const seal=activityId(Number(f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId)),basis=activityBasis(Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId))
      const task=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:basis,instruction:'same cut source',blockNumbers:[blockNumber(1)]})!
      const earlier=activityId(Number(f.db.prepare('SELECT activityId FROM raw_events WHERE seq=1').get()!.activityId)),later=activityId(Number(f.db.prepare('SELECT activityId FROM raw_events WHERE seq=3').get()!.activityId))
      const call=beginMaintenanceCall(f.db,{taskStartActivityId:task.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{sourceEventActivityId:earlier}],cacheInput:noCache})
      const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)}),request={kind:'prefix' as const,boundary,afterActivityId:activityBasis(call.startActivityId-1),limit:1}
      expect(readReconstructionSourceBatch(f.db,request)).toMatchObject({facts:[{kind:'maintenance-call-start',parts:[{ordinal:0,sourceEventActivityId:earlier}]}]})
      // Deliberate damaged persisted counterpart: FK/type constraints alone do not encode
      // the task's sourceEnd cut. The real call writer rejects this different input.
      f.db.prepare('DELETE FROM maintenance_input_parts WHERE callStartActivityId=?').run(call.startActivityId)
      f.db.prepare('INSERT INTO maintenance_input_parts VALUES (?,0,?,NULL,NULL)').run(call.startActivityId,later)
      const damaged=snapshot(f.db)
      expect(()=>readReconstructionSourceBatch(f.db,request)).toThrow('promised original input cut')
      expect(snapshot(f.db)).toEqual(damaged);expect(f.db.isTransaction).toBe(false)
    } finally {f.db.close()}
  })
})
