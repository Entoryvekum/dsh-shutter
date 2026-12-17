import { afterEach,describe,expect,it,vi } from 'vitest'
import { createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { createBlockEnd } from '../../src/source/block-tag.js'
import { readShutterReplacement } from '../../src/source/replacement-carrier.js'
import { beginMaintenanceCall,prepareMaintenanceCall,prepareForegroundCall } from '../../src/storage/accounting/call-starts.js'
import { captureCallReferences } from '../../src/storage/accounting/call-references.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { prepareRawRefsBySeqs,readRawRefsBySeqs } from '../../src/storage/maintenance/task-sources.js'
import { readMaintenanceTaskPreparation } from '../../src/storage/maintenance/maintenance-task-preparation.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BeginForegroundCall, BeginMaintenanceCall } from '../../src/storage/accounting/call-types.js'
import type { JsonValue } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
function summary(f:ReturnType<typeof fixture>,number=1) {
  const source=f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=?').get(number)!
  const view=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
  return beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:activityId(Number(source.sealActivityId)),basisActivityId:view.basisActivityId,instruction:'actual frozen instruction',blockNumbers:[blockNumber(number)]})!
}
function call(f:ReturnType<typeof fixture>,task:ReturnType<typeof summary>,parts:BeginMaintenanceCall['parts']) {
  return beginMaintenanceCall(f.db,{taskStartActivityId:task.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts,
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
}

describe('exact maintenance task source and model-order raw identities',()=>{
  it('returns real A/hash in requested model order, uses seq SEARCH and reads no cold JSON',()=>{
    const f=fixture(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get(),sql:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(query=>{sql.push(query);return prepare(query)})
    const selected=readRawRefsBySeqs(f.db,{seqs:[rawSeq(2),rawSeq(0),rawSeq(1)]})
    expect(selected.map(raw=>raw.seq)).toEqual([2,0,1]);expect(selected.every(raw=>raw.activityId!==Number(raw.seq))).toBe(true)
    const inputQueries=sql.filter(query=>query==='SELECT activityId FROM raw_events WHERE seq=?')
    expect(inputQueries).toHaveLength(3)
    expect(sql.every(query=>!query.includes('payloadJson')&&!query.includes('controlOverridesJson'))).toBe(true)
    const plan=prepare('EXPLAIN QUERY PLAN '+inputQueries[0]!).all(1).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH raw_events USING .*\(seq=\?\)/);expect(plan).not.toContain('SCAN')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    expect(readRawRefsBySeqs(f.db,{seqs:[]})).toEqual([])
    expect(()=>prepareRawRefsBySeqs({seqs:[rawSeq(0),rawSeq(0)]})).toThrow('repeats')
    expect(()=>readRawRefsBySeqs(f.db,{seqs:[rawSeq(99999)]})).toThrow('does not exist')
    expect(()=>prepareRawRefsBySeqs({seqs:[NaN]} as never)).toThrow()
  })

  it('does not downgrade a promised raw parent broken by corruption to an unavailable seq',()=>{
    const f=fixture(),id=f.db.prepare('SELECT activityId FROM raw_events WHERE seq=1').get()!.activityId!
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
    expect(()=>readRawRefsBySeqs(f.db,{seqs:[rawSeq(1)]})).toThrow('actual complete raw identity')
    expect(f.db.prepare('SELECT 1 FROM activities WHERE activityId=?').get(id)).toBeUndefined()
  })

  it('keeps call starts and selected repair-reference cuts narrow; only addressed execution source expands targets',()=>{
    const f=fixture(),batch=summary(f),queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(query=>{queries.push(query);return prepare(query)})
    const first=call(f,batch,[])
    const repair=beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:first.startActivityId,parts:[],
      cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const selected=captureCallReferences(f.db,{route:{provider:'p',model:'m'},price:f.rule(),excludedUnpulledStartActivityIds:[]})
    expect(selected.inputs.map(input=>input.startActivityId)).toEqual([repair.startActivityId,first.startActivityId])
    expect(queries.every(query=>!query.includes('FROM summary_targets')&&!query.includes('payloadJson'))).toBe(true)
    const expanded=readMaintenanceTaskPreparation(f.db,{taskStartActivityId:batch.batchStartActivityId})
    expect(expanded.targets.map(target=>target.blockNumber)).toEqual(batch.blockNumbers)
    const query=queries.filter(sql=>sql.includes('FROM summary_targets'))
    expect(query).toHaveLength(1)
    const plan=prepare('EXPLAIN QUERY PLAN '+query[0]!).all(batch.batchStartActivityId).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH summary_targets USING .*\(batchStartActivityId=\?\)/);expect(plan).not.toContain('SCAN')
  })

  it('reads original seal/raw/instruction addresses and rejects a real later message below mixed basis',()=>{
    const f=fixture(),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'new-after-seal'}}});f.ordinary(header)
    const later=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('actual later body')},{surfaceOp:'append'});f.ordinary(later)
    const batch=summary(f),source=readMaintenanceTaskPreparation(f.db,{taskStartActivityId:batch.batchStartActivityId})
    if(source.purpose!=='summary') throw new Error('Expected actual summary source')
    expect(source).toMatchObject({taskStartActivityId:batch.batchStartActivityId,sourceEndActivityId:batch.sourceEndActivityId,sourceEndRaw:{seq:2,eventType:'user/message'},rawEnd:3})
    expect(source.basisActivityId).toBeGreaterThan(source.sourceEndRaw.activityId);expect(later.seq).toBeGreaterThanOrEqual(source.rawEnd)
    expect(readPayloads(f.db,{payloadIds:[source.instructionPayloadId]})).toEqual([{payloadId:source.instructionPayloadId,value:'actual frozen instruction'}])
    const late=readRawRefsBySeqs(f.db,{seqs:[rawSeq(later.seq)]})[0]!,before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    expect(late.activityId).toBeLessThanOrEqual(source.basisActivityId)
    expect(()=>call(f,batch,[{sourceEventActivityId:late.activityId}])).toThrow('outside its fixed task input')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
    const body=readRawRefsBySeqs(f.db,{seqs:[rawSeq(1)]})[0]!
    const actual=call(f,batch,[{sourceEventActivityId:body.activityId},{payload:''}])
    expect(captureCallReferences(f.db,{route:{provider:'p',model:'m'},price:f.rule(),excludedUnpulledStartActivityIds:[]}).inputs[0])
      .toMatchObject({startActivityId:actual.startActivityId,rawEnd:source.rawEnd,parts:[{raw:body},{payloadId:expect.any(String)}]})
  })

  it('refuses nonmessage raw inside the source cut and preserves caller-native local Message values',()=>{
    const f=fixture(),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const end=f.session.append('user/message',createBlockEnd({kind:'shutter-block-start',number:2,hash:'B'.repeat(42)+'A',representation:'raw'}),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
    const batch=summary(f,2),id=readRawRefsBySeqs(f.db,{seqs:[rawSeq(header.seq)]})[0]!.activityId
    expect(()=>call(f,batch,[{sourceEventActivityId:id}])).toThrow('not a message-producing event')
    const message=createUserMessage({source:{kind:'user'},content:[]}),input:BeginMaintenanceCall={taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:message}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}}
    const prepared=prepareMaintenanceCall(input);expect(prepared.parts).toEqual([{payload:message}])
    expect(()=>prepareMaintenanceCall({...input,parts:[{payload:{request:{messages:[]}} as unknown as string}]})).toThrow('role')
    expect(call(f,batch,prepared.parts).startActivityId).toBeGreaterThan(batch.batchStartActivityId)
  })

  it('admits an actual replacement message source instead of applying append-only aging rules',()=>{
    const f=fixture(),accepted=f.installAfter()
    // The existing causal accounting counterpart supplies the current carrier's genuine
    // stored decision key/owner and receipt. This isolates parts, not DSH checkpoint/Driver IO.
    const raw=f.db.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(accepted.receiptActivityId)!
    const carrier=f.session.eventAt(SessionSeq(Number(raw.seq)))!,marker=readShutterReplacement(carrier)!.marker
    const original=f.db.prepare('SELECT decision.decisionKey,metadata.sessionId FROM replacement_receipts AS receipt JOIN decisions AS decision ON decision.activityId=receipt.decisionActivityId CROSS JOIN session_metadata AS metadata WHERE receipt.activityId=?').get(accepted.receiptActivityId)!
    expect(marker).toMatchObject({decisionKey:original.decisionKey,ownerSessionId:original.sessionId})
    const end=f.session.append('user/message',createBlockEnd({kind:'shutter-block-start',number:2,hash:'B'.repeat(42)+'A',representation:'raw'}),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
    const batch=summary(f,2),source=readRawRefsBySeqs(f.db,{seqs:[rawSeq(carrier.seq)]})[0]!,actual=call(f,batch,[{sourceEventActivityId:source.activityId}])
    const fixed=captureCallReferences(f.db,{route:{provider:'p',model:'m'},price:f.rule(),excludedUnpulledStartActivityIds:[]})
    expect(fixed.inputs[0]).toMatchObject({startActivityId:actual.startActivityId,parts:[{raw:source}]})
  })

  it('accepts only the actual foreground message-difference codec at ingress',()=>{
    const f=fixture(),common:BeginForegroundCall={route:{provider:'p',model:'m'},price:f.rule(),inputBasisActivityId:f.input().context.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:100,
      normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null},cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}}
    for(const value of ['opaque',{}, {messages:['full request']},{unexpected:'field'}] satisfies JsonValue[]) expect(()=>prepareForegroundCall({...common,inputOverride:value})).toThrow()
  })
})
