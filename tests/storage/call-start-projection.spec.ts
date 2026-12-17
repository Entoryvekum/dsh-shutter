import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { beginMaintenanceCall,projectCallStart } from '../../src/storage/accounting/call-starts.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'
import type { ReconstructionFact } from '../../src/storage/reconstruction/reconstruction-types.js'
import { accountingFixture } from './accounting-fixture.js'

type Start=Extract<ReconstructionFact,{kind:'foreground-request-start'|'maintenance-call-start'}>
async function pair() {
  const source=accountingFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-start-project-'))
  const seal=activityId(Number(source.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
  const batch=beginSummaryBatch(source.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:source.input().context.basisActivityId,
    instruction:'actual fixed instruction',blockNumbers:[blockNumber(1)]})!
  const path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true})
  const starts=[source.fore(),source.fore(),beginMaintenanceCall(source.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:source.rule(),
    generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'complete actual root input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})]
  const facts=transaction(source.db,false,()=>{
    const reader=new ReconstructionFactReader(source.db,starts[2]!.startActivityId)
    return starts.map(start=>{
      const fact=reader.read(start.startActivityId)
      if(fact.kind!=='foreground-request-start'&&fact.kind!=='maintenance-call-start') throw new Error('Expected actual start source')
      return fact
    })
  })
  const payloadIds=facts.flatMap(fact=>fact.kind==='foreground-request-start' ? fact.inputOverridePayloadId===null ? [] : [fact.inputOverridePayloadId]
    : fact.parts.flatMap(part=>'payloadId' in part ? [part.payloadId] : []))
  const payloads=readPayloads(source.db,{payloadIds:[...new Set(payloadIds)]})
  // Only new actual source rows are installed. Counts and current quality are projected;
  // the pre-start baseline is the accounting fixture's explicit SQL counterpart, not Native IO.
  function install(fact:Start,withCache=true) {
    for(const body of payloads) {
      if(target.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(body.payloadId)===undefined) target.prepare('INSERT INTO request_payloads VALUES (?,?)').run(body.payloadId,canonicalJson(body.value))
    }
    target.prepare('INSERT INTO activities(activityId,kind) VALUES (?,?)').run(fact.activityId,fact.kind)
    if(fact.kind==='foreground-request-start') target.prepare('INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson,inputOverridePayloadId) VALUES (?,?,?,?,?)')
      .run(fact.activityId,fact.routeId,fact.inputBasisActivityId,canonicalJson(fact.generationOptions),fact.inputOverridePayloadId)
    else {
      target.prepare('INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson,baseCallStartActivityId) VALUES (?,?,?,?,?)')
        .run(fact.activityId,fact.taskStartActivityId,fact.routeId,canonicalJson(fact.generationOptions),fact.baseCallStartActivityId)
      for(const part of fact.parts) target.prepare('INSERT INTO maintenance_input_parts VALUES (?,?,?,?,?)')
        .run(fact.activityId,part.ordinal,'sourceEventActivityId' in part ? part.sourceEventActivityId : null,'payloadId' in part ? part.payloadId : null,'responseEndActivityId' in part ? part.responseEndActivityId : null)
    }
    const hot=fact.kind==='foreground-request-start' ? fact.hot : null
    if(withCache) target.prepare('INSERT INTO call_cache_inputs VALUES (?,?,?,?,?,?,?,?,?)').run(fact.activityId,fact.cache.referenceStatus,fact.cache.referenceInputHash,fact.cache.sharedPrefixTokens,fact.cache.estimationRule,
      hot?.status??null,hot?.referenceInputHash??null,hot?.referenceInputTokens??null,hot?.normalMissTokens??null)
    projectCallStart(target,fact.activityId)
  }
  return {source,target,facts,install,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function state(db:DatabaseSync) {
  return {activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all(),foreground:db.prepare('SELECT * FROM foreground_requests ORDER BY startActivityId').all(),maintenance:db.prepare('SELECT * FROM maintenance_calls ORDER BY startActivityId').all(),
    parts:db.prepare('SELECT * FROM maintenance_input_parts ORDER BY callStartActivityId,ordinal').all(),cache:db.prepare('SELECT * FROM call_cache_inputs ORDER BY callStartActivityId').all(),counts:db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all(),
    quality:db.prepare('SELECT * FROM quality_usage_totals ORDER BY routeId,priceActivityId,tierOrdinal').all()}
}
describe('same-source actual call start projection',()=>{
  it('preserves independent starts and derives their original purpose, counts and quality without new activities',async()=>{
    const f=await pair()
    try {
      expect(()=>projectCallStart(f.target,f.facts[0]!.activityId)).toThrow('actual source transaction')
      transaction(f.target,true,()=>{for(const fact of f.facts) f.install(fact)})
      expect(state(f.target)).toEqual(state(f.source.db))
      expect(f.target.prepare('SELECT purpose,calls,openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts ORDER BY purpose').all())
        .toEqual([{purpose:'foreground',calls:2n,openCalls:2n,localIncompleteCalls:2n,providerIncompleteCalls:2n},{purpose:'summary',calls:1n,openCalls:1n,localIncompleteCalls:1n,providerIncompleteCalls:1n}])
      expect(f.target.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(2n)
      expect(f.target.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('rolls the original start and counters back on missing promised cache or baseline instead of synthesizing a period',async()=>{
    const f=await pair()
    try {
      const before=state(f.target)
      expect(()=>transaction(f.target,true,()=>f.install(f.facts[0]!,false))).toThrow('route/cache source')
      expect(state(f.target)).toEqual(before)
      expect(()=>transaction(f.target,true,()=>{f.target.exec('DELETE FROM local_measurements');f.install(f.facts[0]!)})).toThrow('adopted quality baseline')
      expect(state(f.target)).toEqual(before)
      transaction(f.target,true,()=>{for(const fact of f.facts) f.install(fact)})
      expect(state(f.target)).toEqual(state(f.source.db))
    } finally {await f.close()}
  })
})
