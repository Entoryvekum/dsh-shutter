import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AssistantStreamAccumulator, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { adoptRoutePrice } from '../../src/storage/accounting/prices.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'

const opened:DatabaseSync[]=[]
afterEach(()=>{for(const db of opened.splice(0)) db.close()})
function fixture() {
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});opened.push(db);db.exec(SESSION_SCHEMA_SQL)
  // The SQL enrollment is a typed prior fact. New raw messages below come through the public
  // Session API and actual source commands; this is not a native/pre-step threshold test.
  db.exec("INSERT INTO session_metadata VALUES ('raw','meter',NULL);INSERT INTO activities(kind) VALUES ('enrollment');INSERT INTO enrollments VALUES (1);INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);INSERT INTO preparation_volume VALUES (0,0)")
  transaction(db,true,()=>adoptRoutePrice(db,{provider:'p',model:'m'},{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}))
  const session=testSession(SessionId('raw')),start=createBlockStart(1,'A'.repeat(43))
  const ordinary=(event:unknown)=>acceptRaw(db,{kind:'ordinary',event})
  const startEvent=session.append('user/message',start,{surfaceOp:'append'})
  ordinary(startEvent)
  const header=()=>{const event=session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});ordinary(event);return event}
  const assistant=(content:readonly ContentBlock[]=[],chunks:readonly StreamChunk[]=[{type:'finish',reason:{kind:'stop'}}],request=header())=>{
    const accumulator=new AssistantStreamAccumulator();chunks.forEach((chunk,index)=>accumulator.push({time:100+index,chunk}))
    const event=session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[...content]}),stream:[...accumulator.snapshot()]},{surfaceOp:'append'})
    return {event,request,accepted:acceptRaw(db,{kind:'unassociated-settlement',event,requestHeader:request})}
  }
  const end=()=>{const event=session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'});ordinary(event);return event}
  const seal=(event:SessionEvent,tokens=5000)=>sealBlock(db,{blockNumber:blockNumber(1),endEvent:event,history:{tokens,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(event.seq+1),anchorOffset:0}})
  return {db,session,start,startEvent,ordinary,header,assistant,end,seal}
}

/** Typed classified predecessors isolate the shared integer maintenance contract. The real
 * foreground finish/entry writer is a separate source group, not replaced by this fixture. */
function waitingFixture() {
  const f=fixture(),end=f.end();f.seal(end)
  const source=Number(f.db.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(end.seq)!.activityId)
  const price=Number(f.db.prepare('SELECT activityId FROM price_adoptions').get()!.activityId)
  const a=(kind:string,result:number|null=null)=>Number(f.db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  const context=a('local-measurement')
  f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens) VALUES (?,'context',?,?,100)").run(context,source,source)
  const evidence=(originalPrice=price)=>{
    const start=a('foreground-request-start')
    f.db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,source)
    const event=a('raw-event',start),seq=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
    f.db.prepare("INSERT INTO raw_events VALUES (?,?,'assistant/attempt',?)").run(event,seq,'a'.repeat(64))
    f.db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(event,start)
    const prior=f.db.prepare('SELECT groupEvidenceOrdinal FROM foreground_settlements WHERE priceActivityId=? ORDER BY eventActivityId DESC LIMIT 1').get(originalPrice)
    const ordinal=prior===undefined ? 1 : Number(prior.groupEvidenceOrdinal)+1
    const route=Number(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n)+1
    f.db.prepare('INSERT INTO foreground_settlements VALUES (?,1,1,?,0,?,?,?)').run(event,originalPrice,route,ordinal,ordinal)
    const stats=f.db.prepare('SELECT * FROM session_statistics').get()!,tail=f.db.prepare('SELECT * FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(originalPrice)!
    f.db.prepare('INSERT INTO foreground_waiting_history VALUES (?,1,?,0,?,?,?,?)').run(event,originalPrice,stats.compressibleTokens!,stats.unpreparedWaitingTokens!,
      tail.compressibleTokenCalls!,BigInt(tail.unpreparedTokenCalls as bigint)+BigInt(stats.unpreparedWaitingTokens as bigint))
    return event
  }
  const sample=(raw=100,hidden=20)=>transaction(f.db,true,()=>{
    const id=activityId(a('block-measurement'))
    f.db.prepare('INSERT INTO block_measurements VALUES (?,1,?,NULL,?,NULL,NULL,?,0)').run(id,context,raw,hidden)
    const changes=new WaitingChanges(f.db,id);changes.install(1,id,true);changes.save();return id
  })
  return {...f,price,evidence,sample,a}
}

describe('complete raw, protection and seal source transactions',()=>{
  it('rejects a body before the next real start without accepting raw, placeholder block or protection',()=>{
    const f=fixture(),empty=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('')},{surfaceOp:'append'});f.ordinary(empty)
    const end=f.end(),gap=f.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'gap'}]}),{surfaceOp:'append'})
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>f.ordinary(gap)).toThrow('before its successor start')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(gap.seq)).toBeUndefined()
    expect(f.db.prepare('SELECT COUNT(*) n FROM blocks').get()!.n).toBe(1n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM user_inputs').get()!.n).toBe(0n)
    const accepted=captureContext(f.db,{rawEnd:rawCut(end.seq+1),blockNumbers:[blockNumber(1)]})
    expect(accepted.blocks[0]!.sources.raw.map(row=>row.seq)).toEqual([f.startEvent.seq,empty.seq,end.seq])
    // A later start cannot heal the rejected original or skip its immutable raw seq.
    const next=f.session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'})
    expect(()=>f.ordinary(next)).toThrow('continuous original event')
    expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(next.seq)).toBeUndefined()
    expect(f.session.snapshotEvents()[gap.seq]).toBe(gap)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('keeps a legal end-only tail and creates its successor only from a real start after the seal',()=>{
    const f=fixture(),end=f.end()
    const metadata=f.session.append('step/end',{turn:1,step:1});f.ordinary(metadata)
    const before=captureContext(f.db,{rawEnd:rawCut(metadata.seq+1),blockNumbers:[blockNumber(1)]})
    expect(before.openBlock!.block).toMatchObject({blockNumber:1,endTagSeq:end.seq,sealActivityId:null})
    const next=f.session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'})
    expect(()=>f.ordinary(next)).toThrow('complete seal')
    expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(next.seq)).toBeUndefined()
    f.seal(end);f.ordinary(next)
    expect(before.openBlock!.block.startTagSeq).toBe(f.startEvent.seq)
    const after=captureContext(f.db,{rawEnd:rawCut(next.seq+1),blockNumbers:[blockNumber(2)]})
    expect(after.blocks[0]!.sources.raw.map(row=>row.seq)).toEqual([next.seq])
    expect(after.blocks[0]!.block.startTagSeq).toBe(next.seq)
    expect(after.statistics.sealedBlocks).toBe(1);expect(after.volume).toEqual({pendingTokens:0,pendingMeasurements:1})
    expect(f.db.prepare('SELECT eventActivityId FROM user_inputs').all()).toHaveLength(0)
    expect(f.ordinary(next).changed).toBe(false)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('uses exact raw and complete seal facts for replay, rejecting competing content without partial state',()=>{
    const f=fixture(),first=f.ordinary(f.startEvent),count=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(first.changed).toBe(false)
    expect(()=>f.ordinary({...f.startEvent,time:f.startEvent.time+1})).toThrow('Conflicting accepted raw')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(count)
    const end=f.end(),seal=f.seal(end),after=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(f.seal(end)).toEqual({...seal,changed:false})
    expect(()=>f.seal(end,5001)).toThrow('Conflicting complete block seal')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(after)
    expect(f.db.prepare('SELECT sealedBlocks FROM session_statistics').get()!.sealedBlocks).toBe(1n)
    expect(f.db.prepare('SELECT pendingMeasurements FROM preparation_volume').get()!.pendingMeasurements).toBe(1n)
  })

  it('never infers a start from copied marker text, and rejects a tag whose producer identity conflicts',()=>{
    const f=fixture(),copy=f.session.append('user/message',createUserMessage({source:{kind:'user'},content:f.start.content}),{surfaceOp:'append'})
    expect(f.ordinary(copy).acceptance.blockNumber).toBe(1)
    const wrong=f.session.append('user/message',createBlockStart(2,'A'.repeat(43)),{surfaceOp:'append'})
    expect(()=>f.ordinary(wrong)).toThrow('conflicts')
    expect(f.db.prepare('SELECT COUNT(*) n FROM blocks').get()!.n).toBe(1n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM user_inputs').get()!.n).toBe(1n)
    expect(()=>f.ordinary({...copy,seq:copy.seq+20})).toThrow('continuous')
    expect(()=>acceptRaw(f.db,{kind:'ordinary',event:copy,requestHeader:copy} as never)).toThrow('competing settlement sources')
  })

  it('keeps a complete unassociated usage unknown-priced, with real route evidence and both incomplete counts',()=>{
    const f=fixture(),request=f.header()
    const settled=f.assistant([],[{type:'usage',usage:{inputTokens:5,cacheReadTokens:7,cacheWriteTokens:3,outputTokens:11}},{type:'finish',reason:{kind:'stop'}}],request)
    expect(f.db.prepare('SELECT * FROM foreground_settlements').get()).toMatchObject({eventActivityId:BigInt(settled.accepted.acceptance.raw.activityId),hasBillingEvidence:1n,
      priceActivityId:null,tierOrdinal:null,routeEvidenceOrdinal:1n,priceEvidenceOrdinal:null,groupEvidenceOrdinal:null})
    expect(f.db.prepare('SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls,unassociatedSettlements FROM call_accounting_counts').get()).toEqual({calls:1n,openCalls:0n,localIncompleteCalls:1n,providerIncompleteCalls:1n,unassociatedSettlements:1n})
    // The complete real usage remains in DSH original JSON. Missing original price is not
    // repaired using the configured rule; later provider-entry acceptance remains independent.
    expect(settled.event.data.usage??settled.event.data.stream).toBeDefined()
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM quality_usage_totals').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT compressibleTokenCalls FROM foreground_waiting_history').get()!.compressibleTokenCalls).toBe(0n)
    expect(acceptRaw(f.db,{kind:'unassociated-settlement',event:settled.event,requestHeader:request}).changed).toBe(false)
    expect(f.db.prepare('SELECT calls FROM call_accounting_counts').get()!.calls).toBe(1n)
    expect(()=>f.ordinary(settled.event)).toThrow('original source union')
  })

  it('requires the last genuine header and rejects a contradictory actual message route atomically',()=>{
    const f=fixture(),old=f.header(),latest=f.header(),accumulator=new AssistantStreamAccumulator()
    accumulator.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
    const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[]}),stream:[...accumulator.snapshot()]},{surfaceOp:'append'})
    expect(()=>acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:old})).toThrow('actual last')
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(event.seq)).toBeUndefined()
    const bad={...event,data:{...event.data,message:createAssistantMessage({source:{provider:'other',model:'m'},content:[]})}}
    expect(()=>acceptRaw(f.db,{kind:'unassociated-settlement',event:bad,requestHeader:latest})).toThrow('contradicts')
    expect(acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:latest}).changed).toBe(true)
  })

  it.each(['reduced','hidden'] as const)('rejects an actual public %s replacement before any raw/activity/projection acceptance',target=>{
    const f=fixture(),end=f.end(),options={surfaceOp:{op:'replace' as const,startSeq:f.startEvent.seq,endSeq:end.seq},sourceEventSeqs:[f.startEvent.seq,end.seq]}
    const message=buildReplacementCarrier({decisionKey:'raw-decision',ownerSessionId:'raw',choice:{blockNumber:1,hash:'A'.repeat(43),targetRepresentation:target},text:target==='hidden' ? null : 'prepared'})
    const replacement=message.role==='system' ? f.session.append('system/message',{turn:1,step:1,message},options)
      : f.session.append('user/message',message,options)
    const rows=f.db.prepare('SELECT COUNT(*) n FROM raw_events').get()!.n,activities=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    const stats=f.db.prepare('SELECT * FROM session_statistics').get(),volume=f.db.prepare('SELECT * FROM preparation_volume').get(),block=f.db.prepare('SELECT * FROM blocks').get()
    expect(()=>f.ordinary(replacement)).toThrow('authorized receipt')
    expect(f.db.prepare('SELECT COUNT(*) n FROM raw_events').get()!.n).toBe(rows)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
    expect(f.db.prepare('SELECT * FROM session_statistics').get()).toEqual(stats)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual(volume)
    expect(f.db.prepare('SELECT * FROM blocks').get()).toEqual(block)
  })

  it('does not repair a missing promised route while checking an already accepted unassociated source',()=>{
    const f=fixture(),settled=f.assistant()
    f.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM routes')
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>acceptRaw(f.db,{kind:'unassociated-settlement',event:settled.event,requestHeader:settled.request})).toThrow('missing actual route')
    expect(f.db.prepare('SELECT COUNT(*) n FROM routes').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.isTransaction).toBe(false)
  })

  it.each(['missing','wrong-kind'] as const)('treats a %s accepted raw parent as corruption rather than a healthy next-seq rejection',fault=>{
    const f=fixture(),raw=f.ordinary(f.startEvent).acceptance.raw
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(raw.activityId)
    if(fault==='wrong-kind') f.db.prepare("INSERT INTO activities(activityId,kind) VALUES (?,'block-seal')").run(raw.activityId)
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    try {f.ordinary(f.startEvent);expect.unreachable()} catch(cause) {
      expect(cause).toBeInstanceOf(Error)
      expect((cause as Error).name).toBe('Error')
      expect((cause as Error).message).toContain('missing or invalid parent activity')
    }
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.isTransaction).toBe(false)
  })

  it('accepts actual call/result identities, records only covered seal range, and does not open tools from attempt fragments',()=>{
    const f=fixture(),id=ToolCallId('actual-tool'),call=f.assistant([{type:'reasoning',text:'reason'},{type:'tool-call',id,name:'test',arguments:'{}'}])
    const end=f.end();f.seal(end)
    expect(f.db.prepare('SELECT firstProtectedBlock,lastProtectedBlock,resultEventActivityId FROM tool_calls').get()).toEqual({firstProtectedBlock:1n,lastProtectedBlock:1n,resultEventActivityId:null})
    f.ordinary(f.session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'}))
    const result=f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:id,content:[{type:'text',text:'done'}],isError:false})},{surfaceOp:'append'})
    f.ordinary(result)
    expect(f.db.prepare('SELECT firstProtectedBlock,lastProtectedBlock,resultEventActivityId FROM tool_calls').get()).toMatchObject({firstProtectedBlock:1n,lastProtectedBlock:1n})
    const repeat=f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:id,content:[],isError:false})},{surfaceOp:'append'})
    expect(()=>f.ordinary(repeat)).toThrow('already closed')
    expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(repeat.seq)).toBeUndefined()
    expect(call.accepted.acceptance.blockNumber).toBe(1)
    const g=fixture(),header=g.header(),stream=new AssistantStreamAccumulator()
    stream.push({time:1,chunk:{type:'tool-call-delta',index:0,id:ToolCallId('never-executed'),name:'test',argumentsDelta:'{}'}})
    const attempt=g.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
    acceptRaw(g.db,{kind:'unassociated-settlement',event:attempt,requestHeader:header})
    expect(g.db.prepare('SELECT COUNT(*) n FROM tool_calls').get()!.n).toBe(0n)
    expect(g.db.prepare('SELECT 1 FROM block_sources WHERE seq=?').get(attempt.seq)).toBeUndefined()
  })

  it('rolls back history, seal, tool ranges and both scalar updates when the source transaction fails',()=>{
    const f=fixture();f.assistant([{type:'reasoning',text:'reason'},{type:'tool-call',id:ToolCallId('open'),name:'test',arguments:'{}'}])
    const end=f.end(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    f.db.exec("CREATE TRIGGER inject_seal_failure BEFORE UPDATE ON preparation_volume BEGIN SELECT RAISE(ABORT,'controlled volume failure');END")
    expect(()=>f.seal(end)).toThrow('controlled volume failure')
    expect(f.db.isTransaction).toBe(false)
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT sealActivityId,foregroundHistoryMeasurementActivityId FROM blocks').get()).toEqual({sealActivityId:null,foregroundHistoryMeasurementActivityId:null})
    expect(f.db.prepare('SELECT firstProtectedBlock,lastProtectedBlock FROM tool_calls').get()).toEqual({firstProtectedBlock:null,lastProtectedBlock:null})
    expect(f.db.prepare('SELECT sealedBlocks FROM session_statistics').get()!.sealedBlocks).toBe(0n)
    expect(f.db.prepare('SELECT pendingMeasurements FROM preparation_volume').get()!.pendingMeasurements).toBe(0n)
  })

  it('calibrates a late original unprepared interval through every old price group, then exits without retaining old waiting',()=>{
    const f=waitingFixture();f.evidence();f.evidence();const sample=f.sample()
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(80n)
    expect(f.db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(f.price)!.unpreparedTokenCalls).toBe(160n)
    const next=transaction(f.db,true,()=>adoptRoutePrice(f.db,{provider:'p',model:'m'},{fixedCost:1,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.2,missPrice:0.3,outputPrice:0.4}]}))
    expect(f.db.prepare('SELECT unpreparedWaitingTokens,unpreparedTokenCalls FROM foreground_waiting_history WHERE priceActivityId=?').get(next.priceActivityId)).toEqual({unpreparedWaitingTokens:80n,unpreparedTokenCalls:0n})
    f.evidence(next.priceActivityId)
    const exit=transaction(f.db,true,()=>{
      const id=activityId(f.a('raw-event')),seq=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
      f.db.prepare("INSERT INTO raw_events VALUES (?,?,'user/message',?)").run(id,seq,'b'.repeat(64))
      const changes=new WaitingChanges(f.db,id);changes.exit(1);changes.save();return id
    })
    expect(f.db.prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?').get(sample)!.exitActivityId).toBe(BigInt(exit))
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(0n)
    for(const price of [f.price,next.priceActivityId]) expect(f.db.prepare('SELECT unpreparedTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(price)!.unpreparedTokenCalls).toBe(0n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('clamps only the unprepared interval weight and rejects token-times-calls overflow atomically',()=>{
    const zero=waitingFixture();zero.evidence();zero.sample(10,20)
    expect(zero.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(0n)
    const f=waitingFixture();f.evidence();f.evidence()
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>f.sample(Number.MAX_SAFE_INTEGER,0)).toThrow('Domain integer overflow')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT unpreparedMeasurementActivityId FROM blocks WHERE number=1').get()!.unpreparedMeasurementActivityId).toBeNull()
    expect(f.db.prepare('SELECT COUNT(*) n FROM economic_intervals').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(0n)
  })
})
