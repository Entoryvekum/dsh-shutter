import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { AssistantStreamAccumulator,createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { beginForegroundCall,beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { readCallAccountingSource } from '../../src/storage/accounting/call-accounting-source.js'
import { canonicalJson,canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { adoptRoutePrice,originalCallPrice } from '../../src/storage/accounting/prices.js'
import { acceptRaw,insertRaw } from '../../src/storage/core/raw.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { adoptAfterQualityBaseline } from '../../src/storage/maintenance/application-quality.js'
import { acceptNoPullQuality } from '../../src/storage/accounting/quality-period.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AcceptPrecheck } from '../../src/storage/accounting/context-types.js'
import type { CallStart } from '../../src/storage/accounting/call-types.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'

/** Complete current-schema counterpart facts for source/period unit tests. Raw and precheck
 * use actual commands; finish/summary/decision/after facts isolate helpers whose full writers
 * are separate batches. This fixture is never a published target or an actual model claim. */
export function accountingFixture() {
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});db.exec(SESSION_SCHEMA_SQL)
  db.exec("INSERT INTO session_metadata VALUES ('accounting','meter',NULL);INSERT INTO activities(kind) VALUES ('enrollment');INSERT INTO enrollments VALUES (1);INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);INSERT INTO preparation_volume VALUES (0,0)")
  const rule=(hit=0.1):PriceRuleInput=>({fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:hit,missPrice:hit+0.1,outputPrice:0.3}]})
  transaction(db,true,()=>adoptRoutePrice(db,{provider:'p',model:'m'},rule()))
  const session=testSession(SessionId('accounting')),tag=createBlockStart(1,'A'.repeat(43))
  const ordinary=(event:unknown)=>acceptRaw(db,{kind:'ordinary',event})
  ordinary(session.append('user/message',tag,{surfaceOp:'append'}))
  ordinary(session.append('system/message',{turn:1,step:1,message:createSystemMessage('body '.repeat(5000))},{surfaceOp:'append'}))
  const end=session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});ordinary(end)
  const sealed=sealBlock(db,{blockNumber:blockNumber(1),endEvent:end,history:{tokens:5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}).acceptance
  const next=session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'});ordinary(next)
  const input=():AcceptPrecheck=>{
    const tail=db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!,view=captureContext(db,{rawEnd:rawCut(Number(tail.seq)+1),blockNumbers:[]})
    return {context:{dependsOnActivityId:view.dependsOnActivityId!,basisActivityId:view.basisActivityId,controlOverrides:null,inputTokens:100},history:{measurementActivityId:sealed.foregroundHistoryMeasurementActivityId},blocks:[]}
  }
  const firstInput=input(),initial=acceptPrecheck(db,firstInput).acceptance
  const a=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  const fore=(price=rule())=>beginForegroundCall(db,{route:{provider:'p',model:'m'},price,inputBasisActivityId:input().context.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:100,
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})
  const finish=(start:CallStart,kind:'committed'|'abandoned'='committed',pull=true)=>transaction(db,true,()=>{
    const price=originalCallPrice(db,start.startActivityId)
    let id:number,payload:string|null=null
    if(kind==='committed') {
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:pull ? {kind:'stop'} : {kind:'aborted',failure:{code:'aborted',message:'not pulled'}}}})
      const event=session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
      id=insertRaw(db,prepareEvent(event),start.startActivityId).raw.activityId
      const route=Number(db.prepare('SELECT COUNT(*) n FROM foreground_settlements WHERE hasBillingEvidence=1').get()!.n)+1,prior=db.prepare('SELECT priceEvidenceOrdinal FROM foreground_settlements WHERE priceActivityId=? AND hasBillingEvidence=1 ORDER BY eventActivityId DESC LIMIT 1').get(price.activityId),ordinal=prior===undefined ? 1 : Number(prior.priceEvidenceOrdinal)+1
      // Controlled successful end predecessors for source/period behavior, not a replacement
      // for the real H/J finish writer. No active economic member exists in these tests yet.
      db.prepare('INSERT INTO foreground_settlements VALUES (?,?,?,?,0,?,?,?)').run(id,start.routeId,Number(pull),price.activityId,pull ? route : null,pull ? ordinal : null,pull ? ordinal : null)
      const waiting=new WaitingChanges(db,activityId(id));waiting.settle();waiting.save()
    } else {
      const value=canonicalJsonHash({error:{name:'AbortError',message:'observed termination'}});payload=value.hash
      const existing=db.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(value.hash)
      if(existing===undefined) db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(value.hash,value.json)
      else if(existing.payloadJson!==value.json) throw new Error('Fixture terminal content-address collision')
      id=a('foreground-request-end',start.startActivityId)
    }
    db.prepare('UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=?,endPayloadId=? WHERE startActivityId=?').run(id,kind,Number(pull),payload,start.startActivityId)
    db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1,localIncompleteCalls=localIncompleteCalls-?,providerIncompleteCalls=providerIncompleteCalls-? WHERE routeId=? AND purpose='foreground'").run(pull ? 0 : 1,pull ? 0 : 1,start.routeId)
    const source=readCallAccountingSource(db,activityId(id))
    if(!pull) {if(source.quality===null) throw new Error('Expected foreground quality source');acceptNoPullQuality(db,source.quality)}
    else for(const calculator of ['local','provider']) db.prepare('INSERT INTO pending_call_calculations VALUES (?,?)').run(start.startActivityId,calculator)
    return source
  })
  const maintenance=(task:number)=>{
    const call=beginMaintenanceCall(db,{taskStartActivityId:activityId(task),route:{provider:'p',model:'m'},price:rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual task instruction'}],
      cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const end=a('maintenance-call-end',call.startActivityId)
    db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(end,call.startActivityId)
    db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,?)').run(end,'{"finish":{"kind":"stop"}}')
    db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1 WHERE routeId=? AND purpose=(SELECT CASE kind WHEN 'summary-batch-start' THEN 'summary' ELSE 'decision' END FROM activities WHERE activityId=?)").run(call.routeId,task)
    for(const calculator of ['local','provider']) db.prepare('INSERT INTO pending_call_calculations VALUES (?,?)').run(call.startActivityId,calculator)
    return activityId(end)
  }
  const after=()=>{
    const payload=canonicalJsonHash('prepared');db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
    const batch=a('summary-batch-start');db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(batch,sealed.sealActivityId,batch-1,payload.hash)
    db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(batch)
    const summaryEnd=maintenance(batch),validation=a('summary-validation');db.prepare("INSERT INTO summary_validations VALUES (?,?,'{}')").run(validation,summaryEnd);db.prepare("INSERT INTO summary_validation_targets VALUES (?,1,'accepted',NULL)").run(validation)
    const complete=a('summary-batch-end',batch);db.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(complete,batch)
    db.prepare('INSERT INTO summary_results VALUES (?,1,?,?,?,?)').run(complete,payload.hash,payload.hash,payload.hash,validation)
    db.prepare('INSERT INTO block_ratings VALUES (?,1,0,?)').run(complete,sealed.foregroundHistoryMeasurementActivityId)
    db.prepare('UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=? WHERE number=1').run(complete,complete)
    db.exec('UPDATE session_statistics SET summarizedBlocks=1;UPDATE preparation_volume SET pendingMeasurements=0')
    return {summaryEnd,complete:activityId(complete)}
  }
  const installAfter=(beforeControls:import('../../src/call/request-controls.js').RequestControlOverrides=null,headerAfterBefore?:import('@deepseek-ai/dsh-session').EpochHeader)=>{
    const summary=after(),source=input(),check=acceptPrecheck(db,{...source,blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:summary.complete,rawContextTokens:100,reducedContextTokens:60,minimalContextTokens:20,hiddenContextTokens:10,prefixContextTokens:80}]}).acceptance
    const task=a('decision-task-start');db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,1)').run(task,check.contextMeasurementActivityId,check.foregroundHistoryMeasurementActivityId)
    db.prepare('INSERT INTO decision_task_targets VALUES (?,1,?)').run(task,check.samples[0]!.activityId)
    const decisionEnd=maintenance(task)
    return transaction(db,true,()=>{
      const plan=a('local-measurement')
      db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,decisionTaskStartActivityId) VALUES (?,'plan',?,?,60,?)").run(plan,decisionEnd,source.context.basisActivityId,task)
      const decision=a('decision',task);db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision,task)
      db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,Hkv,Hquality,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule,netMeasurementActivityId) VALUES (?,?,0.1,0,0,'known','known','unknown','unknown','unknown',?,?)").run(decision,canonicalJson(['accounting',task]),canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']),plan)
      db.prepare("INSERT INTO decision_choices VALUES (?,1,'reduced',1)").run(decision);db.prepare('INSERT INTO authorized_applications VALUES (?,1)').run(decision);db.prepare('INSERT INTO pending_applications VALUES (?,1)').run(decision)
      // Typed post-authorization before is a distinct real measurement, then a distinct adoption.
      const before=a('local-measurement'),depends=Number(db.prepare('SELECT activityId FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.activityId)
      db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId,controlOverridesJson) VALUES (?,'context',?,?,100,?,?,?)").run(before,depends,decision,check.foregroundHistoryMeasurementActivityId,initial.contextMeasurementActivityId,beforeControls===null ? null : JSON.stringify(beforeControls))
      const adoption=a('before-adoption');db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?').run(before,adoption,decision)
      // An explicit real administrative header interleaves a/m and receipt only in this
      // source-reader counterpart. It is not a live replacement/checkpoint execution claim.
      if(headerAfterBefore!==undefined) insertRaw(db,prepareEvent(session.append('request/header',{reason:'initial',header:headerAfterBefore})))
      const members=db.prepare('SELECT seq FROM block_sources WHERE blockNumber=1 ORDER BY seq').all().map(row=>Number(row.seq))
      const message=buildReplacementCarrier({decisionKey:canonicalJson(['accounting',task]),ownerSessionId:'accounting',choice:{blockNumber:1,hash:'A'.repeat(43),targetRepresentation:'reduced'},text:'prepared'})
      if(message.role!=='user') throw new Error('Expected the actual visible carrier')
      const event=session.append('user/message',message,{surfaceOp:{op:'replace',startSeq:SessionSeq(members[0]!),endSeq:SessionSeq(members.at(-1)!)},sourceEventSeqs:members.map(SessionSeq)})
      const receipt=insertRaw(db,prepareEvent(event)).raw.activityId
      db.prepare('INSERT INTO replacement_receipts VALUES (?,?,1)').run(receipt,decision)
      const waiting=new WaitingChanges(db,receipt);waiting.exit(1);waiting.save()
      db.prepare('INSERT INTO block_ratings VALUES (?,1,1,?)').run(receipt,check.foregroundHistoryMeasurementActivityId)
      db.prepare("UPDATE blocks SET representation='reduced',currentRatingActivityId=?,expiryActivityId=NULL WHERE number=1").run(receipt)
      const id=activityId(a('local-measurement'))
      db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'after',?,?,60,?,?)").run(id,receipt,receipt,check.foregroundHistoryMeasurementActivityId,id)
      db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(receipt,decision,id)
      db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=?').run(decision)
      adoptAfterQualityBaseline(db,id)
      db.exec('UPDATE session_statistics SET reducedBlocks=1,completedCompressions=1')
      return {activityId:id,receiptActivityId:receipt,decisionEnd,summaryEnd:summary.summaryEnd}
    })
  }
  return {db,session,rule,input,firstInput,initial,fore,finish,installAfter,a,ordinary}
}
