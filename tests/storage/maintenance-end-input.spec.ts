import { backup,DatabaseSync } from 'node:sqlite'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,describe,expect,it } from 'vitest'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall,prepareMaintenanceEnd } from '../../src/storage/accounting/call-ends.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId } from '../../src/storage/primitives.js'
import type { FinishMaintenanceCall, MaintenanceResponse } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { accountingFixture } from './accounting-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
function calls(f:ReturnType<typeof fixture>,count=1) {
  const payload=canonicalJsonHash('maintenance input'),task=f.a('summary-batch-start'),seal=f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId!
  f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
  // A complete prior fixed-task counterpart isolates real invocation end acceptance. No
  // summary writer/model IO is represented by these explicit test facts.
  f.db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(task,seal,task-1,payload.hash)
  f.db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(task)
  return Array.from({length:count},()=>beginMaintenanceCall(f.db,{taskStartActivityId:activityId(task),route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual local instruction'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}}))
}
const empty:MaintenanceResponse={streamOutcome:{error:{code:'ABORTED',message:'cancelled before first pull'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}
const contradictory:readonly MaintenanceResponse[]=[
  {...empty,streamOutcome:{usage:{inputTokens:5,outputTokens:2}}},
  {...empty,streamOutcome:{usage:{inputTokens:0,outputTokens:0}}},
  {...empty,streamOutcome:{finish:{kind:'error',failure:{code:'PROVIDER',message:'observed provider error'}}}},
  {...empty,assembledResponse:[{type:'text',text:'actual output'}]},
  {streamOutcome:{finish:{kind:'stop'}},assembledResponse:[],replayMessage:createAssistantMessage({source:{provider:'p',model:'m'},content:[]}) as unknown as MaintenanceResponse['replayMessage'],retainedToolCalls:[]},
  {...empty,retainedToolCalls:[]},
]

const malformed:readonly (readonly [unknown,string])[]=[
  [{...empty,assembledResponse:'old response text'},'TypeError'],
  [{...empty,assembledResponse:{text:'old response object'}},'TypeError'],
  [{...empty,streamOutcome:{error:'old error text'}},'TypeError'],
  [{...empty,streamOutcome:{finish:null}},'TypeError'],
  [{...empty,streamOutcome:{usage:null}},'ZodError'],
  [{...empty,retainedToolCalls:[{id:'call',name:'tool',arguments:'{}'}]},'TypeError'],
  [{...empty,assembledResponse:[{type:'tool-call',id:'call',name:'tool',arguments:'{}'}]},'TypeError'],
]

describe('maintenance actual outcome ingress',()=>{
  it.each(malformed)('rejects noncurrent response shapes at the pure writer boundary (%j)',(response,errorName)=>{
    expect(()=>prepareMaintenanceEnd({startActivityId:activityId(1),endKind:'error',pullObserved:true,response} as FinishMaintenanceCall)).toThrow(expect.objectContaining({name:errorName}))
  })

  it.each(contradictory)('rejects no-pull response material before any end/count/pending mutation (%j)',response=>{
    const f=fixture(),call=calls(f)[0]!,before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    const input:FinishMaintenanceCall={startActivityId:call.startActivityId,endKind:'error',pullObserved:false,response}
    expect(()=>prepareMaintenanceEnd(input)).toThrow('No-pull maintenance termination')
    expect(()=>finishMaintenanceCall(f.db,input)).toThrow('No-pull maintenance termination')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT endActivityId FROM maintenance_calls').get()!.endActivityId).toBeNull()
    expect(f.db.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()).toEqual({openCalls:1n,localIncompleteCalls:1n,providerIncompleteCalls:1n})
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0n)
  })

  it('fails a damaged accepted old-format response as source corruption, preserving the true end and counters',()=>{
    const f=fixture(),call=calls(f)[0]!,input={startActivityId:call.startActivityId,endKind:'error' as const,pullObserved:true,
      response:{streamOutcome:{error:{code:'PROVIDER',message:'actual failure'}},assembledResponse:[{type:'text',text:'observed output'}],replayMessage:null,retainedToolCalls:null}}
    const accepted=finishMaintenanceCall(f.db,input),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(accepted.acceptance.endActivityId)
    f.db.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(accepted.acceptance.endActivityId,JSON.stringify(input.response.streamOutcome),JSON.stringify('old response text'),null,null)
    expect(()=>finishMaintenanceCall(f.db,input)).toThrow('Maintenance assembled response must be an array or null')
    expect(f.db.prepare('SELECT endActivityId FROM maintenance_calls WHERE startActivityId=?').get(call.startActivityId)!.endActivityId).toBe(BigInt(accepted.acceptance.endActivityId))
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.isTransaction).toBe(false)
  })

  it('validates only declared outcome fields, proves participation from actual usage, and accepts true no-pull local error once',()=>{
    const f=fixture(),[unknown,unpulled]=calls(f,2),source={startActivityId:unknown!.startActivityId,endKind:'error' as const,pullObserved:null,response:{...empty,streamOutcome:{usage:{inputTokens:5,outputTokens:2}}}}
    expect(()=>prepareMaintenanceEnd({...source,response:{...empty,streamOutcome:{wrapped:{usage:{inputTokens:1,outputTokens:0}}}}} as unknown as FinishMaintenanceCall)).toThrow('Unexpected or missing maintenance response fields')
    expect(()=>prepareMaintenanceEnd({...source,response:{...empty,streamOutcome:{usage:{inputTokens:-1,outputTokens:0}}}})).toThrow()
    finishMaintenanceCall(f.db,source)
    expect(f.db.prepare('SELECT endPullObserved FROM maintenance_calls WHERE startActivityId=?').get(unknown!.startActivityId)!.endPullObserved).toBe(1n)
    const noPull={startActivityId:unpulled!.startActivityId,endKind:'cancelled' as const,pullObserved:false,response:empty},accepted=finishMaintenanceCall(f.db,noPull)
    expect(finishMaintenanceCall(f.db,noPull)).toEqual({...accepted,changed:false})
    expect(f.db.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()).toEqual({openCalls:0n,localIncompleteCalls:1n,providerIncompleteCalls:1n})
    expect(f.db.prepare('SELECT callStartActivityId FROM pending_call_calculations').all()).toEqual([{callStartActivityId:BigInt(unknown!.startActivityId)},{callStartActivityId:BigInt(unknown!.startActivityId)}])
  })

  it('rejects malformed/contradictory facade inputs without faulting the real worker and permits independent provider accounting from actual usage observation',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-maintenance-outcome-')),f=fixture(),[unknown,unpulled]=calls(f,2)
    let store:Store|undefined
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'accounting'),guard={paths,assertHeld(){}}
      await backup(f.db,paths.databasePath)
      const changes:StoreCommit[]=[];store=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});await store.ready
      for(const [response,errorName] of malformed) await expect(store.finishMaintenanceCall({startActivityId:unknown!.startActivityId,endKind:'error',pullObserved:true,response} as FinishMaintenanceCall)).rejects.toMatchObject({name:errorName})
      for(const response of contradictory) await expect(store.finishMaintenanceCall({startActivityId:unknown!.startActivityId,endKind:'error',pullObserved:false,response})).rejects.toThrow('No-pull maintenance termination')
      expect((await store.readIdentity()).sessionId).toBe('accounting');expect(changes).toEqual([])
      const response={...empty,streamOutcome:{usage:{inputTokens:5,outputTokens:2}}},ended=await store.finishMaintenanceCall({startActivityId:unknown!.startActivityId,endKind:'error',pullObserved:null,response})
      await store.acceptProviderCallEntry({dependsOnActivityId:ended.endActivityId,quantities:{uncachedInput:5,cacheRead:0,cacheWrite:0,output:2}})
      await store.finishMaintenanceCall({startActivityId:unpulled!.startActivityId,endKind:'cancelled',pullObserved:false,response:empty})
      const database=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        expect(database.prepare('SELECT endPullObserved FROM maintenance_calls WHERE startActivityId=?').get(unknown!.startActivityId)!.endPullObserved).toBe(1)
        expect(database.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()).toEqual({openCalls:0,localIncompleteCalls:1,providerIncompleteCalls:0})
        expect(database.prepare('SELECT summaryUncachedInput,summaryOutput FROM provider_prefixes').get()).toEqual({summaryUncachedInput:5,summaryOutput:2})
        expect(database.prepare('SELECT calculator FROM pending_call_calculations').all()).toEqual([{calculator:'local'}])
      } finally {database.close()}
      expect(changes.map(change=>change.kind)).toEqual(['maintenance-call-end','provider-measurement','maintenance-call-end'])
      expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await store?.close();await rm(directory,{recursive:true,force:true})}
  })
})
