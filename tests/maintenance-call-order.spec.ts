import { fixtureDirectory } from './fixture-directory.js'
import { describe,expect,it,vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'

/** Real starts, public SDK first pulls, SQL and Native. The gate delays only a start
 * caller after its actual Ordered TX has retired; it never sets participation itself. */
describe('actual maintenance first-pull order',()=>{
  it('does not exclude a peer that really pulled while the new start waited in Ordered',async()=>{
    const f=await maintenanceCallFixture(fixtureDirectory),peerReady=Promise.withResolvers<void>(),peerMayPull=Promise.withResolvers<void>(),peerEntered=Promise.withResolvers<void>()
    const peerFinish=Promise.withResolvers<void>(),barrierFinish=Promise.withResolvers<void>(),newStartReserved=Promise.withResolvers<void>()
    const original=f.binding.ordered.reserve.bind(f.binding.ordered)
    let held=false,peerA:number|undefined,peerHash:string|undefined,queued=false
    const reserve=vi.spyOn(f.binding.ordered,'reserve').mockImplementation(((capture:()=>unknown,execute:(input:unknown)=>unknown)=>{
      const issued=original(capture,execute)
      if(queued)newStartReserved.resolve()
      return issued.then(async value=>{
        if(!held&&value!==null&&typeof value==='object'&&'call'in value&&'kind'in value&&value.kind==='started'){
          held=true;peerA=(value as {call:{startActivityId:number}}).call.startActivityId;peerReady.resolve();await peerMayPull.promise
        }else if(held&&!queued&&value!==null&&typeof value==='object'&&'raws'in value&&'replays'in value){
          // This is the new call's real local-part read. Insert an actual prior queue action
          // before its first-pull reservation, without delaying or replacing that source.
          queued=true;void original(()=>undefined,()=>barrierFinish.promise)
        }
        return value
      })
    }) as typeof f.binding.ordered.reserve)
    const adapter=vi.spyOn(f.adapter,'stream').mockImplementation(async function*(request):AsyncIterable<StreamChunk>{
      if(JSON.stringify(request.messages).includes('peer pending actual input')){peerEntered.resolve();await peerFinish.promise}
      yield{type:'usage',usage:{inputTokens:17,outputTokens:11,cacheReadTokens:0,cacheWriteTokens:0}};yield{type:'finish',reason:{kind:'stop'}}
    })
    const captures=vi.spyOn(f.binding.store,'captureCallReferences')
    const inspections=vi.spyOn(f.meter,'inspect')
    const controls={provider:'startup-test',model:'fixed',purpose:'compaction' as const}
    try{
      await f.intake.withApplicationSource(()=>f.intake.capture(controls,[]),async(_source,at)=>{
        let peer:MaintenanceCallSender,current:MaintenanceCallSender
        const owners=()=>[peer,current]
        peer=new MaintenanceCallSender({ctx:f.ctx,binding:f.binding,meter:f.meter,sourceAt:at,readLiveReferences:owners,taskStartActivityId:f.task.taskStartActivityId,rawEnd:f.task.rawEnd})
        current=new MaintenanceCallSender({ctx:f.ctx,binding:f.binding,meter:f.meter,sourceAt:at,readLiveReferences:owners,taskStartActivityId:f.task.taskStartActivityId,rawEnd:f.task.rawEnd})
        const pending=peer.send({route:{provider:'startup-test',model:'fixed'},price:f.price,controls,baseCallStartActivityId:null,parts:[{local:'peer pending actual input'}]},f.binding.signal)
        let sending:ReturnType<typeof current.send>|undefined
        try{
          await peerReady.promise;expect(peer.readReference()?.participation).toBe('unpulled')
          const measured=await inspections.mock.results[0]!.value
          peerHash=measured.inputs[0]!.inputHash
          expect(peerHash).toEqual(expect.any(String))
          sending=current.send({route:{provider:'startup-test',model:'fixed'},price:f.price,controls,baseCallStartActivityId:null,parts:[{local:'new independent actual input'}]},f.binding.signal)
          await newStartReserved.promise;peerMayPull.resolve();await peerEntered.promise
          expect(peer.readReference()?.participation).toBe('observed-pull')
          barrierFinish.resolve();const result=await sending
          expect(captures.mock.calls.at(-1)![0].excludedUnpulledStartActivityIds).not.toContain(peerA)
          expect(result.outcome.kind).toBe('complete')
          expect(f.sql(db=>db.prepare('SELECT endActivityId FROM maintenance_calls WHERE startActivityId=?').get(peerA!)!.endActivityId)).toBeNull()
          const detail=await f.binding.store.readCallDetails({kind:'call',startActivityId:result.call.startActivityId})
          expect(detail.calls[0]!.cacheInput.referenceStatus).toBe('observed')
          expect(detail.calls[0]!.cacheInput.referenceInputHash).toBe(peerHash)
          expect(f.sql(db=>db.prepare('SELECT referenceInputHash FROM call_cache_inputs WHERE callStartActivityId=?').get(result.call.startActivityId)!.referenceInputHash)).toBe(peerHash)
          expect(detail.calls[0]!.localBill.status).toBe('known')
          expect(detail.calls[0]!.providerBill.status).toBe('known')
        }finally{peerMayPull.resolve();barrierFinish.resolve();peerFinish.resolve();await Promise.allSettled([pending,...(sending?[sending]:[])]);await Promise.all([peer.close(),current.close()])}
      })
    }finally{reserve.mockRestore();adapter.mockRestore();captures.mockRestore();inspections.mockRestore();await f.dispose()}
  })
})
