import { fixtureDirectory } from './fixture-directory.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage,LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions,StreamChunk } from '@deepseek-ai/dsh-llm'
import { ContextMeter,CONTEXT_METER_SIGNATURE } from '../src/measurement/context-meter.js'
import { ForegroundSourceSink } from '../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../src/source/session-source-intake.js'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import { MaintenanceRunner } from '../src/maintenance/maintenance-runner.js'
import { createBlockStart,createBlockEnd,readBlockTag } from '../src/source/block-tag.js'
import { materializeStorageRoot,sessionPaths } from '../src/storage/core/paths.js'
import { assembleFixedBlockReadingsInput,assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import { measureFixedBlockReadings } from '../src/measurement/fixed-context-readings.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { rawCut, blockNumber } from '../src/storage/primitives.js'
import type { StoreCommit } from '../src/storage/core/store-types.js'
import type { FixedSourceRequestControls } from '../src/call/request-controls.js'
import { createStartupTestContext } from './startup-context.js'
import { readPreparationHints } from './preparation-hints.js'
import { auditFixture, summaryRecords } from './preparation-record-fixture.js'

const {SessionStore}=await import(new URL('../dist/storage/session-store.js',import.meta.url).href) as typeof import('../src/storage/session-store.js')
const {installStorageOwner,claimStorageBinding}=await import(new URL('../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const {tryAcquireTargetGuard}=await import(new URL('../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')
const options=nativeArtifacts.meter
const user=(text:string)=>createUserMessage({source:{kind:'user'},content:[{type:'text',text}]})

/** Actual Session/Source/Guard/Binding/worker and complete Native observations. The prior
 * summary uses a scripted adapter and current summary domain commands; this is not scheduler
 * permission to run parallel tasks, model quality, a production checkpoint or receipt proof. */
export async function maintenanceDecisionFixture(config:{count?:number;force?:boolean;unknownRoute?:boolean;longSummary?:boolean;lateSummary?:boolean;summaryRunner?:boolean}={}) {
  const directory=await mkdtemp(join(fixtureDirectory,'actual-')),host=await createStartupTestContext(false,{storageRoot:join(directory,'storage'),persistenceRoot:join(directory,'sessions')})
  const meter=new ContextMeter(options),handle=await host.ctx.agents.create({sessionId:SessionId('maintenance-decision')})
  handle.agent.model.select({provider:'startup-test',model:'fixed'})
  handle.agent.followup(user('Actual unmanaged SDK header, before the managed segment'))
  await handle.agent.whenIdle();await host.ctx.sessions.flush(handle.agent.session)
  const reader=await host.ctx.sessionPersistence.open(handle.agent.id,'read')
  let entry;try{entry=await reader.read(0)}finally{await reader.close()}
  const paths=sessionPaths(await materializeStorageRoot(join(directory,'blocks')),handle.agent.id),guard=(await tryAcquireTargetGuard(paths,false))!
  const owner=installStorageOwner({agent:handle.agent,canonicalRoot:paths.canonicalRoot,persistenceIdentity:host.ctx.sessionPersistence.identity,guard})
  const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},commits:StoreCommit[]=[],faults:unknown[]=[]
  const binding=claimStorageBinding(owner,held=>SessionStore.initialize({guard:held,meterSignature:CONTEXT_METER_SIGNATURE,onCommitted:change=>commits.push(change)},
    {rawEvents:entry.events,routes:[{provider:'startup-test',model:'fixed',price}]}))
  await binding.prepareResources()
  const sink=new ForegroundSourceSink(handle.agent,binding,cause=>faults.push(cause))
  const intake=new SessionSourceIntake({agent:handle.agent,binding,sink,persistence:host.ctx.sessionPersistence,entry:{rawEnd:rawCut(entry.events.length),read:entry,tail:[]},
    onFailure:cause=>faults.push(cause),replacement:async()=>{throw new Error('Decision Runner never performs replacement')},loadSummary:async captured=>{
      const {summary,rating}=captured.block
      if(summary===null||rating===null)throw new Error('Actual prepared source lost its accepted summary/rating')
      const payloads=await binding.store.readPayloads({payloadIds:[...new Set([summary.reducedPayloadId,summary.minimalPayloadId])]}),byId=new Map(payloads.map(value=>[value.payloadId,value]))
      const reduced=byId.get(summary.reducedPayloadId),minimal=byId.get(summary.minimalPayloadId)
      if(typeof reduced?.value!=='string'||typeof minimal?.value!=='string')throw new Error('Actual fixed summary lost its text')
      return{summary,rating,reduced:reduced.value,minimal:minimal.value}
    }})
  const close=async()=>{try{await binding.drain();await handle.dispose();await owner.closed}finally{try{await meter.dispose()}finally{await host.dispose()}}}
  try {
    const count=config.count??2,seals=[],controls:FixedSourceRequestControls={provider:'startup-test',model:'fixed',purpose:'compaction',system:'Original fixed I control 🙂',tools:handle.agent.session.requestHeader()!.tools??[]}
    for(let number=1;number<=count;number++) {
      const start=createBlockStart(number,Buffer.alloc(32,number).toString('base64url'))
      handle.agent.session.append('user/message',start,{surfaceOp:'append'})
      handle.agent.session.append('user/message',user(`Original block ${number} source. `.repeat(120)),{surfaceOp:'append'})
      const end=handle.agent.session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'})
      await host.ctx.sessions.flush(handle.agent.session)
      const source=await intake.capture(controls,[]),operation=measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(source),meter),history=await operation
      await operation.actual
      seals.push(await binding.ordered.captureCurrent(()=>binding.store.sealBlock({blockNumber:blockNumber(number),endEvent:end,history})))
    }
    handle.agent.session.append('user/message',createBlockStart(count+1,Buffer.alloc(32,99).toString('base64url')),{surfaceOp:'append'})
    handle.agent.session.append('user/message',user('Actual current user outside all decision targets'),{surfaceOp:'append'})
    await host.ctx.sessions.flush(handle.agent.session)
    const before=await intake.capture(controls,[]),measuring=measureFixedBlockReadings(assembleFixedBlockReadingsInput(before,[]),meter),historyOp=measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(before),meter)
    const measured=await measuring,history=await historyOp;await Promise.all([measuring.actual,historyOp.actual])
    const baseline=await binding.store.acceptPrecheck({context:measured.context,blocks:[],history:{dependsOnActivityId:measured.context.dependsOnActivityId,reading:history}})
    const early=config.lateSummary?await intake.capture(controls,seals.map(seal=>seal.blockNumber)):null
    const batch=await binding.store.beginSummaryBatch({kind:'fresh',sourceEndActivityId:seals.at(-1)!.sealActivityId,basisActivityId:before.capture.basisActivityId,
      instruction:'Scripted initial accepted preparations',blockNumbers:seals.map(seal=>seal.blockNumber)})
    if(batch===null)throw new Error('Actual initial summary unexpectedly reused another completion')
    const preparation=await binding.store.readMaintenanceTaskPreparation({taskStartActivityId:batch.batchStartActivityId})
    if(preparation.purpose!=='summary')throw new Error('Actual preparation changed its task kind')
    const large=config.longSummary?'Expanding accepted summary text '.repeat(1000):'short accepted text'
    const results=seals.map(seal=>({blockNumber:seal.blockNumber,reduced:large,minimal:config.longSummary?large:'tiny',retentionLevel:0 as const,
      audit:auditFixture(seal.blockNumber,Buffer.alloc(32,seal.blockNumber).toString('base64url'),large,config.longSummary?large:'tiny',0)}))
    const preparationRequests:GenerateOptions[]=[]
    const unregister=host.ctx.llm.registerAdapter(['preparation'],new class extends LlmAdapter{async *stream(request:GenerateOptions):AsyncIterable<StreamChunk>{
      preparationRequests.push(request)
      const text=request.messages.findLast(message=>message.role==='user'&&message.content.some(part=>part.type==='text'&&part.text.includes('The following JSON array lists the target blocks')))
        ?.content.filter(part=>part.type==='text').map(part=>part.text).join('')
      const records=config.summaryRunner ? readPreparationHints(text!).flatMap(target=>summaryRecords(target.id,target.hash,large,config.longSummary?large:'tiny',0,target.source_units)) : results.flatMap(result=>result.audit)
      yield{type:'block-end',index:0,block:{type:'text',text:JSON.stringify({records})}}
      yield{type:'usage',usage:{inputTokens:7,outputTokens:5,cacheReadTokens:0,cacheWriteTokens:0}};yield{type:'finish',reason:{kind:'stop'}}
    }})
    try {
      if(config.summaryRunner){
        await intake.withApplicationSource(async()=>before,async(_first,at)=>{
          const runner:MaintenanceRunner=new MaintenanceRunner({ctx:host.ctx,binding,meter,sourceAt:at,readLiveReferences:()=>[runner]})
          const {provider:_provider,model:_model,...requestControls}=controls
          return runner.runSummary(batch.batchStartActivityId,{route:{provider:'preparation',model:'engine'},price,controls:requestControls},binding.signal)
        })
      }else{
        const end=await intake.withApplicationSource(async()=>before,async(_first,at)=>{
          const sender:MaintenanceCallSender=new MaintenanceCallSender({ctx:host.ctx,binding,meter,taskStartActivityId:batch.batchStartActivityId,rawEnd:preparation.rawEnd,sourceAt:at,readLiveReferences:()=>[sender]})
          try{return(await sender.send({route:{provider:'preparation',model:'engine'},price,controls:{purpose:'compaction'},baseCallStartActivityId:null,parts:[{local:'scripted source preparation'}]},binding.signal)).end}
          finally{await sender.close()}
        })
        const validation=await binding.store.recordSummaryValidation({callEndActivityId:end.endActivityId,diagnostic:null,targets:seals.map(seal=>({blockNumber:seal.blockNumber,status:'accepted',reason:null}))})
        await binding.store.completeSummary({batchStartActivityId:batch.batchStartActivityId,results:results.map(result=>({...result,acceptedAtValidationActivityId:validation.validationActivityId}))})
      }
    }finally{await unregister()}
    const afterSummary=await intake.capture(controls,seals.map(seal=>seal.blockNumber)),original=early??afterSummary
    const hypotheses=early===null?[]:afterSummary.summaries.map(value=>({captured:original.capture.blocks.find(block=>block.block.blockNumber===value.captured.block.blockNumber)!,prepared:value.prepared}))
    const reading=measureFixedBlockReadings(assembleFixedBlockReadingsInput(original,original.capture.blocks,hypotheses),meter)
    const readings=await reading;await reading.actual
    const accepted=await binding.store.acceptPrecheck({context:readings.context,blocks:readings.blocks,history:{measurementActivityId:baseline.foregroundHistoryMeasurementActivityId}})
    const task=await binding.store.beginDecisionTask({contextMeasurementActivityId:accepted.contextMeasurementActivityId,schedulingRoute:config.unknownRoute?{provider:'never-priced',model:'unseen'}:{provider:'startup-test',model:'fixed'},
      force:config.force??true,targets:accepted.intervals.map(interval=>({blockNumber:interval.sample.blockNumber,measurementActivityId:interval.sample.activityId}))})
    const run=(signal=new AbortController().signal,observe?:(runner:MaintenanceRunner)=>void|Promise<void>)=>intake.withApplicationSource(async()=>original,async(_first,at)=>{
      const runner:MaintenanceRunner=new MaintenanceRunner({ctx:host.ctx,binding,meter,sourceAt:at,readLiveReferences:()=>[runner]})
      await observe?.(runner)
      return runner.runDecision(task.taskStartActivityId,original,{route:{provider:'startup-test',model:'fixed'},price,controls:{...controls,system:'Independent actual decision call control'}},0.1,signal)
    })
    return{...host,handle,binding,owner,intake,meter,paths,original,task,accepted,price,controls,commits,faults,preparationRequests,run,close,
      sql<T>(read:(database:DatabaseSync)=>T):T{const db=new DatabaseSync(paths.databasePath,{readOnly:true});try{return read(db)}finally{db.close()}}}
  }catch(cause:unknown){const [cleanup]=await Promise.allSettled([close()]);if(cleanup.status==='rejected')throw new AggregateError([cause,cleanup.reason],'Decision fixture setup and cleanup failed',{cause});throw cause}
}
