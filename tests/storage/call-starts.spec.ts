import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { beginForegroundCall,beginMaintenanceCall,prepareForegroundCall,prepareMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { partitionRequestControlOverrides,readCallRequestControlOverrides } from '../../src/call/request-controls.js'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { adoptRoutePrice, originalCallPrice, readPriceRule } from '../../src/storage/accounting/prices.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityBasis, activityId } from '../../src/storage/primitives.js'
import type { BeginForegroundCall, BeginMaintenanceCall } from '../../src/storage/accounting/call-types.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { createForegroundInputOverride } from '../../src/call/request-message-overrides.js'
import { localRequestPartMessage } from '../../src/call/request-message.js'

const opened:DatabaseSync[]=[]
afterEach(()=>{for(const db of opened.splice(0)) db.close()})
function rule(hit=0.1):PriceRuleInput {
  return {fixedCost:1,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:hit,missPrice:hit*2,outputPrice:hit*3}]}
}
function fixture() {
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});opened.push(db);db.exec(SESSION_SCHEMA_SQL)
  // A complete SQL source graph for start-transaction unit behavior; no test owner publishes this in-memory database.
  db.exec("INSERT INTO session_metadata VALUES ('source','meter',NULL); INSERT INTO activities(kind) VALUES ('enrollment'); INSERT INTO enrollments VALUES (1);")
  db.exec('INSERT INTO preparation_volume VALUES (0,0); INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0)')
  db.exec("INSERT INTO activities(kind) VALUES ('raw-event'); INSERT INTO raw_events VALUES (2,0,'user/message','"+'a'.repeat(64)+"')")
  db.exec("INSERT INTO activities(kind) VALUES ('foreground-history-measurement'); INSERT INTO foreground_history_measurements VALUES (3,2,0,0,1,0)")
  db.exec("INSERT INTO activities(kind) VALUES ('local-measurement'); INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (4,'context',2,3,150,3,4)")
  const input:BeginForegroundCall={route:{provider:'provider',model:'model'},price:rule(),inputBasisActivityId:activityBasis(4),generationOptions:{scalarOverrides:controlOverrides({temperature:0})!},inputOverride:null,actualInputTokens:150,
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}}
  return {db,input}
}
function summaryTask(db:DatabaseSync):number {
  const next=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  const end=next('raw-event');db.prepare('INSERT INTO raw_events VALUES (?,1,?,?)').run(end,'user/message','b'.repeat(64))
  const history=next('foreground-history-measurement');db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,0,0,2,0)').run(history,end)
  const seal=next('block-seal');db.prepare("INSERT INTO blocks(number,hash,startTagSeq,endTagSeq,sealActivityId,foregroundHistoryMeasurementActivityId,representation) VALUES (1,?,0,1,?,?,'raw')").run('A'.repeat(43),seal,history)
  const instruction=canonicalJsonHash('instruction');db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(instruction.hash,instruction.json)
  const task=next('summary-batch-start');db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(task,seal,task-1,instruction.hash)
  db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(task)
  return task
}

describe('actual call-start original-price transaction',()=>{
  it('uses the sole scalar/tool slot codec, preserves nested schema order and rejects old/wrong-family controls before SQL',()=>{
    const {db,input}=fixture(),full=controlOverrides({reasoningEffort:ReasoningEffortId('high'),tools:[{name:'ordered',description:'order matters',parameters:{type:'object',properties:{z:{type:'string'},a:{type:'number'}}}}]})!
    const parts=partitionRequestControlOverrides(full),generationOptions={scalarOverrides:parts.scalarOverrides!},inputOverride={controlOverrides:parts.controlOverrides!}
    const fixed=prepareForegroundCall({...input,generationOptions,inputOverride})
    expect(readCallRequestControlOverrides({kind:'foreground',generationOptions:fixed.generationOptions,inputOverride:fixed.inputOverride})).toBe(full)
    expect(inputOverride.controlOverrides).toContain('"properties":{"z":');expect(inputOverride.controlOverrides).toContain(',"a":')
    for(const generation of [{temperature:0},{scalarOverrides:null},{controlOverrides:parts.controlOverrides},{scalarOverrides:parts.controlOverrides}]) {
      expect(()=>beginForegroundCall(db,{...input,generationOptions:generation} as unknown as BeginForegroundCall)).toThrow()
    }
    expect(()=>prepareForegroundCall({...input,inputOverride:{controlOverrides:{set:{tools:[]},omit:[]}}})).toThrow('nonempty codec text')
    const request:BeginMaintenanceCall={taskStartActivityId:activityId(1),route:input.route,price:input.price,generationOptions:{scalarOverrides:parts.scalarOverrides!,controlOverrides:parts.controlOverrides!},baseCallStartActivityId:null,parts:[],cacheInput:input.cacheInput}
    expect(readCallRequestControlOverrides({kind:'maintenance',generationOptions:prepareMaintenanceCall(request).generationOptions})).toBe(full)
    expect(()=>beginMaintenanceCall(db,{...request,generationOptions:{controlOverrides:parts.scalarOverrides!}})).toThrow('another partition')
    expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
    expect(db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n).toBe(0n)
  })
  it('keeps two identical real invocations distinct and accepts original prices, narrow evidence and both unknown counts together',()=>{
    const {db,input}=fixture(),first=beginForegroundCall(db,input),second=beginForegroundCall(db,input)
    expect(first.startActivityId).toBeLessThan(second.startActivityId)
    expect(first.originalPriceActivityId).toBe(second.originalPriceActivityId)
    expect(first.originalPriceActivityId).toBeLessThan(first.startActivityId)
    expect(db.prepare('SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()).toEqual({calls:2n,openCalls:2n,localIncompleteCalls:2n,providerIncompleteCalls:2n})
    expect(db.prepare('SELECT priceActivityId,tierOrdinal,unresolvedCalls FROM quality_usage_totals').get()).toEqual({priceActivityId:BigInt(first.originalPriceActivityId),tierOrdinal:null,unresolvedCalls:2n})
    expect(db.prepare('SELECT COUNT(*) n FROM call_cache_inputs').get()!.n).toBe(2n)
    expect(db.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n).toBe(1n)
    expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0n)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
  it('accepts A→B→A as three historical adoptions and keeps every call bound to its own preceding rule',()=>{
    const {db,input}=fixture(),a=beginForegroundCall(db,input),b=beginForegroundCall(db,{...input,price:rule(0.2)}),again=beginForegroundCall(db,input)
    expect([a.originalPriceActivityId,b.originalPriceActivityId,again.originalPriceActivityId]).toEqual([...new Set([a.originalPriceActivityId,b.originalPriceActivityId,again.originalPriceActivityId])])
    expect(db.prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n).toBe(3n)
    expect(originalCallPrice(db,a.startActivityId).tiers[0]!.hitPrice).toBe(0.1)
    expect(originalCallPrice(db,b.startActivityId).tiers[0]!.hitPrice).toBe(0.2)
    expect(originalCallPrice(db,again.startActivityId).tiers[0]!.hitPrice).toBe(0.1)
    expect(()=>originalCallPrice(db,activityId(1))).toThrow('actual call start')
  })
  it('validates the hot delta against actual complete input and never persists a duplicate full measurement',()=>{
    const {db,input}=fixture(),hash='A'.repeat(43)
    const valid={...input,normalHot:{status:'known' as const,referenceInputHash:hash,referenceInputTokens:1,normalMissTokens:149}}
    const accepted=beginForegroundCall(db,valid)
    expect(db.prepare('SELECT hotReferenceInputTokens,normalMissTokens FROM call_cache_inputs WHERE callStartActivityId=?').get(accepted.startActivityId)).toEqual({hotReferenceInputTokens:1n,normalMissTokens:149n})
    expect(()=>beginForegroundCall(db,{...valid,actualInputTokens:151})).toThrow('actual complete input')
    expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1n)
  })
  it('rolls back new adoption, actual start and all derived counts on a content-address collision',()=>{
    const {db,input}=fixture(),original=beginForegroundCall(db,input),value=createForegroundInputOverride([],[localRequestPartMessage('local middleware difference')],null),hash=canonicalJsonHash(value).hash
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(hash,'"different"')
    expect(()=>beginForegroundCall(db,{...input,price:rule(0.4),inputOverride:value})).toThrow('collision')
    expect(db.isTransaction).toBe(false)
    expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1n)
    expect(db.prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n).toBe(1n)
    expect(originalCallPrice(db,original.startActivityId).tiers[0]!.hitPrice).toBe(0.1)
    expect(db.prepare('SELECT calls FROM call_accounting_counts').get()!.calls).toBe(1n)
  })
  it('requires adoption to belong to a real source transaction and rejects missing promised rule data',()=>{
    const {db}=fixture()
    expect(()=>adoptRoutePrice(db,{provider:'provider',model:'model'},rule())).toThrow('source transaction')
    const adopted=transaction(db,true,()=>adoptRoutePrice(db,{provider:'provider',model:'model'},rule()))
    expect(readPriceRule(db,adopted.priceActivityId).tiers).toEqual(rule().tiers)
    const corrupt=Number(db.prepare("INSERT INTO activities(kind) VALUES ('price-adoption')").run().lastInsertRowid)
    db.prepare('INSERT INTO price_adoptions VALUES (?,1,1,NULL)').run(corrupt)
    expect(()=>readPriceRule(db,activityId(corrupt))).toThrow('complete dense tier array')
  })
  it('seeds every genuinely new price group with existing signed Q and unprepared U but zero original-group P/V',()=>{
    const {db,input}=fixture()
    db.exec('UPDATE session_statistics SET compressibleTokens=-500,unpreparedWaitingTokens=20')
    const accepted=beginForegroundCall(db,{...input,price:{fixedCost:1,tiers:[...rule().tiers,{tierOrdinal:1,lowerBoundTokens:100,hitPrice:0.2,missPrice:0.4,outputPrice:0.5}]}})
    expect(db.prepare('SELECT compressibleTokens,unpreparedWaitingTokens,compressibleTokenCalls,unpreparedTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY tierOrdinal').all(accepted.originalPriceActivityId))
      .toEqual(Array(2).fill({compressibleTokens:-500n,unpreparedWaitingTokens:20n,compressibleTokenCalls:0n,unpreparedTokenCalls:0n}))
    expect(db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0n)
  })
  it('stores only the real root and additional repair parts while retries retain distinct calls and fees',()=>{
    const {db,input}=fixture(),task=summaryTask(db)
    const request:BeginMaintenanceCall={taskStartActivityId:activityId(task),route:input.route,price:input.price,
      generationOptions:{controlOverrides:controlOverrides({tools:[],toolHistory:{tools:[],updates:[]}})!},baseCallStartActivityId:null,
      parts:[{sourceEventActivityId:activityId(2)},{payload:'actual local instruction'}],cacheInput:input.cacheInput}
    const first=beginMaintenanceCall(db,request),retry=beginMaintenanceCall(db,{...request,baseCallStartActivityId:first.startActivityId,parts:[]})
    expect(first.startActivityId).toBeLessThan(retry.startActivityId)
    expect(db.prepare('SELECT baseCallStartActivityId FROM maintenance_calls WHERE startActivityId=?').get(retry.startActivityId)!.baseCallStartActivityId).toBe(BigInt(first.startActivityId))
    expect(db.prepare('SELECT COUNT(*) n FROM maintenance_input_parts').get()!.n).toBe(2n)
    expect(db.prepare('SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose=\'summary\'').get())
      .toEqual({calls:2n,openCalls:2n,localIncompleteCalls:2n,providerIncompleteCalls:2n})
    expect(db.prepare('SELECT COUNT(*) n FROM quality_usage_totals').get()!.n).toBe(0n)
    expect(db.prepare('SELECT hotStatus,hotReferenceInputHash,hotReferenceInputTokens,normalMissTokens FROM call_cache_inputs LIMIT 1').get())
      .toEqual({hotStatus:null,hotReferenceInputHash:null,hotReferenceInputTokens:null,normalMissTokens:null})
  })
  it('rejects dual-source parts and a later raw source before any start or accounting state changes',()=>{
    const {db,input}=fixture(),task=summaryTask(db)
    const request:BeginMaintenanceCall={taskStartActivityId:activityId(task),route:input.route,price:input.price,generationOptions:{},baseCallStartActivityId:null,parts:[],cacheInput:input.cacheInput}
    expect(()=>beginMaintenanceCall(db,{...request,parts:[{sourceEventActivityId:activityId(2),payload:'two sources'}]})).toThrow('exactly one')
    const later=Number(db.prepare("INSERT INTO activities(kind) VALUES ('raw-event')").run().lastInsertRowid)
    db.prepare('INSERT INTO raw_events VALUES (?,2,?,?)').run(later,'model/selection','c'.repeat(64))
    expect(()=>beginMaintenanceCall(db,{...request,parts:[{sourceEventActivityId:activityId(later)}]})).toThrow('outside its fixed task')
    expect(db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n).toBe(0n)
    expect(db.prepare('SELECT COUNT(*) n FROM call_accounting_counts').get()!.n).toBe(0n)
    expect(db.prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n).toBe(0n)
  })
})
