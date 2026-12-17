import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator,createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { beginForegroundCall,beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall,finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary,prepareSummaryCompletion } from '../../src/storage/maintenance/summary.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BlockReading } from '../../src/storage/accounting/context-types.js'
import type { CompleteSummary, SummaryBatchStart, SummaryValidationStatus } from '../../src/storage/maintenance/maintenance-types.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { tmpdir } from 'node:os'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'

const databases:DatabaseSync[]=[],directories:string[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const db of databases.splice(0)) db.close();await Promise.all(directories.splice(0).map(directory=>rm(directory,{recursive:true,force:true})))})
async function fixture(count=3,userBlock=0) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-summary-'));directories.push(directory)
  const paths=sessionPaths(await materializeStorageRoot(directory),'summary-unit')
  const db=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true});databases.push(db)
  const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
  // The real SQLite target uses the full actual initializer. Public Session events and every
  // raw/seal/precheck/call below use real commands; token readings are controlled IO results.
  initializeSession(db,paths,'meter',prepareInitialization({rawEvents:[],routes:[{provider:'p',model:'m',price}]}))
  const session=testSession(SessionId('summary-unit')),seals:ReturnType<typeof sealBlock>['acceptance'][]=[],hashes:string[]=[]
  let cut=0
  const ordinary=(event:unknown)=>{const result=acceptRaw(db,{kind:'ordinary',event});cut=result.acceptance.raw.seq+1;return result}
  for(let number=1;number<=count+1;number++) {
    const hash=Buffer.alloc(32,number).toString('base64url'),tag=createBlockStart(number,hash);hashes.push(hash)
    ordinary(session.append('user/message',tag,{surfaceOp:'append'}))
    if(number>count) break
    ordinary(number===userBlock
      ? session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Actual protected user'}]}),{surfaceOp:'append'})
      : session.append('system/message',{turn:1,step:1,message:createSystemMessage('Actual source '+number)},{surfaceOp:'append'}))
    const end=session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});ordinary(end)
    seals.push(sealBlock(db,{blockNumber:blockNumber(number),endEvent:end,history:{tokens:number*5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(cut),anchorOffset:0}}).acceptance)
  }
  const input=(blocks:readonly BlockReading[]=[],tokens=100)=>{
    const context=captureContext(db,{rawEnd:rawCut(cut),blockNumbers:[]})
    return {context:{basisActivityId:context.basisActivityId,dependsOnActivityId:context.dependsOnActivityId!,inputTokens:tokens,controlOverrides:null},history:{measurementActivityId:seals.at(-1)!.foregroundHistoryMeasurementActivityId},blocks}
  }
  acceptPrecheck(db,input())
  const begin=(numbers=[1,2])=>beginSummaryBatch(db,{kind:'fresh',sourceEndActivityId:seals[numbers.at(-1)!-1]!.sealActivityId,basisActivityId:input().context.basisActivityId,instruction:'fixed summary instruction',blockNumbers:numbers.map(blockNumber)})!
  const call=(batch:SummaryBatchStart,kind:'complete'|'error'|'cancelled'='complete',terminal=true)=>{
    const start=beginMaintenanceCall(db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'Actual fixed instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    return finishMaintenanceCall(db,{startActivityId:start.startActivityId,endKind:kind,pullObserved:true,response:{streamOutcome:terminal ? {finish:kind==='complete' ? {kind:'stop'} : {kind:'error',failure:{code:'PROVIDER',message:'actual failed invocation'}}} : {},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
  }
  const validate=(batch:SummaryBatchStart,numbers:readonly number[]=batch.blockNumbers,status:SummaryValidationStatus='accepted')=>recordSummaryValidation(db,{callEndActivityId:call(batch).endActivityId,diagnostic:{actual:true},targets:numbers.map(number=>({blockNumber:blockNumber(number),status,reason:null}))}).validationActivityId
  const result=(number:number,validation:ReturnType<typeof activityId>,reduced='Evidence '+number,minimal='Memory '+number,retention=0):CompleteSummary['results'][number]=>({blockNumber:blockNumber(number),acceptedAtValidationActivityId:validation,reduced,minimal,retentionLevel:retention as 0,audit:auditFixture(number,hashes[number-1]!,reduced,minimal,retention)})
  const complete=(batch:SummaryBatchStart)=>completeSummary(db,{batchStartActivityId:batch.batchStartActivityId,results:batch.blockNumbers.map(number=>result(number,validate(batch,[number])))})
  const settlement=()=>{
    const start=beginForegroundCall(db,{route:{provider:'p',model:'m'},price,inputBasisActivityId:input().context.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:100,normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null},cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
    const event=session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]});cut=event.seq+1
    return finishForegroundCall(db,{startActivityId:start.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event,endPayload:null}}).acceptance
  }
  return {db,session,seals,input,begin,call,validate,result,complete,settlement}
}

describe('complete summary actual source transactions',()=>{
  it('accepts multiple calls/validations but installs only a complete batch with one original clock',async()=>{
    const f=await fixture(),batch=f.begin(),one=f.validate(batch,[1]),two=f.validate(batch,[2],'partial')
    expect(()=>completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:[f.result(1,one)]})).toThrow('every fixed target')
    expect(()=>completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:[f.result(1,one),f.result(2,two)]})).toThrow('accepted validation')
    expect(f.db.prepare('SELECT COUNT(*) n FROM summary_results').get()!.n).toBe(0n)
    const repaired=f.validate(batch,[2]),input={batchStartActivityId:batch.batchStartActivityId,results:[f.result(1,one,'',' \n ',0),f.result(2,repaired)]}
    const first=completeSummary(f.db,input)
    expect(first.changed).toBe(true)
    expect(f.db.prepare('SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings ORDER BY blockNumber').all()).toEqual([
      {retentionLevel:0n,foregroundHistoryMeasurementActivityId:BigInt(f.seals[1]!.foregroundHistoryMeasurementActivityId)},
      {retentionLevel:0n,foregroundHistoryMeasurementActivityId:BigInt(f.seals[1]!.foregroundHistoryMeasurementActivityId)},
    ])
    expect(f.db.prepare('SELECT summarizedBlocks FROM session_statistics').get()!.summarizedBlocks).toBe(2n)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:0n,pendingMeasurements:1n})
    const late=f.input([],896000);acceptPrecheck(f.db,late)
    expect(completeSummary(f.db,input)).toEqual({...first,changed:false})
    expect(completeSummary(f.db,{...input,results:[...input.results].reverse()})).toEqual({...first,changed:false})
    expect(()=>completeSummary(f.db,{...input,results:[f.result(1,one,'changed',' \n '),f.result(2,repaired)]})).toThrow('Conflicting')
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('retains retry original later seal/basis/instruction and returns no task after all original results exist',async()=>{
    const f=await fixture(),old=f.begin(),other=f.begin([2]);f.complete(other)
    const retry=beginSummaryBatch(f.db,{kind:'retry',retryOfBatchStartActivityId:old.batchStartActivityId})!
    expect(retry).toMatchObject({sourceEndActivityId:old.sourceEndActivityId,basisActivityId:old.basisActivityId,instructionPayloadId:old.instructionPayloadId,blockNumbers:[1],foregroundHistoryMeasurementActivityId:f.seals[1]!.foregroundHistoryMeasurementActivityId})
    expect(retry.batchStartActivityId).not.toBe(old.batchStartActivityId)
    f.complete(retry);acceptPrecheck(f.db,f.input([],896000))
    const count=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(beginSummaryBatch(f.db,{kind:'retry',retryOfBatchStartActivityId:old.batchStartActivityId})).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(count)
    expect(()=>f.begin([3])).toThrow('exhausted')
    expect(f.db.prepare('SELECT foregroundHistoryMeasurementActivityId FROM block_ratings WHERE blockNumber=1').get()!.foregroundHistoryMeasurementActivityId).toBe(BigInt(f.seals[1]!.foregroundHistoryMeasurementActivityId))
  })

  it('removes signed protected volume and only completed unknown intervals without clearing another member history',async()=>{
    const f=await fixture(3,1)
    const readings=[{number:1,raw:10,hidden:30},{number:2,raw:60,hidden:20},{number:3,raw:100,hidden:60}].map(value=>({blockNumber:blockNumber(value.number),sourceRepresentation:'raw' as const,ratingActivityId:null,rawContextTokens:value.raw,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:value.hidden,prefixContextTokens:0}))
    acceptPrecheck(f.db,f.input(readings));const before=f.settlement(),batch=f.begin();f.complete(batch)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:40n,pendingMeasurements:0n})
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(40n)
    expect(f.db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history ORDER BY activityId DESC LIMIT 1').get()!.unpreparedTokenCalls).toBe(40n)
    expect(f.db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history WHERE activityId=?').get(before.endActivityId)!.unpreparedTokenCalls).toBe(80n)
    f.settlement()
    expect(f.db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history ORDER BY activityId DESC LIMIT 1').get()!.unpreparedTokenCalls).toBe(80n)
    const pending=f.db.prepare('SELECT volumeMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number IN (1,2)').all()
    expect(pending.every(row=>row.volumeMeasurementActivityId===null&&row.unpreparedMeasurementActivityId===null)).toBe(true)
  })

  it('retains actual diagnostic validations while rejecting failed, unterminated and cross-task accepted output',async()=>{
    const f=await fixture(),batch=f.begin()
    for(const call of [f.call(batch,'error'),f.call(batch,'cancelled'),f.call(batch,'complete',false)]) {
      const input={callEndActivityId:call.endActivityId,diagnostic:{failure:true},targets:[{blockNumber:blockNumber(1),status:'accepted' as const,reason:null}]}
      expect(()=>recordSummaryValidation(f.db,input)).toThrow('cannot be accepted')
      expect(recordSummaryValidation(f.db,{...input,targets:[]})).toHaveProperty('validationActivityId')
    }
    const end=f.call(batch),input={callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted' as const,reason:null}]}
    const first=recordSummaryValidation(f.db,input),second=recordSummaryValidation(f.db,input)
    expect(first.validationActivityId).not.toBe(second.validationActivityId)
    expect(()=>recordSummaryValidation(f.db,{...input,targets:[{blockNumber:blockNumber(3),status:'accepted',reason:null}]})).toThrow('outside')
    const other=f.begin([1]),validation=f.validate(other)
    expect(()=>completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:[f.result(1,validation),f.result(2,f.validate(batch,[2]))]})).toThrow('another task')
  })

  it('rolls back task completion, content, ratings, waiting and volume as one actual SQL source',async()=>{
    const f=await fixture(),batch=f.begin(),validation=f.validate(batch),input={batchStartActivityId:batch.batchStartActivityId,results:batch.blockNumbers.map(number=>f.result(number,validation))}
    const count=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,volume=f.db.prepare('SELECT * FROM preparation_volume').get(),prepare=f.db.prepare.bind(f.db),failure=new Error('second block installation failed')
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{
      const statement=prepare(sql)
      if(sql.startsWith('UPDATE blocks SET summaryActivityId')) {
        const run=statement.run.bind(statement)
        vi.spyOn(statement,'run').mockImplementation((...args:unknown[])=>{if(args[2]===2) throw failure;return run(...args as never[])})
      }
      return statement
    })
    expect(()=>completeSummary(f.db,input)).toThrow(failure)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(count)
    expect(f.db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(batch.batchStartActivityId)!.endActivityId).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM summary_results').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM block_ratings').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual(volume)
    vi.restoreAllMocks();expect(completeSummary(f.db,input).changed).toBe(true)
  })

  it('does not reject already-issued complete results because quality exhausted after begin',async()=>{
    const f=await fixture(),batch=f.begin(),validation=f.validate(batch)
    acceptPrecheck(f.db,f.input([],896000))
    expect(completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:batch.blockNumbers.map(number=>f.result(number,validation))}).changed).toBe(true)
    // The coordinator separately cancels an unissued completion; SQL has no persisted execution permit.
    expect(()=>prepareSummaryCompletion({batchStartActivityId:batch.batchStartActivityId,results:[f.result(1,validation,'','')]})).toThrow('readable text')
  })

  it('keeps a late original unprepared reading without restoring volume or its expired unknown membership',async()=>{
    const f=await fixture(1),old=f.input([{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:10,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:30,prefixContextTokens:0}]),batch=f.begin([1])
    f.complete(batch)
    const late=acceptPrecheck(f.db,old)
    expect(late.acceptance.samples).toHaveLength(1);expect(late.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:0n,pendingMeasurements:0n})
    expect(f.db.prepare('SELECT unpreparedMeasurementActivityId,volumeMeasurementActivityId FROM blocks WHERE number=1').get()).toEqual({unpreparedMeasurementActivityId:null,volumeMeasurementActivityId:null})
  })

  it('fails promised source corruption instead of repairing or reinterpreting it as an unprepared retry',async()=>{
    const f=await fixture(1),batch=f.begin([1]),accepted=f.complete(batch).acceptance
    f.db.exec('PRAGMA foreign_keys=OFF')
    const validation=f.db.prepare('SELECT acceptedAtValidationActivityId FROM summary_results WHERE completionActivityId=?').get(accepted.completionActivityId)!.acceptedAtValidationActivityId!
    f.db.prepare('DELETE FROM summary_validation_targets WHERE validationActivityId=?').run(validation)
    const count=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>beginSummaryBatch(f.db,{kind:'retry',retryOfBatchStartActivityId:batch.batchStartActivityId})).toThrow('broken completed summary source')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(count)
  })
})
