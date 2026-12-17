import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator,createAssistantMessage,createToolResultMessage,ReasoningEffortId,ToolCallId } from '@deepseek-ai/dsh-llm'
import { beginDecisionTask,prepareDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext,readBlock } from '../../src/storage/reads/reads.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { captureCallReferences } from '../../src/storage/accounting/call-references.js'
import { readCurrentBlockProtection } from '../../src/storage/maintenance/block-protection.js'
import { acceptLocalCallEntry } from '../../src/storage/accounting/call-entries.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { decisionTaskFixture } from './decision-task-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'

const fixtures:Awaited<ReturnType<typeof decisionTaskFixture>>[]=[]
afterEach(async()=>{vi.restoreAllMocks();await Promise.all(fixtures.splice(0).map(fixture=>fixture.close()))})
async function fixture(options:Parameters<typeof decisionTaskFixture>[0]={}) {const f=await decisionTaskFixture(options);fixtures.push(f);return f}

describe('actual decision task fixed-context/continuous-source transaction',()=>{
  it('keeps late sample identity/original basis and accepts independent equal tasks without changing business projections',async()=>{
    const f=await fixture(),before=f.db.prepare('SELECT * FROM session_statistics').get(),volume=f.db.prepare('SELECT * FROM preparation_volume').get()
    expect(f.accepted.samples.every(sample=>sample.activityId>f.source.context.basisActivityId)).toBe(true)
    const first=beginDecisionTask(f.db,f.input),second=beginDecisionTask(f.db,f.input)
    expect(first.contextMeasurementActivityId).toBe(f.accepted.contextMeasurementActivityId)
    expect(first.foregroundHistoryMeasurementActivityId).toBe(f.accepted.foregroundHistoryMeasurementActivityId)
    expect(first.targets).toEqual(f.input.targets);expect(second.taskStartActivityId).toBeGreaterThan(first.taskStartActivityId)
    expect(f.db.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(first.taskStartActivityId)).toEqual({kind:'decision-task-start',resultOfActivityId:null})
    expect(f.db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(first.taskStartActivityId)!.endActivityId).toBeNull()
    expect(f.db.prepare('SELECT * FROM session_statistics').get()).toEqual(before);expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual(volume)
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    const alternate=beginDecisionTask(f.db,{...f.input,schedulingRoute:{provider:'explicit',model:'future-model'},force:true})
    expect(alternate.schedulingRouteId).not.toBe(first.schedulingRouteId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM price_adoptions WHERE routeId=?').get(alternate.schedulingRouteId)!.n).toBe(0n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('rejects malformed selections and an actual call measurement used as a context without creating a partial task',async()=>{
    const f=await fixture(),measurement=acceptLocalCallEntry(f.db,{dependsOnActivityId:f.end.endActivityId,inputTokens:100,reasoningTokens:0,visibleOutputTokens:1,cacheRead:0,cacheWrite:100}).acceptance.measurementActivityId
    expect(()=>prepareDecisionTask({...f.input,targets:[]})).toThrow('nonempty')
    expect(()=>prepareDecisionTask({...f.input,targets:[f.input.targets[0]!,f.input.targets[0]!]})).toThrow('repeats')
    expect(()=>beginDecisionTask(f.db,{...f.input,contextMeasurementActivityId:measurement})).toThrow('ordinary context')
    expect(()=>beginDecisionTask(f.db,{...f.input,targets:[{...f.input.targets[0]!,measurementActivityId:f.input.targets[1]!.measurementActivityId}]})).toThrow('selected current')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(0n)
  })

  it('does not let force bypass a real latest-user protection or an unexpired initial rating',async()=>{
    const protectedFixture=await fixture({protectLast:true})
    expect(()=>beginDecisionTask(protectedFixture.db,{...protectedFixture.input,force:true})).toThrow('protected')
    expect(protectedFixture.db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(0n)
    expect(beginDecisionTask(protectedFixture.db,{...protectedFixture.input,targets:protectedFixture.input.targets.slice(0,1)}).targets).toHaveLength(1)
    const unexpired=await fixture({retention:4})
    expect(()=>beginDecisionTask(unexpired.db,{...unexpired.input,force:true})).toThrow('expired block')
  })

  it('does not absorb later unrelated raw into I or cancel selected intervals that remained continuous',async()=>{
    const f=await fixture(),cut=f.session.seq,future=f.user('later user stays in the open block'),count=f.db.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n
    expect(future.acceptance.raw.activityId).toBeGreaterThan(f.source.context.basisActivityId)
    const task=beginDecisionTask(f.db,f.input)
    expect(task.contextMeasurementActivityId).toBe(f.input.contextMeasurementActivityId)
    expect(task.targets).toEqual(f.input.targets)
    expect(f.db.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n).toBe(count)
    const common={taskStartActivityId:task.taskStartActivityId,route:{provider:'p',model:'m'},price:f.price,generationOptions:{},baseCallStartActivityId:null,cacheInput:{referenceStatus:'none' as const,referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1' as const}}
    expect(()=>beginMaintenanceCall(f.db,{...common,parts:[{sourceEventActivityId:future.acceptance.raw.activityId}]})).toThrow('fixed task input')
    const call=beginMaintenanceCall(f.db,{...common,parts:[{payload:'explicit original-I message part'}]})
    const sources=captureCallReferences(f.db,{route:{provider:'p',model:'m'},price:f.price,excludedUnpulledStartActivityIds:[]})
    expect(sources.inputs[0]).toMatchObject({purpose:'decision',taskStartActivityId:task.taskStartActivityId,basisActivityId:f.source.context.basisActivityId,rawEnd:cut})
    finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'cancelled',pullObserved:false,response:{streamOutcome:{error:{code:'ABORTED',message:'intentionally unpulled local source fixture'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}})
  })

  it('keeps permanent first exhaustion as a hard gate even when the caller names an earlier valid I',async()=>{
    const f=await fixture();f.user('new real input')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:896000,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:12000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},blocks:[]})
    expect(()=>beginDecisionTask(f.db,{...f.input,force:true})).toThrow('exhausted')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(0n)
  })

  it('uses real open-tool protection and requires a fresh installed sample after the actual result closes it',async()=>{
    const f=await fixture({openTool:true})
    expect(()=>beginDecisionTask(f.db,{...f.input,force:true})).toThrow('protected')
    const event=f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:ToolCallId('task-spanning-tool'),content:[{type:'text',text:'done'}],isError:false})},{surfaceOp:'append'});f.ordinary(event)
    expect(()=>beginDecisionTask(f.db,f.input)).toThrow('selected current')
    const current=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    const accepted=acceptPrecheck(f.db,{context:{basisActivityId:current.basisActivityId,dependsOnActivityId:current.dependsOnActivityId!,inputTokens:301,controlOverrides:null},history:{dependsOnActivityId:current.dependsOnActivityId!,reading:{tokens:12000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},blocks:f.accepted.samples.map(sample=>({blockNumber:sample.blockNumber,sourceRepresentation:sample.sourceRepresentation,ratingActivityId:sample.ratingActivityId,rawContextTokens:121,reducedContextTokens:61,minimalContextTokens:31,hiddenContextTokens:11,prefixContextTokens:6}))}).acceptance
    expect(accepted.intervals).toHaveLength(2)
    expect(()=>beginDecisionTask(f.db,{...f.input,targets:accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))})).toThrow('future theoretical basis')
    expect(beginDecisionTask(f.db,{...f.input,contextMeasurementActivityId:accepted.contextMeasurementActivityId,targets:accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))}).targets.map(target=>target.measurementActivityId)).toEqual(accepted.samples.map(sample=>sample.activityId))
  })

  it('rolls back a new route/start and the first target when the second actual target insert fails',async()=>{
    const f=await fixture(),count=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,prepare=f.db.prepare.bind(f.db),failure=new Error('second target insert failed')
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{
      const statement=prepare(sql)
      if(sql==='INSERT INTO decision_task_targets VALUES (?,?,?)') {const run=statement.run.bind(statement);vi.spyOn(statement,'run').mockImplementation((...args:unknown[])=>{if(args[1]===2) throw failure;return run(...args as never[])})}
      return statement
    })
    expect(()=>beginDecisionTask(f.db,{...f.input,schedulingRoute:{provider:'new',model:'new'}})).toThrow(failure)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(count)
    expect(f.db.prepare("SELECT routeId FROM routes WHERE provider='new'").get()).toBeUndefined()
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_task_targets').get()!.n).toBe(0n)
  })

  it.each(['context','seal','summary','interval'] as const)('fails broken promised %s sources without repairing them',async kind=>{
    const f=await fixture();f.db.exec('PRAGMA foreign_keys=OFF')
    if(kind==='interval') f.db.prepare('DELETE FROM economic_intervals WHERE measurementActivityId=?').run(f.input.targets[0]!.measurementActivityId)
    else {
      const id=kind==='context' ? f.input.contextMeasurementActivityId : kind==='seal' ? f.seals[0]!.sealActivityId : Number(f.db.prepare('SELECT summaryActivityId FROM blocks WHERE number=1').get()!.summaryActivityId)
      f.db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
    }
    let caught:unknown
    try {beginDecisionTask(f.db,f.input)} catch(cause) {caught=cause}
    expect(caught).toBeInstanceOf(Error);expect((caught as Error).name).toBe('Error')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(0n)
  })

  it('reads current protection once and never fetches large controls or cold summary bodies for task admission',async()=>{
    const controls=controlOverrides({system:'large control '.repeat(6000)}),f=await fixture({controls}),queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    beginDecisionTask(f.db,f.input)
    expect(queries.some(sql=>sql.includes('controlOverridesJson')||sql.includes('payloadJson')||sql.includes('reasonJson'))).toBe(false)
    expect(queries.filter(sql=>sql.includes('FROM tool_calls AS call')&&sql.includes('resultEventActivityId IS NULL'))).toHaveLength(1)
    expect(queries.filter(sql=>sql.includes('FROM user_inputs AS user'))).toHaveLength(1)
    const permanent=queries.find(sql=>sql.startsWith('SELECT block.number,block.hash'))!,current=queries.find(sql=>sql.startsWith('SELECT block.*,\n'))!
    expect(permanent).toBeDefined();expect(current).toBeDefined()
    for(const sql of [permanent,current]) {
      const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(1).map(row=>String(row.detail)).join('\n')
      expect(plan).toMatch(/SEARCH block USING INTEGER PRIMARY KEY \(rowid=\?\)/);expect(plan).not.toMatch(/SCAN/)
    }
    expect(prepare('SELECT COUNT(*) n FROM decision_task_targets').get()!.n).toBe(2n)
    // Same sole helper, boolean admission vs original complete metadata shape.
    const result=transaction(f.db,false,()=>{const protection=readCurrentBlockProtection(f.db);return {known:protection.has(3),value:protection.read(3)}})
    expect(result.known).toBe(true);expect(result.value.latestUserInputActivityId).not.toBeNull();expect(result.value.openToolCallIds).toEqual([])
  })

  it('preserves the prior metadata order by first protected block then ID for multiple real open tools',async()=>{
    const f=await fixture({openTool:true})
    const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const accepted=[]
    for(const id of ['z-new','a-new']) {
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
      const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'reasoning',text:'valid'},{type:'tool-call',id:ToolCallId(id),name:'read',arguments:'{}'}]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
      accepted.push(acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw)
    }
    expect(accepted[0]!.activityId).toBeLessThan(accepted[1]!.activityId)
    expect(readBlock(f.db,{number:blockNumber(3)})!.protection.openToolCallIds).toEqual(['task-spanning-tool','a-new','z-new'])
    const result=transaction(f.db,false,()=>{const protection=readCurrentBlockProtection(f.db);return {old:protection.has(1),open:protection.has(3),ids:protection.read(3).openToolCallIds}})
    expect(result).toEqual({old:true,open:true,ids:['task-spanning-tool','a-new','z-new']})
  })
})
