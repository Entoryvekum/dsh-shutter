import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator,createAssistantMessage,createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { beginForegroundCall,beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall,finishMaintenanceCall,prepareForegroundEnd } from '../../src/storage/accounting/call-ends.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CallStart, FinishForegroundCall } from '../../src/storage/accounting/call-types.js'
import type { JsonValue } from '../../src/storage/primitives.js'
import type { NormalHotEvidence, PriceRuleInput } from '../../src/storage/accounting/economic-model.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
const none:NormalHotEvidence={status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}
const unknown=(length:number|null):NormalHotEvidence=>({status:'unknown',referenceInputHash:null,referenceInputTokens:length,normalMissTokens:null})
const hash='A'.repeat(43)
const tiers:PriceRuleInput={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},{tierOrdinal:1,lowerBoundTokens:200,hitPrice:0.05,missPrice:0.1,outputPrice:0.2}]}
function start(f:ReturnType<typeof fixture>,tokens:number,hot=none,price=tiers):CallStart {
  return beginForegroundCall(f.db,{route:{provider:'p',model:'m'},price,inputBasisActivityId:f.input().context.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:tokens,
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:hot})
}
function event(f:ReturnType<typeof fixture>,chunks:readonly StreamChunk[]=[{type:'finish',reason:{kind:'stop'}}]) {
  const stream=new AssistantStreamAccumulator();for(const chunk of chunks) stream.push({time:1,chunk})
  return f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
}
function finish(f:ReturnType<typeof fixture>,call:CallStart,tokens:number,source=event(f)) {
  return finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:tokens,pullObserved:true,end:{kind:'committed',event:source,endPayload:null}}).acceptance
}
function task(f:ReturnType<typeof fixture>,number=1):number {
  const content=canonicalJsonHash('instruction '+number),existing=f.db.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(content.hash)
  if(existing===undefined) f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(content.hash,content.json)
  else expect(existing.payloadJson).toBe(content.json)
  const id=f.a('summary-batch-start'),seal=f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=?').get(number)!.sealActivityId!
  // A real existing fixed task counterpart isolates invocation completion. Its task/result
  // writer is separate; no summary success is inferred from this fixture or maintenance end.
  f.db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(id,seal,id-1,content.hash)
  f.db.prepare('INSERT INTO summary_targets VALUES (?,?)').run(id,number)
  return id
}
function maintenance(f:ReturnType<typeof fixture>,price=f.rule()) {
  return beginMaintenanceCall(f.db,{taskStartActivityId:activityId(task(f)),route:{provider:'p',model:'m'},price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual instruction'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
}

describe('actual call terminal source transactions',()=>{
  it('accepts signed current waiting only into the actual group, replays exact raw/end, and rejects conflicting termination without partial state',()=>{
    const f=fixture(),prepared=f.installAfter(),input=f.input()
    const cut=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
    acceptPrecheck(f.db,{...input,history:{dependsOnActivityId:input.context.dependsOnActivityId,reading:{tokens:9000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(cut),anchorOffset:0}},blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'reduced',ratingActivityId:prepared.receiptActivityId,
      rawContextTokens:100,reducedContextTokens:20,minimalContextTokens:40,hiddenContextTokens:10,prefixContextTokens:10}]})
    const call=f.fore(),raw=event(f),source:FinishForegroundCall={startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event:raw,endPayload:null}}
    const statements:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{statements.push(sql);return prepare(sql)})
    const accepted=finishForegroundCall(f.db,source)
    expect(accepted.changed).toBe(true)
    expect(prepare('SELECT compressibleTokens,compressibleTokenCalls FROM foreground_waiting_history WHERE activityId=?').all(accepted.acceptance.endActivityId)).toEqual([{compressibleTokens:-20n,compressibleTokenCalls:-20n}])
    expect(statements.filter(sql=>sql.startsWith('SELECT * FROM foreground_waiting_history'))).toHaveLength(1)
    expect(statements.some(sql=>sql.includes('SELECT adoption.routeId,tier.priceActivityId'))).toBe(false)
    expect(prepare('SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE routeId=? AND purpose=\'foreground\'').get(call.routeId)).toEqual({openCalls:0n,localIncompleteCalls:1n,providerIncompleteCalls:1n})
    const before=prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(finishForegroundCall(f.db,source)).toEqual({...accepted,changed:false})
    expect(()=>finishForegroundCall(f.db,{...source,pullObserved:false})).toThrow('contradicts a no-pull')
    expect(()=>finishForegroundCall(f.db,{...source,end:{kind:'committed',event:raw,endPayload:{error:'different'}}})).toThrow('Conflicting accepted terminal')
    expect(prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(prepare('SELECT COUNT(*) n FROM foreground_settlements WHERE eventActivityId=?').get(accepted.acceptance.endActivityId)!.n).toBe(1n)
    expect(prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each([
    {type:'text-delta',index:0,text:'late text'},
    {type:'reasoning-delta',index:0,text:'late reasoning'},
    {type:'tool-call-delta',index:0,id:'observed-only',name:'tool',argumentsDelta:'{}'},
    {type:'usage',usage:{inputTokens:1,outputTokens:0}},
    {type:'finish',reason:{kind:'stop'}},
  ] as readonly StreamChunk[])('uses reconstructed late $type for real billing evidence without creating visible/tool/history source',chunk=>{
    const f=fixture(),call=f.fore(),raw=event(f,[])
    const payload:JsonValue={responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[chunk as unknown as JsonValue]}]}}
    const accepted=finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:null,end:{kind:'committed',event:raw,endPayload:payload}}).acceptance
    expect(f.db.prepare('SELECT hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId)).toEqual({hasBillingEvidence:1n,routeEvidenceOrdinal:1n,priceEvidenceOrdinal:1n,groupEvidenceOrdinal:1n})
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBe(1n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM tool_calls').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM block_sources WHERE seq=?').get(raw.seq)!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_history_measurements').get()!.n).toBe(1n)
  })

  it('keeps both positive and negative original candidates in real source group tails across actual calls and original price changes',()=>{
    const f=fixture(),one=f.installAfter(),{db}=f
    f.ordinary(f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('second original body')},{surfaceOp:'append'}))
    const secondTag=createBlockStart(2,'B'.repeat(42)+'A'),end=f.session.append('user/message',createBlockEnd(readBlockTag(secondTag)!),{surfaceOp:'append'});f.ordinary(end)
    const sealed=sealBlock(db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}).acceptance
    const third=f.session.append('user/message',createBlockStart(3,'C'.repeat(42)+'A'),{surfaceOp:'append'});f.ordinary(third)
    const batch=task(f,2),call=beginMaintenanceCall(db,{taskStartActivityId:activityId(batch),route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'summary source'}],
      cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const response=finishMaintenanceCall(db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
    // Complete typed summary acceptance is the explicit prior source for this end-writer unit
    // test. Invocation/raw/seal/precheck/end/price/ordinals below use actual domain commands.
    const payload=canonicalJsonHash('two prepared');db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
    const validation=f.a('summary-validation');db.prepare("INSERT INTO summary_validations VALUES (?,?,'{}')").run(validation,response.endActivityId)
    db.prepare("INSERT INTO summary_validation_targets VALUES (?,2,'accepted',NULL)").run(validation)
    const complete=f.a('summary-batch-end',batch);db.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(complete,batch)
    db.prepare('INSERT INTO summary_results VALUES (?,2,?,?,?,?)').run(complete,payload.hash,payload.hash,payload.hash,validation)
    db.prepare('INSERT INTO block_ratings VALUES (?,2,0,?)').run(complete,sealed.foregroundHistoryMeasurementActivityId)
    db.prepare('UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=? WHERE number=2').run(complete,complete)
    db.exec('UPDATE session_statistics SET summarizedBlocks=summarizedBlocks+1;UPDATE preparation_volume SET pendingMeasurements=pendingMeasurements-1')
    const input=f.input(),accepted=acceptPrecheck(db,{...input,history:{measurementActivityId:sealed.foregroundHistoryMeasurementActivityId},blocks:[
      {blockNumber:blockNumber(1),sourceRepresentation:'reduced',ratingActivityId:one.receiptActivityId,rawContextTokens:100,reducedContextTokens:20,minimalContextTokens:40,hiddenContextTokens:10,prefixContextTokens:10},
      {blockNumber:blockNumber(2),sourceRepresentation:'raw',ratingActivityId:activityId(complete),rawContextTokens:100,reducedContextTokens:60,minimalContextTokens:20,hiddenContextTokens:10,prefixContextTokens:20},
    ]}).acceptance
    expect(accepted.intervals).toHaveLength(2)
    const a=f.fore(),first=finish(f,a,100),second=finish(f,f.fore(),100),b=f.fore(f.rule(0.2)),thirdEnd=finish(f,b,100)
    expect(db.prepare('SELECT compressibleTokens,compressibleTokenCalls FROM foreground_waiting_history WHERE activityId=?').get(first.endActivityId)).toEqual({compressibleTokens:20n,compressibleTokenCalls:20n})
    expect(db.prepare('SELECT compressibleTokenCalls FROM foreground_waiting_history WHERE activityId=?').get(second.endActivityId)!.compressibleTokenCalls).toBe(40n)
    expect(db.prepare('SELECT compressibleTokenCalls FROM foreground_waiting_history WHERE activityId=?').get(thirdEnd.endActivityId)!.compressibleTokenCalls).toBe(20n)
    expect(db.prepare('SELECT COUNT(*) n FROM blocks WHERE candidateMeasurementActivityId IS NOT NULL').get()!.n).toBe(2n)
    expect(db.prepare('SELECT compressibleTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(a.originalPriceActivityId)!.compressibleTokenCalls).toBe(40n)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('keeps linked recovery unknown input as E with original price, no group ordinal and no impossible local pending',()=>{
    const f=fixture(),call=f.fore(),raw=event(f),source:FinishForegroundCall={startActivityId:call.startActivityId,source:'continuous-recovery',inputTokens:null,pullObserved:true,end:{kind:'committed',event:raw,endPayload:null}}
    expect(()=>prepareForegroundEnd({...source,source:'live'} as unknown as FinishForegroundCall)).toThrow('Live termination requires')
    const accepted=finishForegroundCall(f.db,source).acceptance
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId)).toEqual({priceActivityId:BigInt(call.originalPriceActivityId),tierOrdinal:null,routeEvidenceOrdinal:1n,priceEvidenceOrdinal:1n,groupEvidenceOrdinal:null})
    expect(f.db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=?').all(call.startActivityId)).toEqual([{calculator:'provider'}])
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_waiting_history WHERE activityId=?').get(accepted.endActivityId)!.n).toBe(0n)
    expect(finishForegroundCall(f.db,source).changed).toBe(false)
    expect(()=>finishForegroundCall(f.db,{...source,inputTokens:100})).toThrow('Conflicting accepted foreground classification')
    expect(f.db.prepare('SELECT tierOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId)!.tierOrdinal).toBeNull()
  })

  it('does not infer participation or billable evidence from a synthetic failure, an empty observed response or known local input',()=>{
    const f=fixture(),call=f.fore(),raw=event(f,[{type:'finish',reason:{kind:'error',failure:{code:'provider',message:'synthetic failure'}}}])
    const accepted=finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:null,end:{kind:'committed',event:raw,endPayload:null}}).acceptance
    expect(f.db.prepare('SELECT hasBillingEvidence,priceActivityId,tierOrdinal,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId))
      .toEqual({hasBillingEvidence:0n,priceActivityId:BigInt(call.originalPriceActivityId),tierOrdinal:0n,routeEvidenceOrdinal:null,priceEvidenceOrdinal:null,groupEvidenceOrdinal:null})
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations WHERE callStartActivityId=?').get(call.startActivityId)!.n).toBe(2n)
    expect(f.db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='foreground'").get()).toEqual({localIncompleteCalls:1n,providerIncompleteCalls:1n})
  })

  it('uses authoritative DSH top-level usage despite a local response difference removing its chunk',()=>{
    const f=fixture(),call=f.fore(),usage={inputTokens:10,outputTokens:2},stream=new AssistantStreamAccumulator()
    stream.push({time:1,chunk:{type:'usage',usage}});stream.push({time:2,chunk:{type:'finish',reason:{kind:'error',failure:{code:'provider',message:'actual error'}}}})
    const raw=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[]}),stream:[...stream.snapshot()],usage},{surfaceOp:'append'})
    const accepted=finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:null,end:{kind:'committed',event:raw,endPayload:{responseDifference:{removedRawChunkIndices:[0],insertions:[]}}}}).acceptance
    expect(f.db.prepare('SELECT hasBillingEvidence,routeEvidenceOrdinal,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(accepted.endActivityId))
      .toEqual({hasBillingEvidence:1n,routeEvidenceOrdinal:1n,priceEvidenceOrdinal:1n,groupEvidenceOrdinal:1n})
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBe(1n)
  })

  it('settles actual no-pull counters/quality without entries; abandoned observed output retains fee work without inventing H/raw',()=>{
    const f=fixture(),none=f.fore(),noPull=finishForegroundCall(f.db,{startActivityId:none.startActivityId,source:'live',inputTokens:100,pullObserved:false,end:{kind:'abandoned',terminal:{error:'not pulled'}}}).acceptance
    expect(noPull.raw).toBeNull()
    expect(f.db.prepare('SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE routeId=? AND purpose=\'foreground\'').get(none.routeId)).toEqual({openCalls:0n,localIncompleteCalls:0n,providerIncompleteCalls:0n})
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').all()).toEqual([])
    const call=f.fore(),output:JsonValue={responseDifference:{removedRawChunkIndices:[],insertions:[{beforeRawChunkIndex:0,chunks:[{type:'text-delta',index:0,text:'actual output'}]}]}}
    const abandoned=finishForegroundCall(f.db,{startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:null,end:{kind:'abandoned',terminal:output}}).acceptance
    expect(abandoned.raw).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations WHERE callStartActivityId=?').get(call.startActivityId)!.n).toBe(2n)
    expect(f.db.prepare('SELECT endPullObserved FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endPullObserved).toBe(1n)
  })

  it('rolls back raw/association/projections on source failure, preserving the open start for actual recovery',()=>{
    const f=fixture(),call=f.fore(),raw=event(f),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    const valid:FinishForegroundCall={startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event:raw,endPayload:null}}
    expect(()=>finishForegroundCall(f.db,{...valid,end:{kind:'committed',event:{...raw,seq:raw.seq+1},endPayload:null}})).toThrow('next continuous original event')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT endActivityId FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endActivityId).toBeNull()
    expect(f.db.prepare('SELECT openCalls FROM call_accounting_counts WHERE routeId=? AND purpose=\'foreground\'').get(call.routeId)!.openCalls).toBe(1n)
    expect(finishForegroundCall(f.db,valid).changed).toBe(true)
  })

  it('fails a live owner replacement overlap instead of hiding corruption as an ordinary interrupted J segment',()=>{
    const f=fixture(),call=f.fore();f.installAfter()
    const raw=event(f),input:FinishForegroundCall={startActivityId:call.startActivityId,source:'live',inputTokens:100,pullObserved:true,end:{kind:'committed',event:raw,endPayload:null}}
    expect(()=>finishForegroundCall(f.db,input)).toThrow('Live foreground execution overlapped')
    expect(f.db.prepare('SELECT endActivityId FROM foreground_requests WHERE startActivityId=?').get(call.startActivityId)!.endActivityId).toBeNull()
    // A counterpart lost original intent may legitimately terminate after a real after on
    // recovery. It keeps its original price/quality source and never invents a hot boundary.
    expect(finishForegroundCall(f.db,{...input,source:'continuous-recovery'}).changed).toBe(true)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
  })

  it('accepts real maintenance error+usage response independently of task success and replays it exactly',()=>{
    const f=fixture(),call=maintenance(f),input={startActivityId:call.startActivityId,endKind:'error' as const,pullObserved:true,response:{streamOutcome:{error:{code:'PROVIDER',message:'provider failed'},usage:{inputTokens:5,outputTokens:2}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}
    const accepted=finishMaintenanceCall(f.db,input)
    expect(accepted.acceptance.raw).toBeNull();expect(finishMaintenanceCall(f.db,input)).toEqual({...accepted,changed:false})
    expect(()=>finishMaintenanceCall(f.db,{...input,endKind:'complete'})).toThrow('Conflicting accepted actual maintenance end')
    expect(f.db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0n)
    expect(f.db.prepare("SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()).toEqual({openCalls:0n,localIncompleteCalls:1n,providerIncompleteCalls:1n})
    expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations WHERE callStartActivityId=?').get(call.startActivityId)!.n).toBe(2n)
  })
})

describe('real first crossing and frozen original segment',()=>{
  it('retains R01 unknown hot support after a proven first crossing and never replaces it on later crossings',()=>{
    const f=fixture();finish(f,start(f,100),100)
    const crossing=finish(f,start(f,250,unknown(100)),250)
    const row=f.db.prepare('SELECT crossingSettlementActivityId,inputTokens,normalMissTokens,hotReferenceInputHash,supportStatus FROM foreground_tier_boundaries').get()!
    expect(row).toEqual({crossingSettlementActivityId:BigInt(crossing.endActivityId),inputTokens:250n,normalMissTokens:null,hotReferenceInputHash:null,supportStatus:'unknown'})
    finish(f,start(f,100,unknown(250)),100)
    finish(f,start(f,250,{status:'known',referenceInputHash:hash,referenceInputTokens:100,normalMissTokens:150}),250)
    expect(f.db.prepare('SELECT crossingSettlementActivityId,inputTokens,normalMissTokens,hotReferenceInputHash,supportStatus FROM foreground_tier_boundaries').all()).toEqual([row])
  })
  it('does not invent a boundary for a cycle first high input or after an unclassified input conceals the first crossing',()=>{
    const f=fixture(),initial=start(f,250);finish(f,initial,250)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
    const lost=start(f,100,unknown(250)),raw=event(f)
    finishForegroundCall(f.db,{startActivityId:lost.startActivityId,source:'continuous-recovery',inputTokens:null,pullObserved:true,end:{kind:'committed',event:raw,endPayload:null}})
    finish(f,start(f,100,unknown(null)),100)
    finish(f,start(f,250,unknown(100)),250)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements WHERE hasBillingEvidence=1 AND tierOrdinal IS NULL').get()!.n).toBe(1n)
  })
  it('blocks an apparent first crossing when an unclassified end arrives after the frozen prior', () => {
    const f=fixture()
    finish(f,start(f,100),100)
    const lost=start(f,100,unknown(100))
    const crossing=start(f,250,unknown(100))
    finishForegroundCall(f.db,{startActivityId:lost.startActivityId,source:'continuous-recovery',inputTokens:null,pullObserved:true,end:{kind:'committed',event:event(f),endPayload:null}})
    finish(f,crossing,250)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
  })
  it('keeps H original price while an actual same-route maintenance adoption interrupts the live segment; later changes do not rewrite prior boundaries',()=>{
    const f=fixture();finish(f,start(f,100),100)
    const call=start(f,250,{status:'known',referenceInputHash:hash,referenceInputTokens:100,normalMissTokens:150})
    const other=maintenance(f,{...tiers,fixedCost:1})
    const end=finish(f,call,250)
    expect(f.db.prepare('SELECT priceActivityId,priceEvidenceOrdinal,groupEvidenceOrdinal FROM foreground_settlements WHERE eventActivityId=?').get(end.endActivityId)).toEqual({priceActivityId:BigInt(call.originalPriceActivityId),priceEvidenceOrdinal:2n,groupEvidenceOrdinal:1n})
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_tier_boundaries').get()!.n).toBe(0n)
    finishMaintenanceCall(f.db,{startActivityId:other.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}})
    const a=start(f,100);finish(f,a,100)
    const b=start(f,250,{status:'known',referenceInputHash:hash,referenceInputTokens:100,normalMissTokens:150});finish(f,b,250)
    const boundary=f.db.prepare('SELECT * FROM foreground_tier_boundaries').all();expect(boundary).toHaveLength(1)
    maintenance(f,{...tiers,fixedCost:2})
    expect(f.db.prepare('SELECT * FROM foreground_tier_boundaries').all()).toEqual(boundary)
  })
})
