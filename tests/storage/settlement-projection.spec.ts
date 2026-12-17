import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { describe,expect,it } from 'vitest'
import { acceptRaw,projectUnassociatedAccounting } from '../../src/storage/core/raw.js'
import { installForegroundSettlement } from '../../src/storage/accounting/settlement-source.js'
import { installProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { finishForegroundCall } from '../../src/storage/accounting/call-ends.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId } from '../../src/storage/primitives.js'
import type { SettlementSource } from '../../src/storage/reconstruction/reconstruction-types.js'
import { accountingFixture } from './accounting-fixture.js'

async function pair(linked:boolean,billing=true) {
  const source=accountingFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-settlement-project-'))
  const call=linked ? source.fore() : null
  const header=linked ? null : source.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}})
  if(header!==null) source.ordinary(header)
  const path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true}),stream=new AssistantStreamAccumulator()
  if(billing) stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:5,outputTokens:2}}})
  stream.push({time:2,chunk:{type:'finish',reason:billing ? {kind:'stop'} : {kind:'error',failure:{code:'provider',message:'actual failed source'}}}})
  const event=source.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
  const accepted=call===null ? acceptRaw(source.db,{kind:'unassociated-settlement',event,requestHeader:header!}).acceptance.raw
    : finishForegroundCall(source.db,{startActivityId:call.startActivityId,source:'continuous-recovery',inputTokens:null,pullObserved:true,end:{kind:'committed',event,endPayload:null}}).acceptance.raw!
  const actual=transaction(source.db,false,()=>new ReconstructionFactReader(source.db,accepted.activityId).read(accepted.activityId))
  if(actual.kind!=='raw-event'||actual.settlement===null) throw new Error('Expected actual raw settlement source')
  const fact=actual,classification=actual.settlement
  // A real append attempt has no surface/member/protection change. Only its immutable raw/end
  // and original classification are installed; this helper never receives parent ordinals.
  function install(original:SettlementSource=classification) {
    target.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(fact.activityId,fact.kind,fact.resultOfActivityId)
    target.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(fact.raw.activityId,fact.raw.seq,fact.raw.eventType,fact.raw.eventHash)
    if(fact.foregroundEnd!==null) target.prepare('UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=?,endPayloadId=? WHERE startActivityId=?')
      .run(fact.activityId,fact.foregroundEnd.endKind,Number(fact.foregroundEnd.pullObserved),fact.foregroundEnd.endPayloadId,fact.foregroundEnd.startActivityId)
    installForegroundSettlement(target,fact.activityId,original)
    if(call===null) {
      projectUnassociatedAccounting(target,fact.activityId)
      installProviderCallEntry(target,{dependsOnActivityId:fact.activityId,
        quantities:billing ? {uncachedInput:5,cacheRead:0,cacheWrite:0,output:2} : null})
    }
  }
  return {source,target,fact,classification,call,install,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function state(db:DatabaseSync) {
  return {activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all(),raw:db.prepare('SELECT * FROM raw_events ORDER BY seq').all(),settlements:db.prepare('SELECT * FROM foreground_settlements ORDER BY eventActivityId').all(),
    provider:db.prepare('SELECT * FROM provider_measurements ORDER BY activityId').all(),
    counts:db.prepare('SELECT * FROM call_accounting_counts ORDER BY routeId,purpose').all(),quality:db.prepare('SELECT * FROM quality_usage_totals ORDER BY routeId,priceActivityId,tierOrdinal').all()}
}
describe('original foreground settlement projection',()=>{
  it.each([true,false])('keeps billing=%s R02 unpriced and projects both independent incomplete responsibilities once',async billing=>{
    const f=await pair(false,billing)
    try {
      expect(()=>installForegroundSettlement(f.target,f.fact.activityId,f.classification)).toThrow('actual source transaction')
      expect(()=>projectUnassociatedAccounting(f.target,f.fact.activityId)).toThrow('actual source transaction')
      transaction(f.target,true,()=>f.install())
      expect(state(f.target)).toEqual(state(f.source.db))
      expect(f.target.prepare('SELECT hasBillingEvidence,priceActivityId,tierOrdinal,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements').get())
        .toEqual({hasBillingEvidence:BigInt(Number(billing)),priceActivityId:null,tierOrdinal:null,routeEvidenceOrdinal:billing ? 1n : null,priceEvidenceOrdinal:null,groupEvidenceOrdinal:null})
      expect(f.target.prepare('SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls,unassociatedSettlements FROM call_accounting_counts').get())
        .toEqual({calls:1n,openCalls:0n,localIncompleteCalls:1n,providerIncompleteCalls:1n,unassociatedSettlements:1n})
      expect(f.target.prepare('SELECT * FROM pending_call_calculations').all()).toEqual([])
      const before=state(f.target)
      expect(()=>transaction(f.target,true,()=>installForegroundSettlement(f.target,f.fact.activityId,f.classification))).toThrow('UNIQUE')
      expect(state(f.target)).toEqual(before)
    } finally {await f.close()}
  })
  it('retains linked original price with unknown tier, derives only route/price ordinals and uses bounded predecessor searches',async()=>{
    const f=await pair(true)
    try {
      const prepare=f.target.prepare.bind(f.target),sql:string[]=[]
      f.target.prepare=(value:string)=>{sql.push(value);return prepare(value)}
      transaction(f.target,true,()=>f.install())
      f.target.prepare=prepare
      expect(prepare('SELECT * FROM foreground_settlements').all()).toEqual(f.source.db.prepare('SELECT * FROM foreground_settlements').all())
      expect(prepare('SELECT priceActivityId,tierOrdinal,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements').get())
        .toEqual({priceActivityId:BigInt(f.call!.originalPriceActivityId),tierOrdinal:null,routeEvidenceOrdinal:1n,priceEvidenceOrdinal:1n,groupEvidenceOrdinal:null})
      const predecessors=sql.filter(value=>value.includes('AS ordinal FROM foreground_settlements'))
      expect(predecessors).toHaveLength(2)
      for(const query of predecessors) {
        const key=query.includes('WHERE routeId=') ? f.classification.routeId : f.classification.priceActivityId!
        expect(prepare('EXPLAIN QUERY PLAN '+query).all(key,f.fact.activityId).map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH foreground_settlements USING INDEX .*\(.*eventActivityId<\?\)/)
      }
      expect(prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('rejects classification upgrades and rolls original raw and all derived responsibilities back',async()=>{
    const f=await pair(false)
    try {
      const before=state(f.target),price=activityId(Number(f.target.prepare('SELECT activityId FROM price_adoptions').get()!.activityId))
      expect(()=>transaction(f.target,true,()=>f.install({...f.classification,priceActivityId:price,tierOrdinal:0}))).toThrow('cannot acquire a call, price or tier')
      expect(state(f.target)).toEqual(before)
      transaction(f.target,true,()=>f.install());expect(state(f.target)).toEqual(state(f.source.db))
      const completed=state(f.target)
      expect(()=>transaction(f.target,true,()=>projectUnassociatedAccounting(f.target,price))).toThrow('actual assistant raw source')
      expect(state(f.target)).toEqual(completed)
    } finally {await f.close()}
  })
})
