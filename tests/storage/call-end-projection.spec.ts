import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { finishForegroundCall,finishMaintenanceCall,projectCallEndAccounting } from '../../src/storage/accounting/call-ends.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { acceptLocalCallEntry,acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readCallInputSources } from '../../src/storage/accounting/call-references.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { FinishForegroundCall, FinishMaintenanceCall } from '../../src/storage/accounting/call-types.js'
import { accountingFixture } from './accounting-fixture.js'

async function pair(localInputAvailable=true,pullObserved:boolean|null=true,maintenance=false,lost=false) {
  const source=accountingFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-end-project-'))
  const call=maintenance ? (()=>{
    const seal=activityId(Number(source.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
    const batch=beginSummaryBatch(source.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:source.input().context.basisActivityId,instruction:'actual input',blockNumbers:[blockNumber(1)]})!
    return beginMaintenanceCall(source.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:source.rule(),generationOptions:{},baseCallStartActivityId:null,
      parts:[{payload:'complete actual maintenance input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  })() : source.fore()
  // The old start is an unowned historical intent across the fixture's explicit typed after;
  // only the new start registers in that new period. No live stream or receipt IO is claimed.
  if(lost) {source.installAfter();source.fore()}
  const C=rawCut(source.session.seq),path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true})
  const foreground:FinishForegroundCall={startActivityId:call.startActivityId,source:'continuous-recovery',inputTokens:localInputAvailable ? 100 : null,pullObserved,
    end:{kind:'abandoned',terminal:{error:'actual end diagnostic'}}}
  const maintained:FinishMaintenanceCall={startActivityId:call.startActivityId,endKind:'error',pullObserved,response:{streamOutcome:{error:{code:'TRANSPORT',message:'actual maintenance diagnostic'}},assembledResponse:null,retainedToolCalls:null,replayMessage:null}}
  const end=(maintenance ? finishMaintenanceCall(source.db,maintained) : finishForegroundCall(source.db,foreground)).acceptance.endActivityId
  const actual=transaction(source.db,false,()=>new ReconstructionFactReader(source.db,end).read(end))
  if(actual.kind!=='foreground-request-end'&&actual.kind!=='maintenance-call-end') throw new Error('Expected actual no-raw end source')
  const fact=actual,payloads=fact.kind==='foreground-request-end' ? readPayloads(source.db,{payloadIds:[fact.end.endPayloadId!]}) : []
  // The complete preceding SQL graph is fixed. Install only this end and its immutable body,
  // without copying parent counts/pending or invoking a command that allocates another end.
  function install(available:boolean|'closed-graph'=localInputAvailable) {
    for(const body of payloads) target.prepare('INSERT INTO request_payloads VALUES (?,?)').run(body.payloadId,canonicalJson(body.value))
    target.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(fact.activityId,fact.kind,fact.resultOfActivityId)
    if(fact.kind==='foreground-request-end') target.prepare('UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=?,endPayloadId=? WHERE startActivityId=?')
      .run(fact.activityId,fact.end.endKind,fact.end.pullObserved===null ? null : Number(fact.end.pullObserved),fact.end.endPayloadId,fact.end.startActivityId)
    else {
      target.prepare('UPDATE maintenance_calls SET endActivityId=?,endKind=?,endPullObserved=? WHERE startActivityId=?')
        .run(fact.activityId,fact.endKind,fact.pullObserved===null ? null : Number(fact.pullObserved),fact.startActivityId)
      const body=fact.response
      target.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(fact.activityId,canonicalJson(body.streamOutcome),body.assembledResponse===null ? null : canonicalJson(body.assembledResponse),
        body.replayMessage===null ? null : canonicalJson(body.replayMessage),body.retainedToolCalls===null ? null : canonicalJson(body.retainedToolCalls))
    }
    let canCalculate:boolean
    if(available==='closed-graph') {
      const graph=readCallInputSources(target,[call.startActivityId],activityBasis(fact.activityId))
      if(graph.length!==1||graph[0]!.rawEnd>C) throw new Error('Selected original input graph is not closed by the real prefix')
      canCalculate=true
    } else canCalculate=available
    projectCallEndAccounting(target,fact.activityId,canCalculate)
  }
  const replay=()=>maintenance ? finishMaintenanceCall(target,maintained) : finishForegroundCall(target,foreground)
  return {source,target,call,fact,C,install,replay,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function state(db:DatabaseSync) {
  return {activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all(),foreground:db.prepare('SELECT * FROM foreground_requests ORDER BY startActivityId').all(),maintenance:db.prepare('SELECT * FROM maintenance_calls ORDER BY startActivityId').all(),
    response:db.prepare('SELECT * FROM maintenance_responses ORDER BY endActivityId').all(),counts:db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all(),
    quality:db.prepare('SELECT * FROM quality_usage_totals ORDER BY routeId,priceActivityId,tierOrdinal').all(),pending:db.prepare('SELECT * FROM pending_call_calculations ORDER BY callStartActivityId,calculator').all()}
}
describe('original actual-end accounting projection',()=>{
  it.each([{available:true,pull:true,maintenance:false},{available:false,pull:null,maintenance:false},{available:true,pull:false,maintenance:false},
    {available:true,pull:null,maintenance:true},{available:true,pull:false,maintenance:true}])('projects the original end and independent responsibilities %j',async options=>{
    const f=await pair(options.available,options.pull,options.maintenance)
    try {
      expect(()=>projectCallEndAccounting(f.target,f.fact.activityId,options.available)).toThrow('actual source transaction')
      transaction(f.target,true,()=>f.install())
      expect(state(f.target)).toEqual(state(f.source.db))
      const before=state(f.target)
      expect(f.replay().changed).toBe(false);expect(state(f.target)).toEqual(before)
      const counts=f.target.prepare('SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()!
      expect(counts).toEqual({openCalls:0n,localIncompleteCalls:options.pull===false ? 0n : 1n,providerIncompleteCalls:options.pull===false ? 0n : 1n})
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('derives newly recoverable local work from its complete original graph, then preserves accepted NULL results without remeasurement',async()=>{
    const f=await pair(false,true)
    try {
      expect(f.source.db.prepare('SELECT calculator FROM pending_call_calculations').all()).toEqual([{calculator:'provider'}])
      // The already selected prefix and original graph are complete now. The fixture proves
      // their exact indexed closure before invoking the same kernel with actual availability;
      // it neither copies parent pending nor claims SQL creates public projection callables.
      transaction(f.target,true,()=>f.install('closed-graph'))
      expect(f.target.prepare('SELECT calculator FROM pending_call_calculations ORDER BY calculator').all()).toEqual([{calculator:'local'},{calculator:'provider'}])
      expect(transaction(f.target,false,()=>new ReconstructionFactReader(f.target,f.fact.activityId).read(f.fact.activityId))).toEqual(f.fact)
      expect(f.replay().changed).toBe(false)
      const local={dependsOnActivityId:f.fact.activityId,inputTokens:100,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:100}
      const provider={dependsOnActivityId:f.fact.activityId,quantities:null}
      expect(acceptLocalCallEntry(f.target,local).changed).toBe(true)
      expect(acceptProviderCallEntry(f.target,provider).changed).toBe(true)
      expect(f.target.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
      const before=state(f.target)
      expect(acceptLocalCallEntry(f.target,local).changed).toBe(false);expect(acceptProviderCallEntry(f.target,provider).changed).toBe(false)
      expect(()=>acceptLocalCallEntry(f.target,{...local,visibleOutputTokens:0})).toThrow(/Conflicting.*accepted local/)
      expect(()=>acceptProviderCallEntry(f.target,{...provider,quantities:{uncachedInput:100,cacheRead:0,cacheWrite:0,output:0}})).toThrow(/Conflicting.*accepted provider/)
      expect(state(f.target)).toEqual(before)
      expect(f.target.prepare("SELECT reasoningTokens,visibleOutputTokens FROM local_measurements WHERE kind='call'").get()).toEqual({reasoningTokens:null,visibleOutputTokens:null})
      expect(f.target.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get()).toEqual({uncachedInput:null,cacheRead:null,cacheWrite:null,output:null})
      expect(f.target.prepare('SELECT * FROM local_prefixes').all()).toEqual([]);expect(f.target.prepare('SELECT * FROM provider_prefixes').all()).toEqual([])
    } finally {await f.close()}
  })
  it('keeps a lost old start out of the new after period even when its actual no-pull end is later',async()=>{
    const f=await pair(false,false,false,true)
    try {
      expect(f.target.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
      transaction(f.target,true,()=>f.install())
      expect(state(f.target)).toEqual(state(f.source.db))
      expect(f.target.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
      expect(f.target.prepare("SELECT openCalls FROM call_accounting_counts WHERE purpose='foreground'").get()!.openCalls).toBe(1n)
    } finally {await f.close()}
  })
  it('rolls back the original end and all pending if its open accounting responsibility was lost',async()=>{
    const f=await pair()
    try {
      const before=state(f.target)
      expect(()=>transaction(f.target,true,()=>{f.target.exec('DELETE FROM call_accounting_counts');f.install()})).toThrow('open accounting responsibility')
      expect(state(f.target)).toEqual(before)
      transaction(f.target,true,()=>f.install());expect(state(f.target)).toEqual(state(f.source.db))
    } finally {await f.close()}
  })
})
