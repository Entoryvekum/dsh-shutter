import { afterEach,describe,expect,it,vi } from 'vitest'
import { setImmediate as immediate } from 'node:timers/promises'
import { LlmError,LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions,StreamChunk } from '@deepseek-ai/dsh-llm'
import { blockNumber } from '../src/storage/primitives.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { MaintenanceTaskFailure } from '../src/maintenance/maintenance-task-failure.js'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import { MaintenanceRunner } from '../src/maintenance/maintenance-runner.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import type { DecisionCompletion } from '../src/storage/maintenance/maintenance-types.js'

function completed(result: DecisionCompletion | null): DecisionCompletion {
  expect(result).not.toBeNull()
  if (result === null) throw new Error('Expected the unchanged real decision sources to complete')
  return result
}

type Fixture=Awaited<ReturnType<typeof maintenanceDecisionFixture>>
const fixtures:Fixture[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0))await f.close()})
async function fixture(options:Parameters<typeof maintenanceDecisionFixture>[0]={}){const f=await maintenanceDecisionFixture(options);fixtures.push(f);return f}
function choices(f:Fixture,representation:'raw'|'reduced'|'minimal'|'hidden'='hidden'){
  return f.original.capture.blocks.map(captured=>({id:captured.block.blockNumber,hash:captured.block.hash!.slice(0,8),representation,
    ...(representation==='hidden'?{}:{rating:{retentionLevel:2}})}))
}
function chunks(values:readonly unknown[],finish:'tool-calls'|'stop'|'max-tokens'='stop'):StreamChunk[]{return[
  {type:'block-end',index:0,block:{type:'text',text:JSON.stringify({decisions:values})}},
  {type:'usage',usage:{inputTokens:17,outputTokens:11,cacheReadTokens:0,cacheWriteTokens:0}}, {type:'finish',reason:{kind:finish}}]}
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void;const promise=new Promise<T>(yes=>{resolve=yes});return{promise,resolve}}
function calls(f:Fixture){return f.sql(db=>db.prepare('SELECT startActivityId,endActivityId,baseCallStartActivityId FROM maintenance_calls WHERE taskStartActivityId=? ORDER BY startActivityId').all(f.task.taskStartActivityId))}

/** Actual scripts cross SDK middleware/Source/Sender, Native and worker SQL. No model network,
 * external replacement/checkpoint/receipt, or production Runtime scheduling is claimed here. */
describe('real decision Runner to permanent authorization',()=>{
  it('accepts the complete set, original plan/evidence and permanent auth, without adopting before or applying anything',async()=>{
    const f=await fixture(),requests:GenerateOptions[]=[]
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){requests.push(request);yield*chunks(choices(f))})
    const result=completed(await f.run())
    expect(result.authorizedBlockNumbers).toEqual([1,2]);expect(result.planMeasurementActivityId).not.toBeNull();expect(requests).toHaveLength(1)
    expect(calls(f)).toHaveLength(1);expect(calls(f)[0]!.endActivityId).not.toBeNull()
    expect(f.sql(db=>db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(f.task.taskStartActivityId)!.endActivityId)).toBe(result.decisionActivityId)
    expect(f.sql(db=>db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(result.decisionActivityId))).toEqual({beforeMeasurementActivityId:null,beforeAdoptionActivityId:null})
    expect(f.sql(db=>db.prepare('SELECT COUNT(*) n FROM pending_applications WHERE decisionActivityId=?').get(result.decisionActivityId)!.n)).toBe(2)
    expect(f.sql(db=>db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n)).toBe(0)
    expect(f.sql(db=>db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n)).toBe(0)
    const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.calls[0]!.localBill.status).toBe('known');expect(detail.calls[0]!.providerBill.status).toBe('known')
    expect(detail.decision!.choices.map(choice=>choice.hash)).toEqual(f.original.capture.blocks.map(block=>block.block.hash))
    expect(detail.decision!.plan!.basisActivityId).toBe(f.original.capture.basisActivityId)
    expect(detail.decision!.plan!.dependsOnActivityId).toBe(calls(f)[0]!.endActivityId)
    expect(f.faults).toEqual([])
  })
  it('commits all-renewal NA and exits old intervals without a plan or final economic capture',async()=>{
    const f=await fixture(),economics=vi.spyOn(f.binding.store,'captureDecisionEconomics'),inspect=vi.spyOn(f.meter,'inspect')
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks(choices(f,'raw'))})
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(result.planMeasurementActivityId).toBeNull();expect(result.authorizedBlockNumbers).toEqual([]);expect(economics).not.toHaveBeenCalled()
    expect(inspect.mock.calls.every(([request])=>request.inputs.every(input=>(input.blocks?.length??0)===0))).toBe(true)
    expect(Object.values(detail.decision!.amounts).every(amount=>amount.status==='not-applicable'&&amount.amount===null)).toBe(true)
    expect(detail.decision!.cacheEvidence).toEqual([]);expect(detail.decision!.tierTerms).toEqual([]);expect(detail.decision!.uncachedTargets).toEqual([])
    expect(f.sql(db=>db.prepare('SELECT exitActivityId FROM economic_intervals').all()).every(interval=>interval.exitActivityId!==null)).toBe(true)
    expect((await f.binding.store.readBlocks({afterNumber:null,limit:10})).blocks.filter(block=>block.blockNumber<=2).map(block=>block.rating!.retentionLevel)).toEqual([2,2])
  })
  it('rejects same-reply duplicates, retains other valid choices and repairs from JSON feedback',async()=>{
    const f=await fixture(),requests:GenerateOptions[]=[]
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      requests.push(request);const selected=choices(f)
      yield*chunks(requests.length===1?[selected[0],{...selected[0],representation:'minimal',rating:{retentionLevel:3}},selected[1]]
        :[{...selected[1],representation:'raw',rating:{retentionLevel:4}},{...selected[0],representation:'minimal',rating:{retentionLevel:3}}])
    })
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(requests).toHaveLength(2);expect(calls(f)[1]!.baseCallStartActivityId).toBe(calls(f)[0]!.startActivityId)
    expect(requests[1]!.messages.some(message=>message.role==='assistant'&&message.content.some(part=>part.type==='tool-call'))).toBe(false)
    expect(requests[1]!.messages.filter(message=>message.role==='user').map(message=>JSON.stringify(message.content)).join('\n')).toContain('appears more than once')
    expect(detail.decision!.choices).toMatchObject([{blockNumber:1,targetRepresentation:'minimal',retentionLevel:3},{blockNumber:2,targetRepresentation:'hidden',retentionLevel:null}])
    expect(result.authorizedBlockNumbers).toEqual([1,2])
    expect(f.handle.agent.session.snapshotEvents().some(event=>event.type==='tool/result')).toBe(false)
  })
  it('does not promote a malformed JSON prefix at the output limit into a complete choice',async()=>{
    const f=await fixture({count:1})
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){
      yield{type:'block-end',index:0,block:{type:'text',text:'{"decisions":[{"id":1'}}
      yield{type:'usage',usage:{inputTokens:7,outputTokens:3,cacheReadTokens:0,cacheWriteTokens:0}}
      yield{type:'finish',reason:{kind:'max-tokens'}}
    })
    await expect(f.run()).rejects.toBeInstanceOf(MaintenanceTaskFailure)
    const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.decision).toBeNull();expect(detail.calls).toHaveLength(1)
    expect(detail.calls[0]!.response!.assembledResponse).toEqual([{type:'text',text:'{"decisions":[{"id":1'}])
    expect(detail.calls[0]!.providerBill.status).toBe('known')
  })
  it('reads live participation at final ordered execution after a queued peer really begins its first pull',async()=>{
    const f=await fixture({count:1}),startReady=deferred(),startRelease=deferred(),peerEntered=deferred(),peerRelease=deferred(),barrierRelease=deferred(),planDone=deferred()
    const reserve=f.binding.ordered.reserve.bind(f.binding.ordered),inspect=f.meter.inspect.bind(f.meter)
    let peerA:number|undefined,heldStart=false
    vi.spyOn(f.binding.ordered,'reserve').mockImplementation(((capture:()=>unknown,execute:(input:unknown)=>unknown)=>{
      const issued=reserve(capture,execute)
      // Delay only the caller after the real start TX/Ordered action has retired. No live
      // participation value or actual queue responsibility is fabricated by this test gate.
      return issued.then(async value=>{
        if(!heldStart&&value!==null&&typeof value==='object'&&'call'in value&&'kind'in value&&value.kind==='started'){
          heldStart=true;peerA=(value as {call:{startActivityId:number}}).call.startActivityId;startReady.resolve();await startRelease.promise
        }
        return value
      })
    }) as typeof f.binding.ordered.reserve)
    vi.spyOn(f.meter,'inspect').mockImplementation((request,signal)=>{
      const actual=inspect(request,signal)
      if(request.inputs.some(input=>input.id==='plan')){
        void f.binding.ordered.captureCurrent(()=>barrierRelease.promise)
        void Promise.all([actual,actual.actual]).then(()=>planDone.resolve())
      }
      return actual
    })
    const unregister=f.ctx.llm.registerAdapter(['background'],new class extends LlmAdapter{async*stream():AsyncIterable<StreamChunk>{
      peerEntered.resolve();await peerRelease.promise;yield{type:'usage',usage:{inputTokens:9,outputTokens:2}};yield{type:'finish',reason:{kind:'stop'}}
    }})
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks(choices(f))})
    const captures=vi.spyOn(f.binding.store,'captureDecisionEconomics')
    try{
      await f.intake.withApplicationSource(async()=>f.original,async(_first,at)=>{
        let runner:MaintenanceRunner,peer:MaintenanceCallSender
        const owners=()=>[runner,peer]
        runner=new MaintenanceRunner({ctx:f.ctx,binding:f.binding,meter:f.meter,sourceAt:at,readLiveReferences:owners})
        peer=new MaintenanceCallSender({ctx:f.ctx,binding:f.binding,meter:f.meter,sourceAt:at,readLiveReferences:owners,taskStartActivityId:f.task.taskStartActivityId,rawEnd:f.original.capture.rawEnd})
        const sending=peer.send({route:{provider:'background',model:'engine'},price:f.price,controls:{purpose:'compaction'},baseCallStartActivityId:null,parts:[{local:'independent real pending peer input'}]},f.binding.signal)
        let running:Promise<unknown>|undefined
        try{
          await startReady.promise;expect(peer.readReference()?.participation).toBe('unpulled')
          running=runner.runDecision(f.task.taskStartActivityId,f.original,{route:{provider:'startup-test',model:'fixed'},price:f.price,controls:f.controls},0.1,f.binding.signal)
          await planDone.promise;await immediate()
          startRelease.resolve();await peerEntered.promise
          expect(peer.readReference()?.participation).toBe('observed-pull')
          barrierRelease.resolve();await running
          expect(captures).toHaveBeenCalledTimes(2) // Native source and actual adoption position.
          for (const [input] of captures.mock.calls)
            expect(input.liveReferences).toContainEqual({startActivityId:peerA,participation:'pulled'})
          expect(f.sql(db=>db.prepare('SELECT endActivityId FROM maintenance_calls WHERE startActivityId=?').get(peerA!)!.endActivityId)).toBeNull()
        }finally{startRelease.resolve();barrierRelease.resolve();peerRelease.resolve();await Promise.allSettled([sending,...(running?[running]:[])]);await peer.close()}
      })
    }finally{await unregister()}
  })

  it('retains complete MAX choices and starts a real fresh root for the missing target without inventing replay',async()=>{
    const f=await fixture(),requests:GenerateOptions[]=[]
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){requests.push(request);yield*chunks([choices(f)[Math.min(requests.length-1,1)]],requests.length===1?'max-tokens':'stop')})
    const result=completed(await f.run()),rows=calls(f)
    expect(result.authorizedBlockNumbers).toEqual([1,2]);expect(rows).toHaveLength(2);expect(rows[1]!.baseCallStartActivityId).toBeNull()
    expect(requests[1]!.messages.some(message=>message.role==='tool')).toBe(false)
    expect(requests[1]!.messages.some(message=>message.role==='assistant'&&message.content.some(block=>block.type==='tool-call'))).toBe(false)
    const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.calls.every(call=>call.providerBill.status==='known')).toBe(true)
    expect(detail.calls[0]!.response!.replayMessage).toBeNull()
  })
  it('only sends the final downgraded subset to Native coverage and selected waiting economics',async()=>{
    const f=await fixture(),captures=vi.spyOn(f.binding.store,'captureDecisionEconomics')
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks([choices(f,'raw')[0],choices(f)[1]])})
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(result.authorizedBlockNumbers).toEqual([2])
    expect(captures.mock.calls[0]![0].choices).toMatchObject([{blockNumber:1,targetRepresentation:'raw'},{blockNumber:2,targetRepresentation:'hidden'}])
    expect(detail.decision!.uncachedTargets.map(target=>target.blockNumber)).toEqual([2])
    expect(f.sql(db=>db.prepare('SELECT blockNumber FROM authorized_applications ORDER BY blockNumber').all())).toEqual([{blockNumber:2}])
    expect((await f.binding.store.readBlock({number:blockNumber(1)}))!.rating!.retentionLevel).toBe(2)
    expect((await f.binding.store.readBlock({number:blockNumber(2)}))!.representation).toBe('raw')
  })
  it.each([true,false])('preserves unknown K independently of manual force=%s',async force=>{
    const f=await fixture({count:1,unknownRoute:true,force})
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks(choices(f))})
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.decision!.amounts.Kcache).toEqual({status:'unknown',amount:null})
    expect(result.authorizedBlockNumbers).toEqual(force?[1]:[])
    expect(detail.decision!.plan).not.toBeNull()
  })
  it('keeps the original control/content I despite a later source message and rejects nonpositive measured net even under force',async()=>{
    const f=await fixture({count:1,longSummary:true}),originalLength=f.original.rawPrefix.length
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      expect(request.system).toBe('Independent actual decision call control')
      expect(JSON.stringify(request.messages)).not.toContain('Later raw must never become')
      yield*chunks(choices(f,'reduced'))
    })
    const result=completed(await f.run(undefined,async()=>{
      f.handle.agent.session.append('user/message',{id:'late-decision-message',role:'user',source:{kind:'user'},content:[{type:'text',text:'Later raw must never become the original I'}]} as never,{surfaceOp:'append'})
      await f.ctx.sessions.flush(f.handle.agent.session)
    })),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(result.authorizedBlockNumbers).toEqual([])
    expect(detail.decision!.plan!.basisActivityId).toBe(f.original.capture.basisActivityId)
    expect(f.original.rawPrefix).toHaveLength(originalLength)
    const d=f.sql(db=>db.prepare('SELECT original.inputTokens AS beforeTokens,plan.inputTokens AS afterTokens FROM decisions AS d JOIN activities AS da ON da.activityId=d.activityId JOIN decision_tasks AS task ON task.startActivityId=da.resultOfActivityId JOIN local_measurements AS original ON original.activityId=task.contextMeasurementActivityId JOIN local_measurements AS plan ON plan.activityId=d.netMeasurementActivityId').get()!)
    expect(Number(d.afterTokens)).toBeGreaterThanOrEqual(Number(d.beforeTokens))
  })
  it('treats Native result A plus actual B as a hard joined failure after preserving the real paid model end',async()=>{
    const f=await fixture({count:1}),A=new Error('actual plan result A'),B=new Error('actual plan exit B'),inspect=f.meter.inspect.bind(f.meter)
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks(choices(f))})
    vi.spyOn(f.meter,'inspect').mockImplementation((request,signal)=>{
      if(!request.inputs.some(input=>input.id==='plan'))return inspect(request,signal)
      const result=Promise.reject(A),actual=Promise.reject(B);void actual.catch(()=>{})
      return Object.defineProperty(result,'actual',{value:actual}) as unknown as ReturnType<typeof f.meter.inspect>
    })
    const failure=await f.run().then(()=>null,cause=>cause as unknown)
    expect(failure).toBeInstanceOf(AggregateError);expect(failure).not.toBeInstanceOf(MaintenanceTaskFailure)
    expect((failure as AggregateError).errors).toEqual([A,B]);expect((failure as Error).cause).toBe(A)
    const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.decision).toBeNull();expect(detail.calls[0]!.end).not.toBeNull()
    expect(detail.calls[0]!.providerBill.status).toBe('known');expect(detail.calls[0]!.localBill.status).toBe('known')
  })
  it('accepts copied complete public choices without inventing provider usage filtered by middleware', async () => {
    const f=await fixture({count:1})
    const adapter=vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){ yield*chunks(choices(f)) })
    const stop=f.ctx.on('llm/stream',(_request,next)=>(async function*(){
      for await (const chunk of next()) if(chunk.type!=='usage') yield structuredClone(chunk)
    })())
    try {
      const result=completed(await f.run())
      expect(adapter).toHaveBeenCalledTimes(1);expect(f.binding.signal.aborted).toBe(false)
      const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
      expect(detail.decision).not.toBeNull();expect(result.authorizedBlockNumbers).toEqual([1])
      expect(detail.calls[0]!.response!.streamOutcome.usage).toBeUndefined()
      expect(Object.keys(detail.calls[0]!.response!.streamOutcome)).toEqual(['finish'])
      expect(detail.calls[0]!.providerBill.status).toBe('unknown');expect(detail.calls[0]!.localBill.status).toBe('known')
    } finally {stop()}
  })

  it('cancels only a caller waiter without retiring the actual task, live sender or accepted source',async()=>{
    const f=await fixture({count:1}),entered=deferred(),release=deferred(),caller=new AbortController(),reason=new Error('only waiter left')
    let runner:MaintenanceRunner|undefined
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){entered.resolve();await release.promise;yield*chunks(choices(f))})
    const actual=f.run(undefined,value=>{runner=value})
    try{
      await entered.promise;const waiter=waitForExecution(actual,caller.signal);caller.abort(reason)
      await expect(waiter).rejects.toBe(reason)
      expect(runner!.readReference()?.participation).toBe('observed-pull')
      expect(calls(f)[0]!.endActivityId).toBeNull();expect(f.binding.signal.aborted).toBe(false)
      release.resolve();expect(completed(await actual).authorizedBlockNumbers).toEqual([1])
      expect(runner!.readReference()).toBeUndefined()
    }finally{release.resolve();await Promise.allSettled([actual])}
  })
  it('joins operation cancellation without importing unreceived cleanup usage before task exit, without a decision or automatic retry',async()=>{
    const f=await fixture({count:1}),entered=deferred(),release=deferred(),operation=new AbortController(),reason=new Error('actual task cancelled')
    const adapter=vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){
      entered.resolve();try{await release.promise;yield*chunks(choices(f)).slice(0,1)}
      finally{yield{type:'usage',usage:{inputTokens:23,outputTokens:13,cacheReadTokens:0,cacheWriteTokens:0}}}
    })
    let settled=false;const actual=f.run(operation.signal);void actual.then(()=>{settled=true},()=>{settled=true})
    try{
      await entered.promise;operation.abort(reason);await immediate()
      expect(settled).toBe(false);expect(calls(f)[0]!.endActivityId).toBeNull()
      release.resolve();await expect(actual).rejects.toMatchObject({name:'MaintenanceTaskStopped',taskStartActivityId:f.task.taskStartActivityId,signal:operation.signal,cause:reason})
      expect(adapter).toHaveBeenCalledTimes(1);expect(f.binding.signal.aborted).toBe(false)
      const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
      expect(detail.decision).toBeNull();expect(detail.calls[0]!.end!.kind).toBe('cancelled')
      expect(detail.calls[0]!.provider!.quantities).toBeNull()
      expect(detail.calls[0]!.providerBill.status).toBe('unknown')
      expect(detail.calls[0]!.response!.streamOutcome.usage).toBeUndefined()
    }finally{release.resolve();await Promise.allSettled([actual])}
  })
  it('records eligible provider retries as separate paid calls and never treats old failed output as a choice',async()=>{
    const f=await fixture({count:1}),requests:GenerateOptions[]=[],A=new LlmError('actual provider retry','RATE_LIMIT')
    vi.spyOn(f.ctx.llm,'providerRetryPolicy').mockReturnValue({mode:'normal',maxRetries:1,retryableCodes:['RATE_LIMIT'],initialDelayMs:1,maxDelayMs:1,jitterRatio:0})
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      requests.push(request)
      if(requests.length===1){yield*chunks(choices(f,'raw')).slice(0,-1);throw A}
      yield*chunks(choices(f))
    })
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(result.authorizedBlockNumbers).toEqual([1]);expect(detail.calls).toHaveLength(2)
    expect(detail.calls.map(call=>call.end!.kind)).toEqual(['error','complete'])
    expect(detail.calls[1]!.baseCallStartActivityId).toBe(detail.calls[0]!.startActivityId)
    expect(detail.calls[1]!.parts).toEqual([]);expect(requests[1]!.messages.some(message=>message.role==='assistant'&&message.content.some(block=>block.type==='tool-call'))).toBe(false)
    expect(detail.calls.every(call=>call.providerBill.status==='known')).toBe(true)
    expect(detail.decision!.choices).toMatchObject([{targetRepresentation:'hidden'}])
  })
  it.each(['invalid-json','wrong-shape'] as const)('does not fabricate a decision from %s and repairs against the actual response',async broken=>{
    const f=await fixture({count:1}),requests:GenerateOptions[]=[]
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request){
      requests.push(request)
      const value=requests.length===1?(broken==='invalid-json'?'not json':JSON.stringify({choices:choices(f)})):JSON.stringify({decisions:choices(f)})
      yield{type:'block-end',index:0,block:{type:'text',text:value}}
      yield{type:'usage',usage:{inputTokens:7,outputTokens:3,cacheReadTokens:0,cacheWriteTokens:0}};yield{type:'finish',reason:{kind:'stop'}}
    })
    const result=completed(await f.run())
    expect(result.authorizedBlockNumbers).toEqual([1]);expect(requests).toHaveLength(2)
    expect(calls(f)[1]!.baseCallStartActivityId).toBe(calls(f)[0]!.startActivityId)
    const detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(detail.decision!.choices).toMatchObject([{targetRepresentation:'hidden'}]);expect(detail.calls[0]!.providerBill.status).toBe('known')
  })

  it('uses a genuine late first summary with its original sample rating while preserving old I and old bI',async()=>{
    const f=await fixture({count:1,lateSummary:true}),before=JSON.stringify(f.original),captures=vi.spyOn(f.binding.store,'captureDecisionEconomics')
    expect(f.original.summaries).toEqual([]);expect(f.original.capture.blocks[0]!.block.summary).toBeNull()
    const task=await f.binding.store.readMaintenanceTaskPreparation({taskStartActivityId:f.task.taskStartActivityId})
    if(task.purpose!=='decision')throw new Error('Actual decision fixture changed its purpose')
    expect(task.targets[0]!.summary.completionActivityId).toBeGreaterThan(f.original.capture.basisActivityId)
    expect(task.targets[0]!.rating.activityId).toBe(task.targets[0]!.sample.ratingActivityId)
    vi.spyOn(f.adapter,'stream').mockImplementation(async function*(){yield*chunks(choices(f,'minimal'))})
    const result=completed(await f.run()),detail=await f.binding.store.readCallDetails({kind:'decision-task',taskStartActivityId:f.task.taskStartActivityId})
    expect(result.authorizedBlockNumbers).toEqual([1]);expect(JSON.stringify(f.original)).toBe(before)
    expect(detail.decision!.plan!.basisActivityId).toBe(task.context.basisActivityId)
    expect(detail.decision!.plan!.dependsOnActivityId).toBe(detail.calls[0]!.end!.activityId)
    expect(captures.mock.results).toHaveLength(2)
    for (const capture of captures.mock.results)
      expect((await capture.value).task.contextMeasurementActivityId).toBe(task.context.activityId)
  })

})
