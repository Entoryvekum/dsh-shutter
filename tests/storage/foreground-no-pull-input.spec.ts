import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,describe,expect,it } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { finishForegroundCall,prepareForegroundEnd } from '../../src/storage/accounting/call-ends.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import type { FinishForegroundCall } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { accountingFixture } from './accounting-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
function source(f:ReturnType<typeof fixture>):FinishForegroundCall {
  const call=f.fore(),stream=new AssistantStreamAccumulator()
  stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:0,outputTokens:0}}})
  stream.push({time:2,chunk:{type:'finish',reason:{kind:'error',failure:{code:'provider',message:'observed zero usage then failure'}}}})
  const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
  return {startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:false,end:{kind:'committed',event,endPayload:null}}
}

describe('actual foreground zero usage / participation separation',()=>{
  it('rejects actual zero usage with no-pull before mutation, but does not count zero response evidence as H',()=>{
    const f=fixture(),input=source(f),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>prepareForegroundEnd(input)).toThrow('contradicts a no-pull')
    expect(()=>finishForegroundCall(f.db,input)).toThrow('contradicts a no-pull')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    const accepted=finishForegroundCall(f.db,{...input,pullObserved:null}).acceptance
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(input.startActivityId)!.endPullObserved).toBe(1n)
    expect(f.db.prepare('SELECT hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId))
      .toEqual({hasBillingEvidence:0n,routeEvidenceOrdinal:null,priceEvidenceOrdinal:null,groupEvidenceOrdinal:null})
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(2n)
  })

  it('cannot use local response differences to erase authoritative raw provider usage from a no-pull contradiction',()=>{
    const f=fixture(),input=source(f)
    const end=input.end
    if(end.kind!=='committed') throw new Error('Actual raw required')
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>finishForegroundCall(f.db,{...input,end:{...end,endPayload:{responseDifference:{removedRawChunkIndices:[0],insertions:[]}}}})).toThrow('contradicts a no-pull')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT endPullObserved,endActivityId FROM foreground_requests WHERE startActivityId=?').get(input.startActivityId))
      .toEqual({endPullObserved:null,endActivityId:null})
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0n)
  })

  it('keeps a healthy real worker after facade rejection and independently accounts positive local input versus actual provider zero without positive H',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-foreground-zero-')),f=fixture(),input=source(f)
    let store:Store|undefined
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'accounting'),guard={paths,assertHeld(){}}
      await backup(f.db,paths.databasePath)
      const changes:StoreCommit[]=[];store=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});await store.ready
      await expect(store.finishForegroundCall(input)).rejects.toThrow('contradicts a no-pull')
      expect((await store.readIdentity()).sessionId).toBe('accounting');expect(changes).toEqual([])
      const accepted=await store.finishForegroundCall({...input,pullObserved:null})
      await store.acceptLocalCallEntry({dependsOnActivityId:accepted.endActivityId,inputTokens:100,reasoningTokens:0,visibleOutputTokens:0,cacheRead:0,cacheWrite:100})
      await store.acceptProviderCallEntry({dependsOnActivityId:accepted.endActivityId,quantities:{uncachedInput:0,cacheRead:0,cacheWrite:0,output:0}})
      const read=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        expect(read.prepare('SELECT hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId))
          .toEqual({hasBillingEvidence:0,routeEvidenceOrdinal:null,priceEvidenceOrdinal:null,groupEvidenceOrdinal:null})
        expect(read.prepare('SELECT foregroundUncachedInput,foregroundCacheWrite FROM local_prefixes').get()).toEqual({foregroundUncachedInput:0,foregroundCacheWrite:100})
        expect(read.prepare('SELECT foregroundUncachedInput FROM provider_prefixes').get()!.foregroundUncachedInput).toBe(0)
        expect(read.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='foreground'").get()).toEqual({localIncompleteCalls:0,providerIncompleteCalls:0})
      } finally {read.close()}
      expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await store?.close();await rm(directory,{recursive:true,force:true})}
  })
})
