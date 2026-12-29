import { afterEach,describe,expect,it,vi } from 'vitest'
import { beginDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { readDecisionTaskSource,prepareDecisionTaskSource,prepareDecisionLiveReferences,validateDecisionLiveReferences } from '../../src/storage/maintenance/decision-sources.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityBasis, activityId, rawCut } from '../../src/storage/primitives.js'
import type { DecisionChoice, ReadDecisionTaskSource } from '../../src/storage/maintenance/maintenance-types.js'
import { decisionTaskFixture } from './decision-task-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'

const fixtures:Awaited<ReturnType<typeof decisionTaskFixture>>[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) await f.close()})
async function fixture(options:Parameters<typeof decisionTaskFixture>[0]={}) {
  const f=await decisionTaskFixture(options);fixtures.push(f)
  const task=beginDecisionTask(f.db,f.input)
  const call=()=>beginMaintenanceCall(f.db,{taskStartActivityId:task.taskStartActivityId,route:{provider:'p',model:'m'},price:f.price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual decision instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const finish=(reason:string|null='max-tokens',endKind:'complete'|'error'|'cancelled'='complete',error:unknown=null)=>{
    const start=call(),end=finishMaintenanceCall(f.db,{startActivityId:start.startActivityId,endKind,pullObserved:true,response:{streamOutcome:{...(reason===null ? {} : {finish:reason==='error'||reason==='aborted' ? {kind:reason,failure:{code:'PROVIDER',message:'actual terminal failure'}} : {kind:reason}}),...(error===null ? {} : {error:error as never})},assembledResponse:[{type:'text',text:'large cold response '.repeat(5000)}],replayMessage:null,retainedToolCalls:null}}).acceptance
    return {start,end}
  }
  const choices:DecisionChoice[]=f.input.targets.map(target=>({blockNumber:target.blockNumber,hash:String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash),targetRepresentation:target.blockNumber===1 ? 'reduced' : 'raw',retentionLevel:2} as DecisionChoice))
  const completed=finish(),input:ReadDecisionTaskSource={taskStartActivityId:task.taskStartActivityId,callEndActivityId:completed.end.endActivityId,choices}
  const read=(changed:Partial<ReadDecisionTaskSource>={})=>transaction(f.db,false,()=>readDecisionTaskSource(f.db,{...input,...changed}))
  return {...f,taskInput:f.input,task,call,finish,completed,choices,input,read}
}

describe('unfinished decision actual immutable sources for final economic capture',()=>{
  it('reads actual task/call/summary sources, accepts normal capacity completion and keeps original late samples and fixed I',async()=>{
    const f=await fixture(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get(),source=f.read({choices:[...f.choices].reverse()})
    expect(source).toMatchObject({taskStartActivityId:f.task.taskStartActivityId,callEndActivityId:f.completed.end.endActivityId,sessionId:'decision-source',schedulingRoute:{provider:'p',model:'m'},force:false,rawEnd:f.session.seq,
      context:{activityId:f.task.contextMeasurementActivityId,basisActivityId:f.source.context.basisActivityId,inputTokens:300},quality:{firstExhaustion:null}})
    expect(source.targets.map(target=>target.choice)).toEqual(f.choices)
    expect(source.targets.map(target=>target.interval.sample.activityId)).toEqual(f.taskInput.targets.map(target=>target.measurementActivityId))
    expect(source.targets.every(target=>target.interval.sample.activityId>source.context.basisActivityId&&target.interval.exitActivityId===null)).toBe(true)
    expect(source.quality.current.activityId).toBe(source.context.activityId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    expect(f.db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
    expect(()=>readDecisionTaskSource(f.db,f.input as never)).toThrow('outer consistent transaction')
  })

  it('does not replace m_I/its baseline with a later ordinary reading and preserves the real first exhaustion after a drop',async()=>{
    const f=await fixture(),fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    const later=(tokens:number)=>acceptPrecheck(f.db,{context:{basisActivityId:captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}).basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:tokens,controlOverrides:null},history:{measurementActivityId:f.task.foregroundHistoryMeasurementActivityId},blocks:[]}).acceptance
    const high=later(896000),low=later(400),source=f.read()
    expect(low.contextMeasurementActivityId).toBeGreaterThan(high.contextMeasurementActivityId)
    expect(source.context.inputTokens).toBe(300);expect(source.quality.current.inputTokens).toBe(300)
    expect(source.quality.baseline.activityId).toBe(f.task.contextMeasurementActivityId)
    expect(source.quality.firstExhaustion).toMatchObject({activityId:high.contextMeasurementActivityId,inputTokens:896000})
    expect(source.context.basisActivityId).toBe(f.source.context.basisActivityId)
  })

  it('fails an out-of-protocol baseline replacement instead of attaching new mutable totals to old I',async()=>{
    const f=await fixture(),current=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    // Explicit corruption counterpart: the real producer never installs a second initial
    // self-baseline. A real after requires the later receipt writer/front exclusion. This
    // isolates the reader's period guard without pretending that protocol was executed.
    const id=Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run().lastInsertRowid)
    f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,200,?,?)")
      .run(id,current.dependsOnActivityId!,current.basisActivityId,f.task.foregroundHistoryMeasurementActivityId,id)
    expect(()=>f.read()).toThrow('crossed its actual quality baseline period')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
  })

  it('rejects malformed/partial/conflicting final choices and another real task response without changing facts',async()=>{
    const f=await fixture(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    for(const choices of [[],[f.choices[0]!,f.choices[0]!],[{...f.choices[0]!,retentionLevel:0}],[{...f.choices[0]!,targetRepresentation:'hidden',retentionLevel:1}],[{...f.choices[1]!,retentionLevel:null}],[{...f.choices[0]!,hash:'short'}]]) {
      expect(()=>prepareDecisionTaskSource({...f.input,choices} as never)).toThrow()
    }
    expect(()=>f.read({choices:[f.choices[0]!]})).toThrow('cover every fixed target')
    expect(()=>f.read({choices:f.choices.map(choice=>({...choice,hash:'A'.repeat(43)}))})).toThrow('complete block identity')
    const other=beginDecisionTask(f.db,f.taskInput),call=beginMaintenanceCall(f.db,{taskStartActivityId:other.taskStartActivityId,route:{provider:'p',model:'m'},price:f.price,generationOptions:{},baseCallStartActivityId:null,parts:[],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
    expect(()=>f.read({callEndActivityId:end.endActivityId})).toThrow('another task')
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBeGreaterThan(before!.n as bigint)
  })

  it('refuses an under-rated reduced choice before evaluation and accepts the correction',async()=>{
    const f=await fixture(), before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    expect(()=>f.read({choices:[{...f.choices[0]!,targetRepresentation:'reduced',retentionLevel:1},f.choices[1]!]})).toThrow('reduced')
    expect(f.read().targets[0]!.choice.retentionLevel).toBe(2)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
  })

  it.each([
    ['complete',null,null],['complete','stop',{code:'PROVIDER',message:'actual model error'}],['complete','aborted',null],['error','stop',null],['cancelled','stop',null],
  ] as const)('cannot promote %s/%s with an actual failed/unterminated new response',async(kind,reason,error)=>{
    const f=await fixture(),output=f.finish(reason,kind,error),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    expect(()=>f.read({callEndActivityId:output.end.endActivityId})).toThrow('Failed or unterminated')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    expect(f.read().context.activityId).toBe(f.task.contextMeasurementActivityId)
  })

  it.each(['context','sample','interval','call-end','response','route'] as const)('fails a broken promised %s source rather than reselecting or returning unknown',async(kind)=>{
    const f=await fixture();f.db.exec('PRAGMA foreign_keys=OFF')
    if(kind==='context') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.task.contextMeasurementActivityId)
    if(kind==='sample') f.db.prepare('DELETE FROM block_measurements WHERE activityId=?').run(f.taskInput.targets[0]!.measurementActivityId)
    if(kind==='interval') f.db.prepare('DELETE FROM economic_intervals WHERE measurementActivityId=?').run(f.taskInput.targets[0]!.measurementActivityId)
    if(kind==='call-end') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(f.completed.end.endActivityId)
    if(kind==='response') f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(f.completed.end.endActivityId)
    if(kind==='route') f.db.prepare('DELETE FROM routes WHERE routeId=?').run(f.task.schedulingRouteId)
    expect(()=>f.read()).toThrow()
    try {f.read()} catch(error) {expect((error as Error).name).not.toBe('DomainCommandRejected')}
    expect(f.db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
  })

  it('reads narrow metadata even when actual context controls and actual response bodies are large',async()=>{
    const f=await fixture({controls:controlOverrides({tools:[{name:'large',description:'x'.repeat(65536),parameters:{type:'object',properties:{}}}]})}),sql:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(query=>{sql.push(query);return prepare(query)})
    expect(f.read().targets).toHaveLength(2)
    expect(sql.every(query=>!query.includes('controlOverridesJson')&&!query.includes('payloadJson')&&!query.includes('assembledResponseJson')&&!query.includes('replayMessageJson')&&!query.includes('retainedToolCallsJson'))).toBe(true)
    expect(sql.filter(query=>query.includes('FROM tool_calls AS call')&&query.includes('WHERE call.resultEventActivityId IS NULL'))).toHaveLength(1)
    const query=sql.find(query=>query.includes('FROM decision_task_targets AS target'))!,plan=prepare('EXPLAIN QUERY PLAN '+query).all(f.task.taskStartActivityId).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH target USING .*\(taskStartActivityId=\?\)/);expect(plan).not.toContain('SCAN')
  })

  it('validates bounded live Owner evidence against actual sources without creating participation facts',async()=>{
    const f=await fixture(),call=f.call(),basis=activityBasis(Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    const proof=[{startActivityId:call.startActivityId,participation:'unpulled' as const}]
    transaction(f.db,false,()=>validateDecisionLiveReferences(f.db,proof,basis))
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    expect(()=>prepareDecisionLiveReferences([...proof,...proof])).toThrow('repeat')
    expect(()=>prepareDecisionLiveReferences([...proof,...proof,...proof])).toThrow('at most two')
    expect(()=>transaction(f.db,false,()=>validateDecisionLiveReferences(f.db,[{startActivityId:activityId(999999),participation:'pulled'}],basis))).toThrow('no accepted call')
    const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'cancelled',pullObserved:false,response:{streamOutcome:{error:{code:'TRANSPORT',message:'factory failed before pull'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
    transaction(f.db,false,()=>validateDecisionLiveReferences(f.db,proof,activityBasis(end.endActivityId)))
    expect(()=>transaction(f.db,false,()=>validateDecisionLiveReferences(f.db,[{startActivityId:call.startActivityId,participation:'pulled'}],activityBasis(end.endActivityId)))).toThrow('cannot override')
    expect(f.db.prepare('SELECT endPullObserved FROM maintenance_calls WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBe(0n)
    const unknown=f.call(),unknownEnd=finishMaintenanceCall(f.db,{startActivityId:unknown.startActivityId,endKind:'error',pullObserved:null,response:{streamOutcome:{error:{code:'TRANSPORT',message:'lost actual participation evidence'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
    expect(()=>transaction(f.db,false,()=>validateDecisionLiveReferences(f.db,[{startActivityId:unknown.startActivityId,participation:'pulled'}],activityBasis(unknownEnd.endActivityId)))).toThrow('cannot override')
  })
})
