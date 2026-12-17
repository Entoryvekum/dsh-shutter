import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator,createAssistantMessage,createSystemMessage } from '@deepseek-ai/dsh-llm'
import { createBlockEnd } from '../../src/source/block-tag.js'
import { captureCallReferences,prepareCallReferences,readCallInputSources,readMaintenanceReplays } from '../../src/storage/accounting/call-references.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CallStart, CaptureCallReferences } from '../../src/storage/accounting/call-types.js'
import type { JsonValue } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { readMaintenanceTaskPreparation } from '../../src/storage/maintenance/maintenance-task-preparation.js'
import { transaction } from '../../src/storage/core/sql-domain.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
const select=(f:ReturnType<typeof fixture>,excluded:readonly CallStart[]=[]):CaptureCallReferences=>({route:{provider:'p',model:'m'},price:f.rule(),excludedUnpulledStartActivityIds:excluded.map(call=>call.startActivityId)})
function task(f:ReturnType<typeof fixture>) {
  const payload=canonicalJsonHash('reference instruction'),id=f.a('summary-batch-start'),seal=f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId!
  f.db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
  // Complete prior task counterpart; actual source call/end/parts use the real domain writers.
  f.db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(id,seal,id-1,payload.hash)
  f.db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(id)
  return activityId(id)
}
function maintenance(f:ReturnType<typeof fixture>,taskStartActivityId=task(f),base:CallStart|null=null,response:ReturnType<typeof finishMaintenanceCall>|null=null) {
  return beginMaintenanceCall(f.db,{taskStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{scalarOverrides:controlOverrides({temperature:0})!},baseCallStartActivityId:base?.startActivityId??null,
    parts:response===null ? [{payload:'actual root input'}] : [{responseEndActivityId:response.acceptance.endActivityId},{payload:'repair text'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
}
function response(f:ReturnType<typeof fixture>,call:CallStart,replay=true) {
  const message=createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'text',text:'replay'},{type:'reasoning',text:'large actual response '.repeat(4096)}]}) as unknown as JsonValue
  return finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'replay'},{type:'reasoning',text:'large actual response '.repeat(4096)}],replayMessage:replay ? message : null,retainedToolCalls:[]}})
}
function secondSeal(f:ReturnType<typeof fixture>) {
  const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'original-before-source'}}});f.ordinary(header)
  f.ordinary(f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('second source')},{surfaceOp:'append'}))
  const hash=textHash(f,2),end=f.session.append('user/message',createBlockEnd({kind:'shutter-block-start',number:2,hash,representation:'raw'}),{surfaceOp:'append'});f.ordinary(end)
  const sealed=sealBlock(f.db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}}).acceptance
  const later=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'changed-after-source'}}});f.ordinary(later)
  const fixed=captureContext(f.db,{rawEnd:rawCut(later.seq+1),blockNumbers:[]})
  return {header,end,sealed,later,fixed}
}
function textHash(f:ReturnType<typeof fixture>,number:number):string {
  const value=f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(number)!.hash
  if(typeof value!=='string') throw new Error('Actual fixture block lost its real start hash')
  return value
}

describe('actual local cache and independent normal-hot references',()=>{
  it('shares one selected input graph without expanding response-only calls or unselected inputs',()=>{
    const f=fixture(),batch=task(f),original=maintenance(f,batch),output=response(f,original)
    const selected=beginMaintenanceCall(f.db,{taskStartActivityId:batch,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,
      parts:[{responseEndActivityId:output.acceptance.endActivityId},{payload:'complete fresh root, not a base increment'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const unrelated=maintenance(f,batch),basis=activityBasis(unrelated.startActivityId),queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    // The original call's input is deliberately unavailable. Only its actual retained replay
    // is a part of selected's input; fetching that unrelated original graph would be wrong.
    f.db.exec('PRAGMA foreign_keys=OFF');prepare('DELETE FROM request_payloads WHERE payloadId=?').run(canonicalJsonHash('actual root input').hash)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const graph=transaction(f.db,false,()=>readCallInputSources(f.db,[selected.startActivityId,selected.startActivityId],basis))
    expect(graph.map(source=>source.startActivityId)).toEqual([selected.startActivityId])
    expect(graph[0]).toMatchObject({baseCallStartActivityId:null,parts:[{replayEndActivityId:output.acceptance.endActivityId},{payloadId:expect.any(String)}]})
    expect(queries.some(sql=>sql.includes('assembledResponseJson')||sql.includes('streamOutcomeJson')||sql.includes('payloadJson')||sql.includes('SELECT response.replayMessageJson,'))).toBe(false)
    expect(()=>readCallInputSources(f.db,[selected.startActivityId],basis)).toThrow('outer consistent transaction')
    expect(()=>transaction(f.db,false,()=>readCallInputSources(f.db,[selected.startActivityId],activityBasis(selected.startActivityId-1)))).toThrow('unique actual call start')
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(original.startActivityId)
    expect(()=>transaction(f.db,false,()=>readCallInputSources(f.db,[selected.startActivityId],basis))).toThrow('same-task replay source')
  })

  it('checks each actual start original adoption but reads full tiers once per distinct price in one graph',()=>{
    const f=fixture(),batch=task(f),root=maintenance(f,batch),base=maintenance(f,batch,root),independent=maintenance(f,batch)
    const changed=beginMaintenanceCall(f.db,{taskStartActivityId:batch,route:{provider:'p',model:'m'},price:f.rule(0.2),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual separate invocation with newly adopted price'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    // An earlier base may also be an explicit root; repeats still read each actual
    // start/adoption once, without turning response-only references into input roots.
    const graph=transaction(f.db,false,()=>readCallInputSources(f.db,[base.startActivityId,root.startActivityId,base.startActivityId,independent.startActivityId,changed.startActivityId],activityBasis(changed.startActivityId)))
    expect(graph.map(source=>source.startActivityId)).toEqual([base.startActivityId,root.startActivityId,independent.startActivityId,changed.startActivityId])
    expect(graph.slice(0,3).every(source=>source.originalPriceActivityId===root.originalPriceActivityId)).toBe(true)
    expect(graph[3]!.originalPriceActivityId).toBe(changed.originalPriceActivityId);expect(changed.originalPriceActivityId).not.toBe(root.originalPriceActivityId)
    expect(queries.filter(sql=>sql.startsWith('SELECT routeId FROM foreground_requests WHERE startActivityId='))).toHaveLength(4)
    expect(queries.filter(sql=>sql.startsWith('SELECT tierOrdinal,lowerBoundTokens,hitPrice,missPrice,outputPrice FROM price_tiers'))).toHaveLength(2)
    f.db.exec('PRAGMA foreign_keys=OFF');prepare('DELETE FROM price_tiers WHERE priceActivityId=?').run(root.originalPriceActivityId)
    // No cross-operation cache is retained. The newly read graph must detect the lost rule.
    expect(()=>transaction(f.db,false,()=>readCallInputSources(f.db,[base.startActivityId],activityBasis(changed.startActivityId)))).toThrow()
  })


  it('derives summary branch/control cut from the real source seal while preserving a later mixed basis',()=>{
    const f=fixture(),source=secondSeal(f),batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:source.sealed.sealActivityId,basisActivityId:source.fixed.basisActivityId,instruction:'summary frozen at original seal',blockNumbers:[blockNumber(2)]})!
    const a=f.fore(),end=f.finish(a),m=maintenance(f,batch.batchStartActivityId),queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const captured=captureCallReferences(f.db,select(f))
    const summary=captured.inputs.find(input=>input.startActivityId===m.startActivityId)!,foreground=captured.inputs.find(input=>input.startActivityId===a.startActivityId)!
    expect(summary).toMatchObject({purpose:'summary',basisActivityId:source.fixed.basisActivityId,rawEnd:source.end.seq+1})
    expect(foreground).toMatchObject({purpose:'foreground',rawEnd:source.later.seq+1})
    expect(captured.hot).toMatchObject({settlement:{activityId:end.endActivityId}})
    expect(source.header.seq).toBeLessThan(summary.rawEnd);expect(source.later.seq).toBeGreaterThanOrEqual(summary.rawEnd)
    expect(source.fixed.dependsOnActivityId).toBeLessThanOrEqual(summary.basisActivityId)
    expect(readMaintenanceTaskPreparation(f.db,{taskStartActivityId:batch.batchStartActivityId})).toMatchObject({taskStartActivityId:batch.batchStartActivityId,sourceEndActivityId:batch.sourceEndActivityId,basisActivityId:batch.basisActivityId,sourceEndRaw:{seq:source.end.seq},rawEnd:source.end.seq+1})
    const sql=queries.find(query=>query.startsWith('SELECT block.number,block.startTagSeq'))!
    const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(batch.sourceEndActivityId).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH block USING INDEX .* \(sealActivityId=\?\)/)
    expect(plan).not.toContain('SCAN')
  })

  it('keeps retry original later sourceEnd even when only an earlier target remains and repair has a base chain',()=>{
    const f=fixture(),source=secondSeal(f),old=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:source.sealed.sealActivityId,basisActivityId:source.fixed.basisActivityId,instruction:'original batch',blockNumbers:[blockNumber(1),blockNumber(2)]})!
    const other=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:source.sealed.sealActivityId,basisActivityId:source.fixed.basisActivityId,instruction:'second block only',blockNumbers:[blockNumber(2)]})!
    const output=response(f,maintenance(f,other.batchStartActivityId)),validation=recordSummaryValidation(f.db,{callEndActivityId:output.acceptance.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(2),status:'accepted',reason:null}]})
    completeSummary(f.db,{batchStartActivityId:other.batchStartActivityId,results:[{blockNumber:blockNumber(2),acceptedAtValidationActivityId:validation.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(2,textHash(f,2))}]})
    const retry=beginSummaryBatch(f.db,{kind:'retry',retryOfBatchStartActivityId:old.batchStartActivityId})!,root=maintenance(f,retry.batchStartActivityId),result=response(f,root),repair=maintenance(f,retry.batchStartActivityId,root,result)
    const captured=captureCallReferences(f.db,select(f)),sources=captured.inputs.filter(input=>input.purpose==='summary')
    expect(retry.blockNumbers).toEqual([1]);expect(retry.sourceEndActivityId).toBe(source.sealed.sealActivityId)
    expect(sources.map(input=>input.startActivityId)).toEqual([repair.startActivityId,root.startActivityId])
    expect(sources.every(input=>input.rawEnd===source.end.seq+1&&input.basisActivityId===old.basisActivityId)).toBe(true)
    expect(sources[0]!.rawEnd).toBeGreaterThan(Number(f.db.prepare('SELECT endTagSeq FROM blocks WHERE number=1').get()!.endTagSeq)+1)
    expect(readMaintenanceTaskPreparation(f.db,{taskStartActivityId:retry.batchStartActivityId})).toMatchObject({taskStartActivityId:retry.batchStartActivityId,sourceEndActivityId:retry.sourceEndActivityId,basisActivityId:retry.basisActivityId,sourceEndRaw:{seq:source.end.seq},rawEnd:source.end.seq+1})
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each(['seal','history','end','start'] as const)('fails a broken summary %s parent instead of falling back to task basis',kind=>{
    const f=fixture(),m=maintenance(f),id=kind==='seal' ? f.db.prepare('SELECT sealActivityId id FROM blocks WHERE number=1').get()!.id!
      : kind==='history' ? f.db.prepare('SELECT foregroundHistoryMeasurementActivityId id FROM blocks WHERE number=1').get()!.id!
      : f.db.prepare('SELECT activityId id FROM raw_events WHERE seq=(SELECT '+(kind==='end' ? 'endTagSeq' : 'startTagSeq')+' FROM blocks WHERE number=1)').get()!.id!
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
    expect(()=>captureCallReferences(f.db,select(f))).toThrow(kind==='end'||kind==='start' ? 'actual complete raw identity' : 'actual source seal/raw/history')
    expect(f.db.prepare('SELECT startActivityId FROM maintenance_calls WHERE startActivityId=?').get(m.startActivityId)).toBeDefined()
  })

  it('selects billing M but hot A, includes only selected input/base sources, and cold-reads only actual requested replay',()=>{
    const f=fixture(),a=f.fore(),aEnd=f.finish(a),batch=task(f),root=maintenance(f,batch),rootEnd=response(f,root),repair=maintenance(f,batch,root,rootEnd)
    const sql:string[]=[],prepare=f.db.prepare.bind(f.db);vi.spyOn(f.db,'prepare').mockImplementation(value=>{sql.push(value);return prepare(value)})
    const captured=captureCallReferences(f.db,select(f))
    expect(captured.cache).toEqual({kind:'call',callStartActivityId:repair.startActivityId,qualification:'uncertain'})
    expect(captured.hot).toMatchObject({kind:'call',callStartActivityId:a.startActivityId,settlement:{activityId:aEnd.endActivityId},inputTokens:null})
    expect(captured.inputs.map(input=>input.startActivityId)).toEqual([repair.startActivityId,root.startActivityId,a.startActivityId])
    expect(captured.inputs[0]).toMatchObject({purpose:'summary',taskStartActivityId:batch,baseCallStartActivityId:root.startActivityId,parts:[{replayEndActivityId:rootEnd.acceptance.endActivityId},{payloadId:canonicalJsonHash('repair text').hash}]})
    expect(captured.inputs[1]).toMatchObject({purpose:'summary',parts:[{payloadId:canonicalJsonHash('actual root input').hash}]})
    expect(sql.some(value=>value.includes('assembledResponseJson')||value.includes('retainedToolCallsJson')||value.includes('streamOutcomeJson'))).toBe(false)
    expect(sql.some(value=>value.startsWith('SELECT response.replayMessageJson,'))).toBe(false)
    const replays=readMaintenanceReplays(f.db,{endActivityIds:[rootEnd.acceptance.endActivityId]})
    expect(replays[0]).toMatchObject({endActivityId:rootEnd.acceptance.endActivityId,replayMessage:{role:'assistant',content:[{type:'text',text:'replay'},{type:'reasoning',text:'large actual response '.repeat(4096)}]}})
    expect(sql.filter(value=>value.startsWith('SELECT response.replayMessageJson,'))).toHaveLength(1)
  })

  it('excludes at most two proven current unpulled sources, keeps older uncertain intent and refuses ended observed exclusions',()=>{
    const f=fixture(),observed=f.fore();f.finish(observed)
    const lost=f.fore(),live=f.fore(),m=maintenance(f)
    expect(captureCallReferences(f.db,select(f,[live,m])).cache).toEqual({kind:'call',callStartActivityId:lost.startActivityId,qualification:'uncertain'})
    expect(()=>prepareCallReferences(select(f,[lost,live,m]))).toThrow('bounded')
    expect(()=>prepareCallReferences(select(f,[live,live]))).toThrow('repeats')
    expect(()=>captureCallReferences(f.db,select(f,[observed]))).toThrow('cannot be excluded')
    expect(()=>captureCallReferences(f.db,{...select(f),excludedUnpulledStartActivityIds:[activityId(99999)]})).toThrow('actual accepted call source')
    // These are controlled historical intentions, not three simultaneous foreground owners.
    // The reader never infers pull from an open end, cancellation, or creation alone.
    expect(captureCallReferences(f.db,select(f)).cache).toMatchObject({callStartActivityId:m.startActivityId,qualification:'uncertain'})
  })

  it('keeps a newer unassociated raw trace opaque/uncertain and hot unknown rather than borrowing an older known input',()=>{
    const f=fixture(),a=f.fore();f.finish(a)
    const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
    const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
    const accepted=acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw
    const captured=captureCallReferences(f.db,select(f))
    expect(captured.cache).toEqual({kind:'unassociated',raw:accepted,qualification:'uncertain'})
    expect(captured.hot).toEqual({kind:'unknown',settlement:accepted});expect(captured.inputs).toEqual([])
    const before=f.db.prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n
    expect(captureCallReferences(f.db,{...select(f),price:{...f.rule(),fixedCost:1}}).hot).toEqual({kind:'no-prior'})
    expect(f.db.prepare('SELECT COUNT(*) n FROM price_adoptions').get()!.n).toBe(before)
  })

  it('uses a same-period actual local input reading when available and does not cross a real receipt reset',()=>{
    const f=fixture(),call=f.fore(),end=f.finish(call)
    // A complete accepted counterpart local call isolates reference length selection; the
    // actual entry transaction has separate integration tests.
    const id=f.a('local-measurement')
    f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,priceActivityId,tierOrdinal) VALUES (?,'call',?,?,100,?,0)").run(id,end.endActivityId,end.kind==='linked' ? end.basisActivityId : null,call.originalPriceActivityId)
    expect(captureCallReferences(f.db,select(f)).hot).toMatchObject({kind:'call',inputTokens:100})
    f.installAfter()
    expect(captureCallReferences(f.db,select(f)).hot).toEqual({kind:'no-prior'})
  })

  it('uses actual indexed start tails and bounded source graph reads, without scanning all historical calls or response bodies',()=>{
    const f=fixture(),fore=f.fore();f.finish(fore)
    const m=maintenance(f);response(f,m)
    for(const table of ['foreground_requests','maintenance_calls']) {
      const plan=f.db.prepare(`EXPLAIN QUERY PLAN SELECT startActivityId FROM ${table} WHERE routeId=? AND (endPullObserved IS NULL OR endPullObserved=1) AND startActivityId<=? AND startActivityId NOT IN (?,?) ORDER BY startActivityId DESC LIMIT 1`).all(fore.routeId,999999,fore.startActivityId,m.startActivityId).map(row=>String(row.detail)).join('\n')
      expect(plan).toMatch(new RegExp(`SEARCH ${table} USING .*\\(routeId=\\? AND startActivityId<\\?\\)`));expect(plan).not.toMatch(/SCAN/)
    }
    expect(captureCallReferences(f.db,{...select(f),route:{provider:'unknown',model:'unknown'}})).toMatchObject({routeId:null,adoptedPrice:null,cache:{kind:'none'},hot:{kind:'no-prior'},inputs:[]})
  })

  it('rejects missing promised cache/raw/replay source rather than downgrading internal damage into unknown',()=>{
    const f=fixture(),m=maintenance(f),end=response(f,m,false)
    expect(()=>maintenance(f,activityId(Number(f.db.prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE startActivityId=?').get(m.startActivityId)!.taskStartActivityId)),m,end)).toThrow('real retained replay')
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM call_cache_inputs WHERE callStartActivityId=?').run(m.startActivityId)
    expect(()=>captureCallReferences(f.db,select(f))).toThrow('promised pre-pull evidence')
    expect(f.db.isTransaction).toBe(false)
  })

  it('distinguishes a genuinely absent replay from a damaged non-NULL column encoding JSON null',()=>{
    const f=fixture(),m=maintenance(f),end=response(f,m,false).acceptance.endActivityId
    expect(readMaintenanceReplays(f.db,{endActivityIds:[end]})).toEqual([{endActivityId:end,replayMessage:null}])
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(end)
    f.db.prepare("INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson,replayMessageJson) VALUES (?,'{}','null')").run(end)
    expect(()=>readMaintenanceReplays(f.db,{endActivityIds:[end]})).toThrow('encodes missing material')
  })

  it('does not interpret an accepted exclusion call with a missing parent as a healthy unknown external identity',()=>{
    const f=fixture(),call=f.fore()
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(call.startActivityId)
    expect(()=>captureCallReferences(f.db,select(f,[call]))).toThrow('missing or contradictory actual activity kind')
  })
})
