import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe,expect,it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ForegroundSourceOwner,ForegroundSourceSink } from '../../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../../src/source/session-source-intake.js'
import { readActualForegroundResponse } from '../../src/call/foreground-response.js'
import type { ForegroundSourceCommands } from '../../src/source/foreground-source-owner.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CallEnd, FinishForegroundCall } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import { createStartupTestContext } from '../startup-context.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {installStorageOwner,claimStorageBinding}=await import(new URL('../../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('actual foreground source / worker / persistence owner chain',()=>{
  it.each(['complete','late-usage'] as const)('accepts actual %s SDK raw/end and independent entries, retaining source ownership through cancellation/checkpoint/reopen',async mode=>{
    const f=await createStartupTestContext(false)
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId('real-call-end'),agentOptions:{provider:'startup-test',model:'fixed'}})
      handle.agent.model.select({provider:'startup-test',model:'fixed'})
      await f.ctx.sessionPersistence.flush()
      const reader=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
      let prefix;try {prefix=await reader.read(0)} finally {await reader.close()}
      const root=await materializeStorageRoot(join(f.storageRoot,'actual-call')),paths=sessionPaths(root,handle.agent.id)
      const guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Actual target lost its real guard')
      const owner=installStorageOwner({agent:handle.agent,canonicalRoot:root,persistenceIdentity:f.ctx.sessionPersistence.identity,guard})
      const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},changes:StoreCommit[]=[]
      const binding=claimStorageBinding(owner,held=>SessionStore.initialize({guard:held,meterSignature:'actual-call-meter',onCommitted:change=>changes.push(change)},
        {rawEvents:prefix.events,routes:[{provider:'startup-test',model:'fixed',price}]}))
      await binding.ready;await binding.prepareResources()
      const sources:ForegroundSourceOwner[]=[],errors:unknown[]=[],ends:CallEnd[]=[],actualEnds:Promise<CallEnd>[]=[]
      let position={turn:0,step:0},cut=rawCut(handle.agent.session.seq)
      const unsubscribe=f.ctx.on('session/event',(session,event)=>{
        if(session!==handle.agent.session) return
        if(event.type==='step/start') position={turn:event.data.turn,step:event.data.step}
      })
      binding.addCleanup(()=>{unsubscribe()})
      const sink=new ForegroundSourceSink(handle.agent,binding,cause=>errors.push(cause))
      const intake=new SessionSourceIntake({agent:handle.agent,binding,sink,persistence:f.ctx.sessionPersistence,
        entry:{rawEnd:cut,read:prefix,tail:[]},
        replacement:async()=>{throw new Error('No replacement belongs to this call/end component')},
        loadSummary:async()=>{throw new Error('No summary belongs to this call/end component')},
        onFailure:cause=>errors.push(cause),
      })
      const preStep=f.ctx.on('agent/pre-step',({agent,turn,step},next)=>{
        if(agent===handle.agent) void intake.admitStep(turn,step).catch(cause=>errors.push(cause))
        return next()
      })
      binding.addCleanup(()=>{preStep()})
      const cancelledWaiter=Promise.withResolvers<void>()
      const pendingUsage=Promise.withResolvers<void>(),deliverUsage=Promise.withResolvers<void>()
      let actualFinish:FinishForegroundCall|undefined
      const commands:ForegroundSourceCommands={
        hasToolCall: () => false,
        async start(){
          const fixed=await intake.captureContext(cut,[])
          // These controlled complete native-IO results isolate the real source/SQL boundary;
          // actual native encoding equality is covered by the fixed producer contract tests.
          return binding.ordered.captureCurrent(async()=>{
            await binding.store.acceptPrecheck({context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,controlOverrides:null,inputTokens:150},
              history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:12,anchorStartSeq:rawSeq(0),conversionBoundarySeq:cut,anchorOffset:0}},blocks:[]})
            return {call:await binding.store.beginForegroundCall({route:{provider:'startup-test',model:'fixed'},price,inputBasisActivityId:fixed.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:150,
              cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}}),inputTokens:150}
          })
        },
        async settle(){}, // The test below runs the two independent real entry producers explicitly.
        async finish(input){
          actualFinish=input
          const notified=changes.length
          await expect(binding.store.finishForegroundCall({...input,end:{kind:'abandoned',terminal:{responseDifference:{removedRawChunkIndices:[],insertions:[{
            beforeRawChunkIndex:0,chunks:[{type:'usage',usage:{inputTokens:-1,outputTokens:0}}],
          }]}}}})).rejects.toThrow()
          expect(changes).toHaveLength(notified)
          const actual=binding.store.finishForegroundCall(input);actualEnds.push(actual)
          const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
          caller.abort(new Error('only end waiter cancelled'))
          await expect(waiting).rejects.toThrow('only end waiter cancelled');cancelledWaiter.resolve()
          const result=await actual;ends.push(result);return result
        },
        captureStartFailure(){return async cause=>{throw cause}},
      }
      const unhook=f.ctx.on('llm/stream',(request,next)=>{
        if(request.sessionId!==handle.agent.id||request.purpose!==undefined) return next()
        cut=rawCut(handle.agent.session.seq)
        // A deterministic local provider fixture supplies a genuine usage chunk to the real
        // source and SDK raw. Its independent full input is 220, while local IO above is 150.
        const source=new ForegroundSourceOwner({agent:handle.agent,binding,sink,request,position,commands,next});intake.retainSource(binding,source.actual);sources.push(source);return source.stream
      })
      // These numbers are genuine adapter observations, independently recorded by the SDK.
      // Middleware-synthetic usage is exercised separately and cannot substitute for this source.
      const providerStream=f.adapter.stream
      f.adapter.stream=async function* (request) {
        for await(const chunk of providerStream.call(f.adapter,request)) {
          if(chunk.type==='finish') {
            if(mode==='late-usage') {
              yield {type:'usage' as const,usage:{inputTokens:10,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}}
              pendingUsage.resolve();await deliverUsage.promise
            }
            yield {type:'usage' as const,usage:{inputTokens:200,cacheReadTokens:20,cacheWriteTokens:0,outputTokens:7,reasoningTokens:3}}
          }
          yield chunk
        }
      }
      binding.addCleanup(()=>{f.adapter.stream=providerStream;unhook()})
      handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual call end'}]}))
      if(mode==='late-usage') {
        await pendingUsage.promise
        handle.agent.cancel({kind:'user'})
        deliverUsage.resolve()
      }
      await handle.agent.whenIdle()
      expect(sources).toHaveLength(1);expect(await sources[0]!.actual).toEqual(ends[0]);await cancelledWaiter.promise;await Promise.all(actualEnds)
      expect(errors).toEqual([]);expect(f.adapter.requests).toHaveLength(1)
      expect(ends[0]!.raw?.eventType).toBe('assistant/message')
      // Join the actual trailing driver raw intake before opening an independent inspection
      // connection. Notification does not freeze out another already issued source transaction.
      await intake.receivedRaw
      const database=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        const end=ends[0]!.endActivityId
        expect(database.prepare('SELECT hasBillingEvidence,priceActivityId,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(end)).toMatchObject({hasBillingEvidence:1,routeEvidenceOrdinal:1,priceEvidenceOrdinal:1,groupEvidenceOrdinal:1})
        expect(database.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(end)).toMatchObject({kind:'raw-event'})
        expect(database.prepare('SELECT COUNT(*) n FROM local_measurements WHERE kind=\'call\'').get()!.n).toBe(0)
        expect(database.prepare("SELECT openCalls FROM call_accounting_counts WHERE purpose='foreground'").get()!.openCalls).toBe(0)
        expect(database.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(2)
        expect(changes.filter(change=>change.kind==='raw-event'&&change.activityId===end)).toHaveLength(1)
        expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally {database.close()}
      await f.ctx.sessionPersistence.flush()
      const pin=binding.borrowInitializationSource(),durable=await pin.run(async()=>{
        const source=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
        try {return await source.read(0)} finally {await source.close()}
      });await pin.release()
      const persisted=durable.events[ends[0]!.raw!.seq]!
      expect(persisted.type).toBe('assistant/message')
      const notified=changes.length
      if(actualFinish===undefined||actualFinish.end.kind!=='committed') throw new Error('Actual source lost its committed termination material')
      expect(await binding.store.finishForegroundCall({...actualFinish,end:{...actualFinish.end,event:persisted}})).toEqual(ends[0])
      expect(changes).toHaveLength(notified)
      const evidence=readActualForegroundResponse(persisted,actualFinish.end.endPayload)
      // C05: actual DSH raw top-level usage wins; responseDifference keeps the late public
      // output but cannot replace the SDK's independently committed provider sample.
      const actualUsage=mode==='late-usage'
        ? {inputTokens:10,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}
        : {inputTokens:200,cacheReadTokens:20,cacheWriteTokens:0,outputTokens:7,reasoningTokens:3}
      expect(evidence.usage).toEqual(actualUsage)
      if(mode==='late-usage') {
        expect(persisted).toMatchObject({data:{usage:{inputTokens:10,outputTokens:1},interrupted:true}})
        expect(actualFinish.end.endPayload).toHaveProperty('responseDifference')
      }
      const localInput={dependsOnActivityId:ends[0]!.endActivityId,inputTokens:150,reasoningTokens:0,visibleOutputTokens:1,cacheRead:0,cacheWrite:150}
      const providerInput={dependsOnActivityId:ends[0]!.endActivityId,quantities:{uncachedInput:evidence.usage!.inputTokens,cacheRead:evidence.usage!.cacheReadTokens!,cacheWrite:evidence.usage!.cacheWriteTokens!,output:evidence.usage!.outputTokens}}
      const local=await binding.store.acceptLocalCallEntry(localInput),actualProvider=binding.store.acceptProviderCallEntry(providerInput)
      providerInput.quantities.uncachedInput=999
      const provider=await actualProvider,immutableProvider={...providerInput,quantities:{...providerInput.quantities,uncachedInput:actualUsage.inputTokens}}
      expect(Object.isFrozen(provider)).toBe(true)
      const measurementNotifications=changes.length
      expect(await binding.store.acceptLocalCallEntry(localInput)).toEqual(local)
      expect(await binding.store.acceptProviderCallEntry(immutableProvider)).toEqual(provider)
      expect(changes).toHaveLength(measurementNotifications)
      expect(changes.filter(change=>change.kind==='provider-measurement'&&change.activityId===provider.measurementActivityId)).toHaveLength(1)
      const ledger=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        expect(ledger.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='foreground'").get()).toEqual({localIncompleteCalls:0,providerIncompleteCalls:0})
        expect(ledger.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(ledger.prepare('SELECT foregroundUncachedInput,foregroundCacheRead,foregroundCacheWrite,foregroundOutput FROM local_prefixes').get()).toEqual({foregroundUncachedInput:0,foregroundCacheRead:0,foregroundCacheWrite:150,foregroundOutput:1})
        expect(ledger.prepare('SELECT foregroundUncachedInput,foregroundCacheRead,foregroundOutput FROM provider_prefixes').get()).toEqual({foregroundUncachedInput:actualUsage.inputTokens,foregroundCacheRead:actualUsage.cacheReadTokens,foregroundOutput:actualUsage.outputTokens})
        expect(ledger.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').all()).toEqual([{uncachedInput:0,cacheRead:0,cacheWrite:150,output:1,unresolvedCalls:0}])
      } finally {ledger.close()}
      expect(await binding.drain()).toEqual({release:'released',errors:[]})
      await handle.dispose();expect(await owner.closed).toEqual({release:'released',errors:[]})
      const next=await tryAcquireTargetGuard(paths,true);if(next===undefined) throw new Error('Stable target guard disappeared')
      const reopened=SessionStore.open({guard:next,meterSignature:'actual-call-meter'})
      try {
        await reopened.ready
        const refs=await reopened.readRawRefs({fromSeq:ends[0]!.raw!.seq,toSeq:rawCut(ends[0]!.raw!.seq+1)})
        expect(refs).toEqual([ends[0]!.raw])
        expect(await reopened.acceptLocalCallEntry(localInput)).toEqual(local)
        expect(await reopened.acceptProviderCallEntry(immutableProvider)).toEqual(provider)
      } finally {expect(await reopened.close()).toEqual({release:'released',errors:[]});await next.release()}
    } finally {await f.dispose()}
  })
})
