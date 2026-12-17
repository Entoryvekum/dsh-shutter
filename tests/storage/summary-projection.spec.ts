import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator,createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it } from 'vitest'
import { createBlockStart,createBlockEnd,readBlockTag } from '../../src/source/block-tag.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall,finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary,projectSummaryCompletion } from '../../src/storage/maintenance/summary.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { readOverview } from '../../src/storage/reads/overview.js'
import { validatePreparationVolume } from '../../src/economics/volume.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CompleteSummary } from '../../src/storage/maintenance/maintenance-types.js'
import type { BlockReading } from '../../src/storage/accounting/context-types.js'
import { accountingFixture } from './accounting-fixture.js'
import { auditFixture } from '../preparation-record-fixture.js'

async function fixture(numbers:readonly number[]=[2],missingThird=false) {
  const source=accountingFixture(),prepared=source.installAfter(),directory=await mkdtemp(join(tmpdir(),'shutter-summary-project-')),seals=new Map<number,ReturnType<typeof sealBlock>['acceptance']>()
  // This preceding after is the shared explicit SQL source counterpart. New raw/seal/sample,
  // actual call/validation/summary commands below are real writers with controlled token IO.
  for(const number of [2,3]) {
    const hash=number===2 ? 'B'.repeat(42)+'A' : 'C'.repeat(42)+'A',tag=createBlockStart(number,hash)
    if(number===3) source.ordinary(source.session.append('user/message',tag,{surfaceOp:'append'}))
    source.ordinary(number===2 ? source.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Actual protected original'}]}),{surfaceOp:'append'})
      : source.session.append('system/message',{turn:1,step:1,message:createSystemMessage('Other original body')},{surfaceOp:'append'}))
    const end=source.session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});source.ordinary(end)
    seals.set(number,sealBlock(source.db,{blockNumber:blockNumber(number),endEvent:end,history:{tokens:number*5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}).acceptance)
  }
  source.ordinary(source.session.append('user/message',createBlockStart(4,'D'.repeat(42)+'A'),{surfaceOp:'append'}))
  const fixed=captureContext(source.db,{rawEnd:rawCut(source.session.seq),blockNumbers:[]}),readings:BlockReading[]=[
    {blockNumber:blockNumber(1),sourceRepresentation:'reduced',ratingActivityId:prepared.receiptActivityId,rawContextTokens:100,reducedContextTokens:20,minimalContextTokens:40,hiddenContextTokens:10,prefixContextTokens:10},
    ...[2,3].filter(number=>!missingThird||number!==3).map(number=>({blockNumber:blockNumber(number),sourceRepresentation:'raw' as const,ratingActivityId:null,rawContextTokens:number===2 ? 50000 : 20000,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:0,prefixContextTokens:0})),
  ]
  acceptPrecheck(source.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:100,controlOverrides:null},history:{measurementActivityId:seals.get(3)!.foregroundHistoryMeasurementActivityId},blocks:readings})
  const call=source.fore(),stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
  const event=source.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
  finishForegroundCall(source.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event,endPayload:null}})
  const basis=captureContext(source.db,{rawEnd:rawCut(source.session.seq),blockNumbers:[]}).basisActivityId
  const batch=beginSummaryBatch(source.db,{kind:'fresh',sourceEndActivityId:seals.get(Math.max(...numbers))!.sealActivityId,basisActivityId:basis,instruction:'fixed actual summary source',blockNumbers:numbers.map(blockNumber)})!
  const start=beginMaintenanceCall(source.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:source.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual fixed instruction'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const end=finishMaintenanceCall(source.db,{startActivityId:start.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[],retainedToolCalls:[],replayMessage:null}}).acceptance
  const validation=recordSummaryValidation(source.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:numbers.map(number=>({blockNumber:blockNumber(number),status:'accepted',reason:null}))}).validationActivityId
  const input:CompleteSummary={batchStartActivityId:batch.batchStartActivityId,results:numbers.map(number=>{
    const hash=String(source.db.prepare('SELECT hash FROM blocks WHERE number=?').get(number)!.hash),reduced='reduced '+number,minimal='minimal '+number
    return {blockNumber:blockNumber(number),reduced,minimal,retentionLevel:0,acceptedAtValidationActivityId:validation,audit:auditFixture(number,hash,reduced,minimal,0)}
  })}
  const path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true})
  const before=readOverview(source.db)
  const completion=completeSummary(source.db,input).acceptance
  const original=transaction(source.db,false,()=>new ReconstructionFactReader(source.db,completion.completionActivityId).read(completion.completionActivityId))
  if(original.kind!=='summary-batch-end') throw new Error('Expected complete source summary')
  const fact=original
  const addresses=[...new Set(fact.results.flatMap(result=>[result.reducedPayloadId,result.minimalPayloadId,result.auditPayloadId]))],payloads=readPayloads(source.db,{payloadIds:addresses})
  function install(omit?:number,wrongClock=false) {
    for(const body of payloads) target.prepare('INSERT INTO request_payloads VALUES (?,?)').run(body.payloadId,canonicalJson(body.value))
    target.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(fact.activityId,fact.kind,fact.resultOfActivityId)
    target.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(fact.activityId,fact.batchStartActivityId)
    for(const result of fact.results.filter(result=>result.blockNumber!==omit)) target.prepare('INSERT INTO summary_results VALUES (?,?,?,?,?,?)').run(fact.activityId,result.blockNumber,result.reducedPayloadId,result.minimalPayloadId,result.auditPayloadId,result.acceptedAtValidationActivityId)
    for(const rating of fact.ratings.filter(rating=>rating.blockNumber!==omit)) target.prepare('INSERT INTO block_ratings VALUES (?,?,?,?)').run(fact.activityId,rating.blockNumber,rating.retentionLevel,wrongClock ? source.db.prepare('SELECT foregroundHistoryMeasurementActivityId FROM blocks WHERE number=1').get()!.foregroundHistoryMeasurementActivityId! : rating.foregroundHistoryMeasurementActivityId)
    projectSummaryCompletion(target,fact.activityId)
  }
  return {source,target,before,fact,seals,install,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function derived(db:DatabaseSync) {
  return {blocks:db.prepare('SELECT * FROM blocks ORDER BY number').all(),volume:db.prepare('SELECT * FROM preparation_volume').get(),stats:db.prepare('SELECT * FROM session_statistics').get(),waiting:db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId,priceActivityId,tierOrdinal').all(),intervals:db.prepare('SELECT * FROM economic_intervals ORDER BY measurementActivityId').all(),results:db.prepare('SELECT * FROM summary_results ORDER BY completionActivityId,blockNumber').all(),ratings:db.prepare('SELECT * FROM block_ratings ORDER BY activityId,blockNumber').all(),activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all()}
}
describe('same-source complete-summary derived projection',()=>{
  it.each([2,3])('removes only completed block %i volume/waiting while preserving another signed candidate and its original P',async number=>{
    const f=await fixture([number])
    try {
      expect(f.before.volume).toEqual({pendingTokens:70000,pendingMeasurements:0})
      expect(f.before.statistics).toMatchObject({compressibleTokens:-20,unpreparedWaitingTokens:20000})
      validatePreparationVolume(f.before.statistics,f.before.volume)
      expect(()=>projectSummaryCompletion(f.target,f.fact.activityId)).toThrow('actual completion transaction')
      transaction(f.target,true,()=>f.install())
      expect(derived(f.target)).toEqual(derived(f.source.db))
      const last=f.target.prepare('SELECT compressibleTokenCalls,unpreparedTokenCalls FROM foreground_waiting_history ORDER BY activityId DESC LIMIT 1').get()!
      expect(last).toEqual({compressibleTokenCalls:-20n,unpreparedTokenCalls:number===2 ? 20000n : 0n})
      expect(f.target.prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume').get()).toEqual({pendingTokens:number===2 ? 20000n : 50000n,pendingMeasurements:0n})
      expect(f.target.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=1').get()!.candidateMeasurementActivityId).not.toBeNull()
      expect(f.fact.ratings[0]!.foregroundHistoryMeasurementActivityId).toBe(f.seals.get(number)!.foregroundHistoryMeasurementActivityId)
      const before=derived(f.target)
      expect(()=>transaction(f.target,true,()=>projectSummaryCompletion(f.target,f.fact.activityId))).toThrow('already applied')
      expect(derived(f.target)).toEqual(before);expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('consumes a genuine missing-volume responsibility without inventing a zero sample',async()=>{
    const f=await fixture([3],true)
    try {
      expect(f.before.volume).toEqual({pendingTokens:50000,pendingMeasurements:1})
      transaction(f.target,true,()=>f.install())
      expect(derived(f.target)).toEqual(derived(f.source.db))
      expect(f.target.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:50000n,pendingMeasurements:0n})
      expect(f.target.prepare('SELECT COUNT(*) n FROM block_measurements WHERE blockNumber=3').get()!.n).toBe(0n)
    } finally {await f.close()}
  })
  it('rejects missing all-target results or a wrong common clock and rolls back source and projection as one transaction',async()=>{
    const f=await fixture([2,3])
    try {
      const before=derived(f.target)
      expect(()=>transaction(f.target,true,()=>f.install(3))).toThrow('complete result/common-clock rating')
      expect(derived(f.target)).toEqual(before)
      expect(()=>transaction(f.target,true,()=>f.install(undefined,true))).toThrow('complete result/common-clock rating')
      expect(derived(f.target)).toEqual(before)
      transaction(f.target,true,()=>f.install())
      expect(derived(f.target)).toEqual(derived(f.source.db))
    } finally {await f.close()}
  })
})
