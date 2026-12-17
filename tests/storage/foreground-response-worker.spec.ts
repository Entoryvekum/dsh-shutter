import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import type { StreamChunk,TokenUsage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it } from 'vitest'
import { readActualForegroundResponse } from '../../src/call/foreground-response.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { FinishForegroundCall } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { JsonValue } from '../../src/storage/primitives.js'
import { providerQuantities } from '../../src/call/provider-usage.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const failure:StreamChunk={type:'finish',reason:{kind:'error',failure:{code:'PROVIDER',message:'actual model error'}}}
const text:StreamChunk={type:'text-delta',index:0,text:'actual body'}
const outer:TokenUsage={inputTokens:999,outputTokens:999,cacheReadTokens:999,cacheWriteTokens:999}
const usage={inputTokens:7,outputTokens:2,cacheReadTokens:3,cacheWriteTokens:1}
async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),'shutter-lineage-worker-')),session=testSession(SessionId('lineage-worker'))
  const selection=session.append('model/selection',{provider:'p',model:'m'})
  const paths=sessionPaths(await materializeStorageRoot(directory),session.id),guard=(await tryAcquireTargetGuard(paths,false))!
  const changes:StoreCommit[]=[],resources:Store[]=[]
  const open=()=>{const store=SessionStore.open({guard,meterSignature:'meter',onCommitted:value=>changes.push(value)});resources.push(store);return store}
  const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
  const store=SessionStore.initialize({guard,meterSignature:'meter',onCommitted:value=>changes.push(value)},{rawEvents:[selection],routes:[{provider:'p',model:'m',price}]})
  resources.push(store);await store.ready
  const fixed=await store.captureContext({rawEnd:rawCut(1),blockNumbers:[]})
  // Controlled complete local input/history readings isolate the real receiver, Finish,
  // entry and resource chain. This test does not claim Native/provider orchestration.
  await store.acceptPrecheck({context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,controlOverrides:null,inputTokens:150},
    history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:0,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(1),anchorOffset:0}},blocks:[]})
  const call=await store.beginForegroundCall({route:{provider:'p',model:'m'},price,inputBasisActivityId:fixed.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:150,
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})
  const event=(chunks:readonly StreamChunk[])=>{const stream=new AssistantStreamAccumulator();for(const chunk of chunks) stream.push({time:1,chunk});return session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})}
  const facts=()=>{const db=new DatabaseSync(paths.databasePath,{readOnly:true});try{return {count:db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,end:db.prepare('SELECT endActivityId FROM foreground_requests').get()!.endActivityId}} finally{db.close()}}
  return {store,open,call,event,changes,facts,paths,async close(){await Promise.all(resources.map(item=>item.close()));await guard.release();await rm(directory,{recursive:true,force:true})}}
}

describe('actual worker public foreground response and raw billing',()=>{
  it('rejects malformed evidence before worker IO, keeps actual Finish after waiter cancellation, and cold-replays the immutable source and independent entries',async()=>{
    const f=await fixture()
    try {
      const raw=f.event([text,{type:'usage',usage},text,failure]),payload:JsonValue={error:{code:'MODEL'}}
      const source:FinishForegroundCall={startActivityId:f.call.startActivityId,source:'live',inputTokens:150,pullObserved:null,end:{kind:'committed',event:raw,endPayload:payload}}
      const before=f.facts(),notified=f.changes.length
      for(const bad of [{responseEvidence:{lineage:'unknown'}},{responseEvidence:{lineage:'known',providerUsage:null}},
        {responseEvidence:{lineage:'unknown',providerUsage:null},providerUsageDifference:null},{providerUsageDifference:{inputTokens:-1,outputTokens:0}}]) {
        await expect(f.store.finishForegroundCall({...source,end:{kind:'committed',event:raw,endPayload:bad as JsonValue}})).rejects.toThrow()
      }
      expect(f.facts()).toEqual(before);expect(f.changes).toHaveLength(notified)
      expect((await f.store.readIdentity()).sessionId).toBe('lineage-worker')
      const original=structuredClone(source),actual=f.store.finishForegroundCall(source),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;((payload as {error:{code:string}}).error).code='caller mutation'
      caller.abort(new Error('only caller wait stopped'));await expect(waiting).rejects.toThrow('only caller wait stopped')
      const closing=f.store.close(),accepted=await actual
      expect(await closing).toEqual({release:'released',errors:[]})
      expect(f.changes.slice(notified)).toEqual([{kind:'raw-event',activityId:accepted.endActivityId,blockNumber:null}])
      const store=f.open();await store.ready
      expect(await store.finishForegroundCall(original)).toEqual(accepted);expect(f.changes).toHaveLength(notified+1)
      const details=(await store.readCallDetails({kind:'call',startActivityId:f.call.startActivityId})).calls[0]!
      const saved=details.terminal!.value,coldRaw=JSON.parse(JSON.stringify(raw)) as typeof raw,decoded=readActualForegroundResponse(coldRaw,saved)
      expect(decoded).toEqual({chunks:[text,{type:'usage',usage},text,failure],usage,hasBillingEvidence:true})
      expect(saved).toEqual({error:{code:'MODEL'}})
      const localInput={dependsOnActivityId:accepted.endActivityId,inputTokens:150,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:150},providerInput={dependsOnActivityId:accepted.endActivityId,quantities:providerQuantities(decoded.usage)}
      const local=await store.acceptLocalCallEntry(localInput),provider=await store.acceptProviderCallEntry(providerInput)
      const db=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {
        expect(db.prepare('SELECT hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements').get()).toEqual({hasBillingEvidence:1,routeEvidenceOrdinal:1,priceEvidenceOrdinal:1,groupEvidenceOrdinal:1})
        expect(db.prepare('SELECT inputTokens,reasoningTokens,visibleOutputTokens,cacheRead,cacheWrite,priceActivityId,tierOrdinal FROM local_measurements WHERE activityId=?').get(local.measurementActivityId))
          .toEqual({inputTokens:150,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:150,priceActivityId:f.call.originalPriceActivityId,tierOrdinal:0})
        expect(db.prepare('SELECT COUNT(*) n FROM local_prefixes').get()!.n).toBe(0)
        expect(db.prepare('SELECT foregroundUncachedInput,foregroundCacheRead,foregroundCacheWrite,foregroundOutput FROM provider_prefixes WHERE entryActivityId=?').get(provider.measurementActivityId))
          .toEqual({foregroundUncachedInput:7,foregroundCacheRead:3,foregroundCacheWrite:1,foregroundOutput:2})
        expect(db.prepare('SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()).toEqual({localIncompleteCalls:1,providerIncompleteCalls:0})
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      } finally {db.close()}
      await store.close();const reopened=f.open();await reopened.ready
      const count=f.changes.length
      expect(await reopened.acceptLocalCallEntry(localInput)).toEqual(local);expect(await reopened.acceptProviderCallEntry(providerInput)).toEqual(provider)
      expect(f.changes).toHaveLength(count)
      const final=(await reopened.readCallDetails({kind:'call',startActivityId:f.call.startActivityId})).calls[0]!
      expect(final.localBill.status).toBe('unknown');expect(final.providerBill.amount).toBeCloseTo(2.5)
      expect(final.pendingCalculations).toEqual([])
    } finally {await f.close()}
  })

  it.each([
    {name:'rewritten public usage in raw',chunks:[{type:'usage',usage:outer},failure],H:1,pull:1},
    {name:'actual raw provider usage',chunks:[{type:'usage',usage},failure],H:1,pull:1},
    {name:'actual body without provider usage',chunks:[text,failure],H:1,pull:1},
    {name:'legitimate repeated body without usage',chunks:[text,text,failure],H:1,pull:1},
    {name:'diagnosis alone',chunks:[failure],H:0,pull:null},
    {name:'actual raw known zero',chunks:[{type:'usage',usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}},failure],H:0,pull:1},
    {name:'omitted optional caches',chunks:[{type:'usage',usage:{inputTokens:7,outputTokens:2}},failure],H:1,pull:1},
  ] as const)('retains real H/participation/unknown distinctions across cold evidence ($name)',async sample=>{
    const f=await fixture()
    try {
      const raw=f.event(sample.chunks as readonly StreamChunk[]),payload:JsonValue={error:{code:'MODEL'}},source:FinishForegroundCall={startActivityId:f.call.startActivityId,source:'live',inputTokens:150,pullObserved:null,end:{kind:'committed',event:raw,endPayload:payload}}
      const decoded=readActualForegroundResponse(raw,payload),notified=f.changes.length
      if(decoded.usage!==undefined) {
        await expect(f.store.finishForegroundCall({...source,pullObserved:false})).rejects.toThrow('contradicts a no-pull')
        expect(f.changes).toHaveLength(notified)
      }
      const end=await f.store.finishForegroundCall(source)
      await f.store.acceptProviderCallEntry({dependsOnActivityId:end.endActivityId,quantities:providerQuantities(decoded.usage)})
      const db=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {
        expect(db.prepare('SELECT hasBillingEvidence,priceActivityId FROM foreground_settlements').get()).toEqual({hasBillingEvidence:sample.H,priceActivityId:f.call.originalPriceActivityId})
        expect(db.prepare('SELECT endPullObserved FROM foreground_requests').get()!.endPullObserved).toBe(sample.pull)
        expect(db.prepare('SELECT providerIncompleteCalls FROM call_accounting_counts').get()!.providerIncompleteCalls).toBe(providerQuantities(decoded.usage)===null ? 1 : 0)
      } finally {db.close()}
      await f.store.close();const cold=f.open();await cold.ready
      const detail=(await cold.readCallDetails({kind:'call',startActivityId:f.call.startActivityId})).calls[0]!
      expect(readActualForegroundResponse(JSON.parse(JSON.stringify(raw)) as typeof raw,detail.terminal!.value)).toEqual(decoded)
      expect(await cold.finishForegroundCall(source)).toEqual(end)
    } finally {await f.close()}
  })

  it('retains abandoned local response without provider usage without inventing a raw H endpoint',async()=>{
    const f=await fixture()
    try {
      const terminal:JsonValue={responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[text as unknown as JsonValue,{type:'usage',usage}]}]}}
      const end=await f.store.finishForegroundCall({startActivityId:f.call.startActivityId,source:'live',inputTokens:150,pullObserved:null,end:{kind:'abandoned',terminal}})
      expect(end.raw).toBeNull()
      const detail=(await f.store.readCallDetails({kind:'call',startActivityId:f.call.startActivityId})).calls[0]!
      expect(readActualForegroundResponse(null,detail.terminal!.value)).toEqual({chunks:[text,{type:'usage',usage}],usage:undefined,hasBillingEvidence:true})
      const db=new DatabaseSync(f.paths.databasePath,{readOnly:true});try{expect(db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0)}finally{db.close()}
    } finally {await f.close()}
  })
})
