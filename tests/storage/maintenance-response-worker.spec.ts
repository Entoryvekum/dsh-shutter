import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it,vi } from 'vitest'
import { providerQuantities } from '../../src/call/provider-usage.js'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { readMaintenanceResponse, prepareMaintenanceResponse } from '../../src/maintenance/maintenance-response.js'
import { measureCallOutput } from '../../src/measurement/call-output-readings.js'
import { prepareMaintenanceEnd } from '../../src/storage/accounting/call-ends.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'
import type { FinishMaintenanceCall, MaintenanceResponse } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { accountingFixture } from './accounting-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const failure={code:'ORIGINAL_PROVIDER',message:'original actual provider error'}
function response(providerUsage:TokenUsage|null):MaintenanceResponse {
  return prepareMaintenanceResponse({streamOutcome:{error:failure,...(providerUsage === null ? {} : {usage:providerUsage})},assembledResponse:null,replayMessage:null,retainedToolCalls:null})
}

async function fixture(count=1) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-maintenance-lineage-')),source=accountingFixture()
  const seal=activityId(Number(source.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
  // Prior SQL roots/block sources use the existing explicit domain fixture. The summary
  // task, each distinct call, Finish, independent entries and resource below are real writers.
  const batch=beginSummaryBatch(source.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:source.input().context.basisActivityId,instruction:'real fixed instruction',blockNumbers:[blockNumber(1)]})!
  const calls=Array.from({length:count},()=>beginMaintenanceCall(source.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:source.rule(),generationOptions:{},baseCallStartActivityId:null,
    parts:[{payload:'actual fixed call input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}}))
  const paths=sessionPaths(await materializeStorageRoot(directory),'accounting');await backup(source.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,resources:Store[]=[],changes:StoreCommit[]=[]
  const open=()=>{const store=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});resources.push(store);return store}
  const store=open();await store.ready
  const facts=()=>{const db=new DatabaseSync(paths.databasePath,{readOnly:true});try{return {activities:db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,ends:db.prepare('SELECT endActivityId,endPullObserved FROM maintenance_calls ORDER BY startActivityId').all(),counts:db.prepare("SELECT * FROM call_accounting_counts WHERE purpose='summary'").all(),pending:db.prepare('SELECT * FROM pending_call_calculations').all()}}finally{db.close()}}
  return {paths,store,calls,open,changes,facts,async close(){await Promise.all(resources.map(item=>item.close()));await guard.release();source.db.close();await rm(directory,{recursive:true,force:true})}}
}

describe('actual incomplete maintenance response and independent accounting',()=>{
  it.each([
    {name:'full usage',usage:{inputTokens:7,outputTokens:2,cacheReadTokens:3,cacheWriteTokens:1,reasoningTokens:1},observed:true,complete:true},
    {name:'known zero',usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0},observed:true,complete:true},
    {name:'omitted optional caches',usage:{inputTokens:7,outputTokens:2},observed:true,complete:true},
    {name:'diagnosis without provider usage',usage:null,observed:false,complete:false},
  ] as const)('fixes unknown output and $name before IO, retains original end through cancellation/reopen, and settles each entry independently',async sample=>{
    const f=await fixture()
    try {
      const body=structuredClone(response(sample.usage)),input:FinishMaintenanceCall={startActivityId:f.calls[0]!.startActivityId,endKind:'error',pullObserved:null,response:body},original=structuredClone(input)
      expect(prepareMaintenanceEnd({...input,endKind:'complete'})).toMatchObject({endKind:'complete'})
      const before=f.facts()
      if(sample.observed) await expect(f.store.finishMaintenanceCall({...input,pullObserved:false})).rejects.toThrow('No-pull maintenance')
      expect(f.facts()).toEqual(before);expect(f.changes).toEqual([])
      const actual=f.store.finishMaintenanceCall(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(body.streamOutcome as {usage:unknown}).usage={inputTokens:999,outputTokens:999}
      caller.abort(new Error('maintenance waiter only'));await expect(waiting).rejects.toThrow('maintenance waiter only')
      const closing=f.store.close(),accepted=await actual;expect(await closing).toEqual({release:'released',errors:[]})
      expect(f.changes).toEqual([{kind:'maintenance-call-end',activityId:accepted.endActivityId}])
      const store=f.open();await store.ready
      expect(await store.finishMaintenanceCall(original)).toEqual(accepted);expect(f.changes).toHaveLength(1)
      const saved=(await store.readCallDetails({kind:'call',startActivityId:f.calls[0]!.startActivityId})).calls[0]!.response!
      const source=readMaintenanceResponse(JSON.parse(JSON.stringify(saved)))
      expect(source.streamOutcome).toEqual(original.response.streamOutcome)
      expect(source.streamOutcome.error).toEqual(failure)
      const count=vi.fn(()=>{throw new Error('Unknown local output must not issue Native')})
      const output=measureCallOutput(saved,{countOutput:count})
      expect(await output).toEqual({reasoningTokens:null,visibleOutputTokens:null});await output.actual;expect(count).not.toHaveBeenCalled()
      // Native's unchanged actual input/cache reading is an explicit controlled IO result;
      // unknown response cannot borrow provider output or invent local zero components.
      const localInput={dependsOnActivityId:accepted.endActivityId,inputTokens:100,...await output,cacheRead:0,cacheWrite:100},providerInput={dependsOnActivityId:accepted.endActivityId,quantities:providerQuantities(source.streamOutcome.usage)}
      const local=await store.acceptLocalCallEntry(localInput),provider=await store.acceptProviderCallEntry(providerInput)
      const db=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {
        expect(db.prepare('SELECT endKind,endPullObserved FROM maintenance_calls').get()).toEqual({endKind:'error',endPullObserved:sample.observed ? 1 : null})
        expect(db.prepare('SELECT inputTokens,reasoningTokens,visibleOutputTokens,cacheRead,cacheWrite,priceActivityId,tierOrdinal FROM local_measurements WHERE activityId=?').get(local.measurementActivityId))
          .toEqual({inputTokens:100,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:100,priceActivityId:f.calls[0]!.originalPriceActivityId,tierOrdinal:sample.observed ? 0 : null})
        expect(db.prepare('SELECT COUNT(*) n FROM local_prefixes').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM provider_prefixes WHERE entryActivityId=?').get(provider.measurementActivityId)!.n).toBe(Number(sample.complete))
        if(sample.complete) expect(db.prepare('SELECT summaryUncachedInput,summaryCacheRead,summaryCacheWrite,summaryOutput FROM provider_prefixes WHERE entryActivityId=?').get(provider.measurementActivityId))
          .toEqual({summaryUncachedInput:sample.usage.inputTokens,summaryCacheRead:sample.usage.cacheReadTokens ?? 0,summaryCacheWrite:sample.usage.cacheWriteTokens ?? 0,summaryOutput:sample.usage.outputTokens})
        expect(db.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()).toEqual({openCalls:0,localIncompleteCalls:1,providerIncompleteCalls:sample.complete ? 0 : 1})
        expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
        expect(db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0)
        expect(db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull()
      } finally{db.close()}
      await store.close();const cold=f.open();await cold.ready;const beforeReplay=f.facts(),notified=f.changes.length
      expect(await cold.finishMaintenanceCall(original)).toEqual(accepted)
      expect(await cold.acceptLocalCallEntry(localInput)).toEqual(local);expect(await cold.acceptProviderCallEntry(providerInput)).toEqual(provider)
      expect(f.facts()).toEqual(beforeReplay);expect(f.changes).toHaveLength(notified)
      const detail=(await cold.readCallDetails({kind:'call',startActivityId:f.calls[0]!.startActivityId})).calls[0]!
      expect(detail.localBill.status).toBe('unknown');expect(detail.providerBill.status).toBe(sample.complete ? 'known' : 'unknown')
      expect(detail.pendingCalculations).toEqual([])
    } finally {await f.close()}
  })

  it('keeps diagnosis-only unknown NULL distinct from a real no-pull and proves first observation from safe retained material',async()=>{
    const f=await fixture(3)
    try {
      const body=response(null),diagnosis={startActivityId:f.calls[0]!.startActivityId,endKind:'error' as const,pullObserved:null,response:body}
      const unknown=await f.store.finishMaintenanceCall(diagnosis)
      const noPull=await f.store.finishMaintenanceCall({...diagnosis,startActivityId:f.calls[1]!.startActivityId,pullObserved:false})
      const safe={...body,assembledResponse:[{type:'text',text:'actual safe partial'}]}
      await expect(f.store.finishMaintenanceCall({...diagnosis,startActivityId:f.calls[2]!.startActivityId,pullObserved:false,response:safe})).rejects.toThrow('No-pull maintenance')
      await f.store.finishMaintenanceCall({...diagnosis,startActivityId:f.calls[2]!.startActivityId,response:safe})
      expect(f.facts().ends.map(row=>row.endPullObserved)).toEqual([null,0,1])
      await expect(f.store.acceptProviderCallEntry({dependsOnActivityId:noPull.endActivityId,quantities:null})).rejects.toThrow('proven no-pull')
      await f.store.acceptProviderCallEntry({dependsOnActivityId:unknown.endActivityId,quantities:null})
      expect((await f.store.readIdentity()).sessionId).toBe('accounting')
    } finally {await f.close()}
  })

  it('rejects removed private evidence before SQL and keeps the healthy worker usable for valid complete known material',async()=>{
    const f=await fixture()
    try {
      const base:FinishMaintenanceCall={startActivityId:f.calls[0]!.startActivityId,endKind:'error',pullObserved:null,response:response(null)},before=f.facts()
      for(const outcome of [
        {responseEvidence:{lineage:'unknown'}},
        {responseEvidence:{lineage:'known',providerUsage:null}},
        {responseEvidence:{lineage:'unknown',providerUsage:null},providerUsageDifference:null},
        {responseEvidence:{lineage:'unknown',providerUsage:null},usage:{inputTokens:0,outputTokens:0}},
        {responseEvidence:{lineage:'unknown',providerUsage:{inputTokens:0,outputTokens:0}},usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0}},
      ]) await expect(f.store.finishMaintenanceCall({...base,response:{...base.response,streamOutcome:outcome}} as unknown as FinishMaintenanceCall)).rejects.toThrow()
      expect(f.facts()).toEqual(before);expect(f.changes).toEqual([])
      const known={streamOutcome:{finish:{kind:'stop'},usage:{inputTokens:0,outputTokens:0}},assembledResponse:[],retainedToolCalls:[],replayMessage:null}
      const accepted=await f.store.finishMaintenanceCall({...base,endKind:'complete',response:known})
      const detail=(await f.store.readCallDetails({kind:'call',startActivityId:f.calls[0]!.startActivityId})).calls[0]!
      expect(detail.end).toMatchObject({activityId:accepted.endActivityId,kind:'complete',pullObserved:true})
      expect(Object.keys(detail.response!.streamOutcome).sort()).toEqual(['finish','usage'])
    } finally {await f.close()}
  })
})
