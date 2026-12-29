import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { decisionEconomicFixture } from './decision-economic-fixture.js'
import { captureDecisionEconomics,completeDecision } from '../../src/storage/maintenance/decisions.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { adoptAfterQualityBaseline } from '../../src/storage/maintenance/application-quality.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AdoptBefore, ApplicationTarget, CompleteDecision, DecisionChoice, DecisionEconomicSources } from '../../src/storage/maintenance/maintenance-types.js'

/** Domain evidence counterpart: real D acceptance receives controlled Native readings.
 * This does not run a model/Native, DSH replace/checkpoint or the future receipt writer. */
function evidence(source:DecisionEconomicSources):CompleteDecision {
  const downgraded=source.task.targets.filter(target=>target.choice.targetRepresentation!==target.interval.sample.sourceRepresentation),hash=(n:number)=>Buffer.alloc(32,n).toString('base64url')
  return {taskStartActivityId:source.task.taskStartActivityId,callEndActivityId:source.task.callEndActivityId,choices:source.task.targets.map(target=>target.choice),lowerTolerance:0.1,
    plan:downgraded.length===0 ? null : {inputTokens:source.task.context.inputTokens,planTokens:50,rewritePosition:10,inputHash:hash(1),planHash:hash(2),
      coverage:downgraded.map((target,index)=>({id:String(target.choice.blockNumber),ranges:[{start:20+index*50,end:40+index*50}],start:20+index*50,end:40+index*50}))},
    economics:downgraded.length===0 ? null : {basisActivityId:source.basisActivityId,liveReferences:[],routes:source.cache.routes.map(route=>({routeId:route.routeId,comparisons:route.alternatives.map(alternative=>({source:alternative.source,
      referenceInputHash:alternative.source.kind==='call' ? hash(route.routeId+2) : null,sharedPrefixTokens:alternative.source.kind==='none' ? 0 : alternative.source.kind==='unassociated' ? null : 0}))})),
      preview:source.tier.previewSource===null ? null : {status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}}}
}
export async function applicationsFixture(options:Parameters<typeof decisionEconomicFixture>[0]={}) {
  const f=await decisionEconomicFixture(options)
  function completeTask(task:ReturnType<typeof f.task>,choices:readonly DecisionChoice[]=task.choices) {
    const selected=choices
    const source=captureDecisionEconomics(f.db,{taskStartActivityId:task.started.taskStartActivityId,callEndActivityId:task.end.endActivityId,choices:selected,planInputTokens:50,liveReferences:[]})
    const input=evidence(source),result=completeDecision(f.db,input)
    return {task,source,input,result,d:result.acceptance.decisionActivityId}
  }
  function complete(choices?:readonly DecisionChoice[]) {return completeTask(f.task(undefined,undefined,undefined,true),choices)}
  // A second decision uses the real first receipts and a new, controlled original-history reading.
  function reducedTask(targets = f.input.targets) {
    f.user('later original advances the retained L2 lifetime')
    const fixed = captureContext(f.db, { rawEnd: rawCut(f.session.seq), blockNumbers: [] })
    const measured = acceptPrecheck(f.db, {
      context: { dependsOnActivityId: fixed.dependsOnActivityId!, basisActivityId: fixed.basisActivityId, inputTokens: 300, controlOverrides: null },
      history: { dependsOnActivityId: fixed.dependsOnActivityId!, reading: { tokens: 60000, anchorStartSeq: rawSeq(0), conversionBoundarySeq: rawCut(f.session.seq), anchorOffset: 0 } },
      blocks: targets.map(({ blockNumber }) => ({
        blockNumber, sourceRepresentation: 'reduced',
        ratingActivityId: activityId(Number(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=?').get(blockNumber)!.currentRatingActivityId)),
        rawContextTokens: 350, reducedContextTokens: 300, minimalContextTokens: 100, hiddenContextTokens: 50, prefixContextTokens: 10,
      })),
    }).acceptance
    const task = f.task(measured.contextMeasurementActivityId, measured.samples.map(sample => ({
      blockNumber: sample.blockNumber, measurementActivityId: sample.activityId,
    })), undefined, true)
    return { task, history: { measurementActivityId: measured.foregroundHistoryMeasurementActivityId } }
  }
  function renew() {
    const task=f.task(undefined,undefined,undefined,true),choices=task.choices.map(choice=>({...choice,targetRepresentation:'raw' as const,retentionLevel:2 as const}))
    return completeDecision(f.db,{taskStartActivityId:task.started.taskStartActivityId,callEndActivityId:task.end.endActivityId,choices,lowerTolerance:0.1,plan:null,economics:null}).acceptance.decisionActivityId
  }
  function reading(d:ReturnType<typeof complete>['d'],inputTokens=299):AdoptBefore&{readonly source:Extract<AdoptBefore['source'],{kind:'reading'}>} {
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    return {decisionActivityId:d,source:{kind:'reading',context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens,controlOverrides:options.controls??null},
      history:{measurementActivityId:f.accepted.foregroundHistoryMeasurementActivityId}}}
  }
  /** Typed receipt counterpart isolates read/adoption after partial application. All causal
   * FK/current/waiting/final-after facts agree. These are explicit SQL counterparts, not
   * external replacement/checkpoint or production receipt-writer acceptance. */
  function partial(d:ReturnType<typeof complete>['d'],target:ApplicationTarget) {
    return transaction(f.db,true,()=>{
      const event=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('typed partial carrier '+target.choice.blockNumber)},{surfaceOp:'append'})
      const id=activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('raw-event')").run().lastInsertRowid))
      f.db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(id,event.seq,event.type,canonicalJsonHash(event).hash)
      f.db.prepare('INSERT INTO replacement_receipts VALUES (?,?,?)').run(id,d,target.choice.blockNumber)
      const waiting=new WaitingChanges(f.db,id);waiting.exit(target.choice.blockNumber);waiting.save()
      const previous=String(f.db.prepare('SELECT representation FROM blocks WHERE number=?').get(target.choice.blockNumber)!.representation)
      if(target.choice.targetRepresentation!=='hidden') f.db.prepare('INSERT INTO block_ratings VALUES (?,?,?,?)').run(id,target.choice.blockNumber,target.choice.retentionLevel,f.db.prepare('SELECT foregroundHistoryMeasurementActivityId FROM decision_tasks WHERE endActivityId=?').get(d)!.foregroundHistoryMeasurementActivityId!)
      f.db.prepare('UPDATE blocks SET representation=?,currentRatingActivityId=?,expiryActivityId=NULL WHERE number=?').run(target.choice.targetRepresentation,target.choice.targetRepresentation==='hidden' ? null : id,target.choice.blockNumber)
      const columns={raw:null,reduced:'reducedBlocks',minimal:'minimalBlocks',hidden:'hiddenBlocks'} as const
      if(previous!=='raw') f.db.exec('UPDATE session_statistics SET '+columns[previous as keyof typeof columns]+'='+columns[previous as keyof typeof columns]+'-1')
      const next=columns[target.choice.targetRepresentation]
      if(next!==null) f.db.exec('UPDATE session_statistics SET '+next+'='+next+'+1')
      f.db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=? AND blockNumber=?').run(d,target.choice.blockNumber)
      if(f.db.prepare('SELECT 1 FROM pending_applications WHERE decisionActivityId=? LIMIT 1').get(d)===undefined) {
        const before=f.db.prepare('SELECT reading.foregroundHistoryMeasurementActivityId FROM decisions AS decision JOIN local_measurements AS reading ON reading.activityId=decision.beforeMeasurementActivityId WHERE decision.activityId=?').get(d)!
        const after=activityId(Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run().lastInsertRowid))
        f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'after',?,?,50,?,?)").run(after,id,id,before.foregroundHistoryMeasurementActivityId!,after)
        f.db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(id,d,after)
        f.db.exec('UPDATE session_statistics SET completedCompressions=completedCompressions+1')
        adoptAfterQualityBaseline(f.db,after)
      }
      return id
    })
  }
  return {...f,complete,completeTask,reducedTask,renew,reading,partial}
}
