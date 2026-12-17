import { createMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { auditFixture } from '../preparation-record-fixture.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { insertRaw } from '../../src/storage/core/raw.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { BlockRepresentation } from '../../src/storage/primitives.js'
import { overviewFixture } from './overview-fixture.js'

/** Genuine initialization, intake, seals, summary task/call/validation/completion isolate the
 * read model. Accepted application receipts below are explicit typed counterparts until the
 * real application writer exists; this fixture is not a complete construction/fork certificate. */
export async function archiveFixture() {
  const f=await overviewFixture(),db=f.db
  const seals=[],emptyOriginals:SessionEvent[]=[]
  for(const number of [1,2,3,4,5]) {
    seals.push(f.sealed(number, () => {
      if(number > 1) {
        const original=f.session.append('system/message',{turn:1,step:1,message:createMessage({role:'system',source:{kind:'system-prompt'},content:[]})},{surfaceOp:'append'})
        f.ordinary(original);emptyOriginals.push(original)
      }
    }))
  }
  const basis=Number(db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
  const batch=beginSummaryBatch(db,{kind:'fresh',sourceEndActivityId:seals[3]!.sealActivityId,basisActivityId:activityBasis(basis),instruction:'complete archive source',blockNumbers:[1,2,3,4].map(blockNumber)})!
  const call=beginMaintenanceCall(db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual fixed archive summary input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const end=finishMaintenanceCall(db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'complete four summaries'}],replayMessage:null,retainedToolCalls:null}}).acceptance
  const validation=recordSummaryValidation(db,{callEndActivityId:end.endActivityId,diagnostic:{},targets:[1,2,3,4].map(number=>({blockNumber:blockNumber(number),status:'accepted' as const,reason:null}))}).validationActivityId
  completeSummary(db,{batchStartActivityId:batch.batchStartActivityId,results:[1,2,3,4].map(number=>({blockNumber:blockNumber(number),acceptedAtValidationActivityId:validation,reduced:'',minimal:'minimal '+number,retentionLevel:0,audit:auditFixture(number,Buffer.alloc(32,number).toString('base64url'),'','minimal '+number)}))})
  const check=f.precheck(),a=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  function replacement(number:number,kind:Exclude<BlockRepresentation,'raw'>) {return transaction(db,true,()=>{
    // Only already-accepted receipt/source projection is supplied here. This is deliberately
    // not the D plan/economics/before/after protocol and never stands in for its integration.
    const task=a('decision-task-start');db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,1)').run(task,check.contextMeasurementActivityId,check.foregroundHistoryMeasurementActivityId)
    const sample=a('block-measurement'),rating=db.prepare('SELECT summaryActivityId FROM blocks WHERE number=?').get(number)!.summaryActivityId!
    db.prepare('INSERT INTO block_measurements VALUES (?,?,?,?,100,60,20,10,80)').run(sample,number,check.contextMeasurementActivityId,rating)
    db.prepare('INSERT INTO decision_task_targets VALUES (?,?,?)').run(task,number,sample)
    const decision=a('decision',task);db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision,task)
    db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule) VALUES (?,?,0.1,'unknown','unknown','unknown','unknown','unknown',?)").run(decision,canonicalJson(['overview',task]),canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']))
    db.prepare('INSERT INTO decision_choices VALUES (?,?,?,?)').run(decision,number,kind,kind==='hidden' ? null : 1)
    db.prepare('INSERT INTO authorized_applications VALUES (?,?)').run(decision,number)
    const before=a('local-measurement'),depends=db.prepare('SELECT activityId FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.activityId!
    db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)").run(before,depends,decision,check.foregroundHistoryMeasurementActivityId,db.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(check.contextMeasurementActivityId)!.baselineMeasurementActivityId!)
    const adoption=a('before-adoption');db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?').run(before,adoption,decision)
    const members=db.prepare('SELECT seq FROM block_sources WHERE blockNumber=? ORDER BY seq').all(number).map(row=>Number(row.seq))
    const operation={surfaceOp:{op:'replace' as const,startSeq:SessionSeq(members[0]!),endSeq:SessionSeq(members.at(-1)!)},sourceEventSeqs:members.map(SessionSeq)}
    const message=buildReplacementCarrier({decisionKey:canonicalJson(['overview',task]),ownerSessionId:f.session.id,
      choice:{blockNumber:number,hash:Buffer.alloc(32,number).toString('base64url'),targetRepresentation:kind},
      text:kind==='hidden' ? null : kind==='reduced' ? '' : 'minimal '+number})
    const event=message.role==='system'
      ? f.session.append('system/message',{turn:1,step:1,message},operation)
      : f.session.append('user/message',message,operation)
    const receipt=insertRaw(db,prepareEvent(event)).raw
    db.prepare('INSERT INTO replacement_receipts VALUES (?,?,?)').run(receipt.activityId,decision,number)
    if(kind!=='hidden') db.prepare('INSERT INTO block_ratings VALUES (?,?,1,?)').run(receipt.activityId,number,check.foregroundHistoryMeasurementActivityId)
    db.prepare('UPDATE blocks SET representation=?,currentRatingActivityId=?,expiryActivityId=NULL WHERE number=?').run(kind,kind==='hidden' ? null : receipt.activityId,number)
    return receipt
  })}
  const receipts=[replacement(1,'reduced'),replacement(2,'minimal'),replacement(3,'hidden')]
  return {...f,seals,emptyOriginals,receipts,cut:()=>rawCut(f.session.seq),replacement}
}
