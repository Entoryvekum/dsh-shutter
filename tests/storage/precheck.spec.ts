import { testSession } from '../test-session.js'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId,ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { controlOverrides } from './control-overrides-fixture.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockEnd, createBlockStart, readBlockTag } from '../../src/source/block-tag.js'
import { canonicalJson,canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { acceptPrecheck, preparePrecheck } from '../../src/storage/maintenance/precheck.js'
import { beginForegroundCall, beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginDecisionTask } from '../../src/storage/maintenance/decision-tasks.js'
import { completeDecision } from '../../src/storage/maintenance/decisions.js'
import { adoptRoutePrice } from '../../src/storage/accounting/prices.js'
import { acceptRaw, insertRaw } from '../../src/storage/core/raw.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { captureContext, readBlock } from '../../src/storage/reads/reads.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AcceptPrecheck, BlockReading } from '../../src/storage/accounting/context-types.js'

const opened:DatabaseSync[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const db of opened.splice(0)) db.close()})
function fixture() {
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});opened.push(db);db.exec(SESSION_SCHEMA_SQL)
  // Enrollment is the fixed prior source; all managed raw/seal/precheck transitions below
  // execute actual domain commands. Numbers are controlled complete-encoding IO results.
  db.exec("INSERT INTO session_metadata VALUES ('precheck','meter',NULL);INSERT INTO activities(kind) VALUES ('enrollment');INSERT INTO enrollments VALUES (1);INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);INSERT INTO preparation_volume VALUES (0,0)")
  transaction(db,true,()=>adoptRoutePrice(db,{provider:'p',model:'m'},{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}))
  const session=testSession(SessionId('precheck')),start=createBlockStart(1,'A'.repeat(43))
  let cut=0
  const ordinary=(event:unknown)=>{const accepted=acceptRaw(db,{kind:'ordinary',event});cut=Math.max(cut,accepted.acceptance.raw.seq+1);return accepted}
  const first=session.append('user/message',start,{surfaceOp:'append'});ordinary(first)
  const body=(user=false)=>{
    const event=user ? session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'real user'}]}),{surfaceOp:'append'})
      : session.append('system/message',{turn:1,step:1,message:createSystemMessage('original body')},{surfaceOp:'append'})
    ordinary(event);cut=event.seq+1;return event
  }
  const seal=(user=false)=>{
    body(user)
    const event=session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'});ordinary(event);cut=event.seq+1
    const sealed=sealBlock(db,{blockNumber:blockNumber(1),endEvent:event,history:{tokens:5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(cut),anchorOffset:0}}).acceptance
    const next=session.append('user/message',createBlockStart(2,'B'.repeat(42)+'A'),{surfaceOp:'append'});ordinary(next);cut=next.seq+1
    return {...sealed,next}
  }
  const input=(blocks:readonly BlockReading[]=[],tokens=5000,inputTokens=100):AcceptPrecheck=>{
    const fixed=captureContext(db,{rawEnd:rawCut(cut),blockNumbers:[]})
    return {context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(cut),anchorOffset:0}},blocks}
  }
  const unprepared=(raw=100,hidden=20):BlockReading=>({blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:raw,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:hidden,prefixContextTokens:30})
  return {db,session,ordinary,first,body,seal,input,unprepared}
}

/** Complete typed counterpart facts isolate background-summary interleaving. They do not
 * bypass precheck, nor claim that a model/summary writer ran in these unit tests. */
function summary(f:ReturnType<typeof fixture>,retention=0,number=1) {
  const {db}=f,a=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  const seal=db.prepare('SELECT sealActivityId,foregroundHistoryMeasurementActivityId FROM blocks WHERE number=?').get(number)!,payload=canonicalJsonHash('prepared '+number)
  db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
  const start=a('summary-batch-start');db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(start,seal.sealActivityId!,start-1,payload.hash)
  db.prepare('INSERT INTO summary_targets VALUES (?,?)').run(start,number)
  const call=a('maintenance-call-start');db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,1,'{}')").run(call,start)
  const end=a('maintenance-call-end',call);db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(end,call)
  db.prepare("INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,'{}')").run(end)
  const validation=a('summary-validation');db.prepare("INSERT INTO summary_validations VALUES (?,?,'{}')").run(validation,end);db.prepare("INSERT INTO summary_validation_targets VALUES (?,?,'accepted',NULL)").run(validation,number)
  const completion=a('summary-batch-end',start);db.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(completion,start)
  db.prepare('INSERT INTO summary_results VALUES (?,?,?,?,?,?)').run(completion,number,payload.hash,payload.hash,payload.hash,validation)
  db.prepare('INSERT INTO block_ratings VALUES (?,?,?,?)').run(completion,number,retention,seal.foregroundHistoryMeasurementActivityId!)
  db.prepare('UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=? WHERE number=?').run(completion,completion,number)
  db.exec('UPDATE session_statistics SET summarizedBlocks=summarizedBlocks+1;UPDATE preparation_volume SET pendingMeasurements=pendingMeasurements-1')
  return activityId(completion)
}

describe('actual precheck readings and current derived source transaction',()=>{
  it('accepts an ordinary context with a real initial quality baseline, and reuses only its exact source/control/history identity',()=>{
    const f=fixture(),input=f.input([],0,150),first=acceptPrecheck(f.db,input),rows=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(first.change?.kind).toBe('local-measurement')
    expect(f.db.prepare('SELECT kind,baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(first.acceptance.contextMeasurementActivityId)).toEqual({kind:'context',baselineMeasurementActivityId:BigInt(first.acceptance.contextMeasurementActivityId)})
    const prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    expect(acceptPrecheck(f.db,input)).toEqual({...first,change:undefined})
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(rows)
    expect(()=>acceptPrecheck(f.db,{...input,context:{...input.context,inputTokens:151}})).toThrow('conflicting complete measurement')
    const changed=acceptPrecheck(f.db,{...input,context:{...input.context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})}})
    expect(changed.acceptance.contextMeasurementActivityId).not.toBe(first.acceptance.contextMeasurementActivityId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
    const actual=queries.find(sql=>sql.includes('reading.controlOverridesJson IS'))!
    const plan=prepare('EXPLAIN QUERY PLAN '+actual).all(input.context.dependsOnActivityId,input.context.basisActivityId,null,first.acceptance.foregroundHistoryMeasurementActivityId,first.acceptance.contextMeasurementActivityId).map(row=>row.detail).join('\n')
    expect(plan).toContain('SEARCH');expect(plan).toContain('local_measurements_context_identity')
  })

  it('installs one unprotected original interval and first volume with the new sample, and never replaces them with later detached readings',()=>{
    const f=fixture();f.seal();const input=f.input([f.unprepared()]),first=acceptPrecheck(f.db,input)
    expect(first.acceptance.intervals).toHaveLength(1)
    const id=first.acceptance.samples[0]!.activityId
    expect(f.db.prepare('SELECT unpreparedMeasurementActivityId,volumeMeasurementActivityId FROM blocks WHERE number=1').get()).toEqual({unpreparedMeasurementActivityId:BigInt(id),volumeMeasurementActivityId:BigInt(id)})
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:80n,pendingMeasurements:0n})
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(80n)
    expect(f.db.prepare('SELECT unpreparedWaitingTokens,unpreparedTokenCalls FROM foreground_waiting_history ORDER BY activityId DESC LIMIT 1').get()).toEqual({unpreparedWaitingTokens:80n,unpreparedTokenCalls:0n})
    expect(acceptPrecheck(f.db,input).change).toBeUndefined()
    const next=acceptPrecheck(f.db,{...input,context:{...input.context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},blocks:[f.unprepared(200,20)]})
    expect(next.acceptance.samples[0]!.activityId).not.toBe(id);expect(next.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT volumeMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=1').get()).toEqual({volumeMeasurementActivityId:BigInt(id),unpreparedMeasurementActivityId:BigInt(id)})
    expect(readBlock(f.db,{number:blockNumber(1)})!.sample).toEqual(next.acceptance.samples[0])
    expect(readBlock(f.db,{number:blockNumber(1)})!.volumeMeasurementActivityId).toBe(id)
  })

  it('reads open/recently closed tools once through their separate bounded paths and does not scan closed history',()=>{
    const f=fixture();f.seal();const statements:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{statements.push(sql);return prepare(sql)})
    acceptPrecheck(f.db,f.input([f.unprepared()]))
    const reads=statements.filter(sql=>sql.includes('UNION ALL')&&sql.includes('FROM tool_calls AS call'))
    expect(reads).toHaveLength(1)
    const plan=prepare('EXPLAIN QUERY PLAN '+reads[0]!).all(0).map(row=>row.detail).join('\n')
    expect(plan).toContain('tool_calls_open')
    expect(plan).toMatch(/SEARCH call USING INDEX tool_calls_results \(resultEventActivityId>\?\)/)
    expect(plan).not.toMatch(/SCAN call(?:\n|$)/)
  })

  it('includes protected signed volume, preserves the first sample, and requires a new legitimate check after protection clears',()=>{
    const f=fixture();f.seal(true);const old=f.input([f.unprepared(10,30)]),accepted=acceptPrecheck(f.db,old)
    expect(accepted.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:-20n,pendingMeasurements:0n})
    f.body(true)
    expect(acceptPrecheck(f.db,old).acceptance.intervals).toEqual([])
    const fresh=acceptPrecheck(f.db,f.input([f.unprepared(10,30)]))
    expect(fresh.acceptance.intervals).toHaveLength(1)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:-20n,pendingMeasurements:0n})
    expect(f.db.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(0n)
    expect(f.db.prepare('SELECT volumeMeasurementActivityId FROM blocks WHERE number=1').get()!.volumeMeasurementActivityId).toBe(BigInt(accepted.acceptance.samples[0]!.activityId))
  })

  it('keeps the old interval ineligible when a real reasoning tool closes in (b,k], without any latest-user protection',()=>{
    const f=fixture(),id=ToolCallId('spanning-tool'),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
    const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'reasoning',text:'reasoning'},{type:'tool-call',id,name:'test',arguments:'{}'}]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
    acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header});f.seal()
    const old=f.input([f.unprepared()])
    const result=f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:id,content:[{type:'text',text:'done'}],isError:false})},{surfaceOp:'append'})
    const closed=f.ordinary(result).acceptance.raw.activityId
    expect(closed).toBeGreaterThan(old.context.basisActivityId)
    expect(f.db.prepare('SELECT COUNT(*) n FROM user_inputs').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT firstProtectedBlock,lastProtectedBlock,resultEventActivityId FROM tool_calls').get()).toEqual({firstProtectedBlock:1n,lastProtectedBlock:1n,resultEventActivityId:BigInt(closed)})
    const late=acceptPrecheck(f.db,old)
    expect(late.acceptance.samples).toHaveLength(1);expect(late.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT unpreparedMeasurementActivityId FROM blocks WHERE number=1').get()!.unpreparedMeasurementActivityId).toBeNull()
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:80n,pendingMeasurements:0n})
    expect(acceptPrecheck(f.db,old).acceptance.intervals).toEqual([])
    const fresh=acceptPrecheck(f.db,f.input([f.unprepared()]))
    expect(fresh.acceptance.intervals).toHaveLength(1)
    expect(fresh.acceptance.samples[0]!.activityId).not.toBe(late.acceptance.samples[0]!.activityId)
  })

  it('releases two overlapping cross-block tools independently and installs only fresh candidates after the last close',()=>{
    const f=fixture(),ids=[ToolCallId('a'),ToolCallId('b')],header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'tool-calls'}}})
    const event=f.session.append('assistant/message',{turn:1,step:1,message:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'reasoning',text:'both calls remain live'},...ids.map(id=>({type:'tool-call' as const,id,name:'test',arguments:'{}'}))]}),stream:[...stream.snapshot()]},{surfaceOp:'append'})
    acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header})
    const first=f.seal(),end=f.session.append('user/message',createBlockEnd(readBlockTag(first.next.data)!),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
    const next=f.session.append('user/message',createBlockStart(3,'C'.repeat(42)+'A'),{surfaceOp:'append'});f.ordinary(next)
    const ratings=[summary(f,0,1),summary(f,0,2)],readings=ratings.map((ratingActivityId,index)=>({...f.unprepared(),blockNumber:blockNumber(index+1),ratingActivityId,reducedContextTokens:60,minimalContextTokens:30}))
    expect(f.db.prepare('SELECT toolCallId,firstProtectedBlock,lastProtectedBlock FROM tool_calls ORDER BY toolCallId').all()).toEqual(ids.map(toolCallId=>({toolCallId,firstProtectedBlock:1n,lastProtectedBlock:2n})))
    const oldInput=f.input(readings,10000),old=acceptPrecheck(f.db,oldInput)
    expect(old.acceptance.intervals).toEqual([])
    const state=()=>[1,2].map(number=>readBlock(f.db,{number:blockNumber(number)})!)
    expect(state().map(block=>block.protection.openToolCallIds)).toEqual([ids,ids])
    const close=(callId:ReturnType<typeof ToolCallId>)=>f.ordinary(f.session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId,content:[{type:'text',text:'done'}],isError:false})},{surfaceOp:'append'}))
    close(ids[0]!)
    expect(state().map(block=>block.protection.openToolCallIds)).toEqual([[ids[1]],[ids[1]]])
    expect(acceptPrecheck(f.db,f.input(readings,10000)).acceptance.intervals).toEqual([])
    expect(state().map(block=>block.candidateMeasurementActivityId)).toEqual([null,null])
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(0n)
    close(ids[1]!)
    expect(state().map(block=>block.protection.openToolCallIds)).toEqual([[],[]])
    // Actual raw closes do not retroactively install an old protected sample or its waiting.
    expect(acceptPrecheck(f.db,oldInput).acceptance.samples.map(sample=>sample.activityId)).toEqual(old.acceptance.samples.map(sample=>sample.activityId))
    expect(state().map(block=>block.candidateMeasurementActivityId)).toEqual([null,null])
    const fresh=acceptPrecheck(f.db,f.input(readings,10000))
    expect(fresh.acceptance.intervals.map(interval=>interval.sample.blockNumber)).toEqual([1,2])
    expect(state().map(block=>block.candidateMeasurementActivityId)).toEqual(fresh.acceptance.samples.map(sample=>sample.activityId))
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(80n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM user_inputs').get()!.n).toBe(0n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('saves a late old unknown measurement without restoring unknown waiting or preparation volume after complete summary',()=>{
    const f=fixture();f.seal();const old=f.input([f.unprepared()]);summary(f)
    const result=acceptPrecheck(f.db,old)
    expect(result.acceptance.samples).toHaveLength(1);expect(result.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:0n,pendingMeasurements:0n})
    expect(f.db.prepare('SELECT volumeMeasurementActivityId,unpreparedMeasurementActivityId FROM blocks WHERE number=1').get()).toEqual({volumeMeasurementActivityId:null,unpreparedMeasurementActivityId:null})
    expect(()=>acceptPrecheck(f.db,f.input([f.unprepared()]))).toThrow('summary already known')
  })

  it('uses late initial raw L0 as a legal new complete hypothesis, expires it once, and preserves a negative candidate difference',()=>{
    const f=fixture();f.seal();const old=f.input(),rating=summary(f)
    const prepared={...f.unprepared(),ratingActivityId:rating,reducedContextTokens:120,minimalContextTokens:30}
    const result=acceptPrecheck(f.db,{...old,blocks:[prepared]})
    expect(rating).toBeGreaterThan(old.context.basisActivityId)
    expect(result.acceptance.intervals).toHaveLength(1)
    expect(f.db.prepare('SELECT retentionLevel FROM block_ratings').get()!.retentionLevel).toBe(0n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM block_expiries').get()!.n).toBe(1n)
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(-20n)
    expect(readBlock(f.db,{number:blockNumber(1)})!.sample).toMatchObject({sourceRepresentation:'raw',ratingActivityId:rating})
    acceptPrecheck(f.db,{...old,blocks:[prepared]})
    expect(f.db.prepare('SELECT COUNT(*) n FROM block_expiries').get()!.n).toBe(1n)
  })

  it('calibrates positive and negative original samples to late k across original prices, and an exact single-member exit preserves the other H',()=>{
    const f=fixture(),{db}=f,one=f.seal();f.body()
    const end=f.session.append('user/message',createBlockEnd(readBlockTag(one.next.data)!),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
    const third=f.session.append('user/message',createBlockStart(3,'C'.repeat(42)+'A'),{surfaceOp:'append'});f.ordinary(third)
    const firstRating=summary(f),secondRating=summary(f,0,2),fixed=captureContext(db,{rawEnd:rawCut(third.seq+1),blockNumbers:[]})
    const input:AcceptPrecheck={context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,controlOverrides:null,inputTokens:200},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(third.seq+1),anchorOffset:0}},blocks:[]}
    const original=acceptPrecheck(db,input).acceptance,a=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
    // These exact classified-end counterpart facts isolate precheck's ordinal arithmetic.
    // Full finish/billing/receipt entry integration remains the dedicated source-writer batch.
    const settle=(hit:number)=>{
      const start=beginForegroundCall(db,{route:{provider:'p',model:'m'},price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:hit,missPrice:hit+0.1,outputPrice:0.3}]},
        inputBasisActivityId:fixed.basisActivityId,generationOptions:{},inputOverride:null,actualInputTokens:200,
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
      const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
      transaction(db,true,()=>{
        const raw=insertRaw(db,prepareEvent(event),start.startActivityId).raw
        db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(raw.activityId,start.startActivityId)
        const prior=db.prepare('SELECT priceEvidenceOrdinal FROM foreground_settlements WHERE priceActivityId=? ORDER BY eventActivityId DESC LIMIT 1').get(start.originalPriceActivityId)
        const ordinal=prior===undefined ? 1 : Number(prior.priceEvidenceOrdinal)+1,route=Number(db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n)+1
        db.prepare('INSERT INTO foreground_settlements VALUES (?,?,1,?,0,?,?,?)').run(raw.activityId,start.routeId,start.originalPriceActivityId,route,ordinal,ordinal)
        const tail=db.prepare('SELECT * FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(start.originalPriceActivityId)!,stats=db.prepare('SELECT * FROM session_statistics').get()!
        db.prepare('INSERT INTO foreground_waiting_history VALUES (?,?,?,0,?,?,?,?)').run(raw.activityId,start.routeId,start.originalPriceActivityId,stats.compressibleTokens!,stats.unpreparedWaitingTokens!,
          BigInt(tail.compressibleTokenCalls as bigint)+BigInt(stats.compressibleTokens as bigint),BigInt(tail.unpreparedTokenCalls as bigint)+BigInt(stats.unpreparedWaitingTokens as bigint))
        db.prepare("UPDATE call_accounting_counts SET openCalls=openCalls-1 WHERE routeId=? AND purpose='foreground'").run(start.routeId)
        for(const calculator of ['local','provider']) db.prepare('INSERT INTO pending_call_calculations VALUES (?,?)').run(start.startActivityId,calculator)
      })
      return start.originalPriceActivityId
    }
    const firstPrice=settle(0.1);settle(0.1);const secondPrice=settle(0.2)
    const positive={...f.unprepared(),ratingActivityId:firstRating,reducedContextTokens:40,minimalContextTokens:30}
    const negative={...f.unprepared(),blockNumber:blockNumber(2),ratingActivityId:secondRating,reducedContextTokens:120,minimalContextTokens:30}
    const late=acceptPrecheck(db,{...input,blocks:[positive,negative]}).acceptance
    expect(late.samples.every(sample=>sample.activityId>input.context.basisActivityId)).toBe(true)
    expect(late.intervals).toHaveLength(2)
    const p=(price:number)=>db.prepare('SELECT compressibleTokens,compressibleTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(price)
    expect(p(firstPrice)).toEqual({compressibleTokens:40n,compressibleTokenCalls:80n})
    expect(p(secondPrice)).toEqual({compressibleTokens:40n,compressibleTokenCalls:40n})
    settle(0.2)
    // A complete typed renewal counterpart is a genuine lifecycle exit source. It changes
    // only block 2; the shared exit contract is also used by actual protection/receipt writers.
    transaction(db,true,()=>{
      const task=a('decision-task-start');db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,0)').run(task,original.contextMeasurementActivityId,original.foregroundHistoryMeasurementActivityId)
      db.prepare('INSERT INTO decision_task_targets VALUES (?,2,?)').run(task,late.samples[1]!.activityId)
      // The task's actual response counterpart is accepted before the complete choice.
      // This stays an isolated acceptance fixture, without a model or decision writer claim.
      const call=a('maintenance-call-start');db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,1,'{}')").run(call,task)
      const end=a('maintenance-call-end',call);db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(end,call)
      db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson,assembledResponseJson) VALUES (?,?,?)').run(end,'{"finish":{"kind":"stop"}}',canonicalJsonHash([{type:'text',text:JSON.stringify({choices:[{blockNumber:2,representation:'raw',retentionLevel:4}]})}]).json)
      const decision=a('decision',task);db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision,task)
      db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule) VALUES (?,?,0.1,'not-applicable','not-applicable','not-applicable','not-applicable','not-applicable',?)").run(decision,canonicalJson(['precheck',task]),canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']))
      db.prepare("INSERT INTO decision_choices VALUES (?,2,'raw',4)").run(decision)
      const changes=new WaitingChanges(db,activityId(decision));changes.exit(2);changes.save()
      db.prepare('INSERT INTO block_ratings VALUES (?,2,4,?)').run(decision,original.foregroundHistoryMeasurementActivityId)
      db.prepare('UPDATE blocks SET currentRatingActivityId=?,expiryActivityId=NULL WHERE number=2').run(decision)
    })
    expect(p(firstPrice)).toEqual({compressibleTokens:60n,compressibleTokenCalls:120n})
    expect(p(secondPrice)).toEqual({compressibleTokens:60n,compressibleTokenCalls:120n})
    expect(db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=1').get()!.candidateMeasurementActivityId).toBe(BigInt(late.samples[0]!.activityId))
    expect(db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=2').get()!.candidateMeasurementActivityId).toBeNull()
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('retains a completed old-rating sample after a real renewal without reviving its candidate or replacing current rating', () => {
    const f=fixture();f.seal();const rating=summary(f,0)
    const prepared={...f.unprepared(),ratingActivityId:rating,reducedContextTokens:60,minimalContextTokens:30}
    const first=acceptPrecheck(f.db,f.input([prepared],12000)).acceptance
    const held=f.input([prepared],12000)
    const task=beginDecisionTask(f.db,{contextMeasurementActivityId:first.contextMeasurementActivityId,
      schedulingRoute:{provider:'p',model:'m'},force:false,
      targets:[{blockNumber:blockNumber(1),measurementActivityId:first.samples[0]!.activityId}]})
    const call=beginMaintenanceCall(f.db,{taskStartActivityId:task.taskStartActivityId,
      route:{provider:'p',model:'m'},price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},
      generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'real renewal'}],
      cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,
      response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'renew'}],replayMessage:null,retainedToolCalls:null}}).acceptance
    const renewal=completeDecision(f.db,{taskStartActivityId:task.taskStartActivityId,callEndActivityId:end.endActivityId,
      choices:[{blockNumber:blockNumber(1),hash:'A'.repeat(43),targetRepresentation:'raw',retentionLevel:1}],
      lowerTolerance:0.1,plan:null,economics:null}).acceptance
    const late=acceptPrecheck(f.db,held)
    expect(late.acceptance.samples).toHaveLength(1)
    expect(late.acceptance.samples[0]!.ratingActivityId).toBe(rating)
    expect(late.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT currentRatingActivityId,candidateMeasurementActivityId,expiryActivityId FROM blocks WHERE number=1').get())
      .toEqual({currentRatingActivityId:BigInt(renewal.decisionActivityId),candidateMeasurementActivityId:null,expiryActivityId:null})
    expect(f.db.prepare('SELECT COUNT(*) n FROM economic_intervals WHERE measurementActivityId=?').get(late.acceptance.samples[0]!.activityId)!.n).toBe(0n)
    expect(acceptPrecheck(f.db,held)).toEqual({...late,change:undefined})
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each([[0,0],[1,4000],[2,32000],[3,128000],[4,384000]] as const)('expires L%i at age %i from its original rating history, once, without revoking it after a lower clock', (level,lifetime)=>{
    const f=fixture();f.seal();let rating=summary(f,0),ratedAt=5000
    if(level!==0) {
      // Real all-renewal completion changes the rating clock to 12000, independently of
      // the seal's original 5000. L0 remains exclusively the initial raw summary rating.
      const measured=acceptPrecheck(f.db,f.input([{...f.unprepared(),ratingActivityId:rating,reducedContextTokens:60,minimalContextTokens:30}],12000)).acceptance
      const task=beginDecisionTask(f.db,{contextMeasurementActivityId:measured.contextMeasurementActivityId,schedulingRoute:{provider:'p',model:'m'},force:false,targets:[{blockNumber:blockNumber(1),measurementActivityId:measured.samples[0]!.activityId}]})
      const call=beginMaintenanceCall(f.db,{taskStartActivityId:task.taskStartActivityId,route:{provider:'p',model:'m'},price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual renewal response input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'renew the raw block'}],replayMessage:null,retainedToolCalls:null}}).acceptance
      rating=completeDecision(f.db,{taskStartActivityId:task.taskStartActivityId,callEndActivityId:end.endActivityId,choices:[{blockNumber:blockNumber(1),hash:'A'.repeat(43),targetRepresentation:'raw',retentionLevel:level}],lowerTolerance:0.1,plan:null,economics:null}).acceptance.decisionActivityId
      ratedAt=12000
      expect(f.db.prepare('SELECT foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=? AND blockNumber=1').get(rating)!.foregroundHistoryMeasurementActivityId).toBe(BigInt(measured.foregroundHistoryMeasurementActivityId))
      expect(f.db.prepare('SELECT clock.tokens FROM blocks AS block JOIN foreground_history_measurements AS clock ON clock.activityId=block.foregroundHistoryMeasurementActivityId WHERE block.number=1').get()!.tokens).toBe(5000n)
    }
    const prepared={...f.unprepared(),ratingActivityId:rating,reducedContextTokens:60,minimalContextTokens:30}
    f.body();const old=f.input([prepared],ratedAt+lifetime-1),first=acceptPrecheck(f.db,old)
    expect(first.acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT expiryActivityId FROM blocks WHERE number=1').get()!.expiryActivityId).toBeNull()
    f.body();const current=acceptPrecheck(f.db,f.input([prepared],ratedAt+lifetime))
    expect(current.acceptance.intervals).toHaveLength(1)
    const expiry=f.db.prepare('SELECT expiryActivityId FROM blocks WHERE number=1').get()!.expiryActivityId
    expect(expiry).not.toBeNull()
    expect(f.db.prepare('SELECT ratingActivityId,foregroundHistoryMeasurementActivityId FROM block_expiries WHERE activityId=?').get(expiry!)).toEqual({ratingActivityId:BigInt(rating),foregroundHistoryMeasurementActivityId:BigInt(current.acceptance.foregroundHistoryMeasurementActivityId)})
    expect(acceptPrecheck(f.db,old).acceptance.intervals).toEqual([])
    f.body();expect(acceptPrecheck(f.db,f.input([prepared],ratedAt+lifetime-2)).acceptance.intervals).toEqual([])
    expect(f.db.prepare('SELECT expiryActivityId FROM blocks WHERE number=1').get()!.expiryActivityId).toBe(expiry)
    expect(f.db.prepare('SELECT COUNT(*) n FROM block_expiries WHERE ratingActivityId=?').get(rating)!.n).toBe(1n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('retains the actual first adopted exhaustion fact when a newer real context becomes smaller',()=>{
    const f=fixture(),first=acceptPrecheck(f.db,f.input([],0,896000))
    f.body();const later=acceptPrecheck(f.db,f.input([],20,500000))
    const current=f.db.prepare('SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL ORDER BY basisActivityId DESC,dependsOnActivityId DESC,activityId DESC LIMIT 1').get()!
    expect(current.activityId).toBe(BigInt(later.acceptance.contextMeasurementActivityId))
    expect(f.db.prepare('SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL AND inputTokens>=896000 ORDER BY activityId LIMIT 1').get()!.activityId).toBe(BigInt(first.acceptance.contextMeasurementActivityId))
    const detail=f.db.prepare('EXPLAIN QUERY PLAN SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL AND inputTokens>=896000 ORDER BY activityId LIMIT 1').all().map(row=>row.detail).join('\n')
    expect(detail).toContain('local_measurements_quality_exhausted')
  })

  it('requires a reused history FK to cover newer original content and refuses broken adopted baseline provenance',()=>{
    const f=fixture(),first=acceptPrecheck(f.db,f.input([],0))
    f.body()
    const next=f.input()
    expect(()=>acceptPrecheck(f.db,{...next,history:{measurementActivityId:first.acceptance.foregroundHistoryMeasurementActivityId}})).toThrow('does not cover the newer original content')
    // A surviving adopted child proves that its original baseline was promised; it cannot
    // be interpreted as initial quality absence or repaired with the current reading.
    const id=Number(f.db.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run().lastInsertRowid)
    f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)")
      .run(id,next.context.dependsOnActivityId,next.context.basisActivityId,first.acceptance.foregroundHistoryMeasurementActivityId,first.acceptance.contextMeasurementActivityId)
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(first.acceptance.contextMeasurementActivityId)
    expect(()=>acceptPrecheck(f.db,next)).toThrow('Missing or invalid actual quality baseline source')
  })

  it.each(['raw','sample'] as const)('fails a missing accepted %s parent during exact reuse instead of returning a healthy old identity',kind=>{
    const f=fixture();f.seal();const input=f.input([f.unprepared()]),accepted=acceptPrecheck(f.db,input)
    const id=kind==='raw' ? input.context.dependsOnActivityId : accepted.acceptance.samples[0]!.activityId
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
    const rows=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>acceptPrecheck(f.db,input)).toThrow(kind==='raw' ? 'Fixed precheck raw has a missing or invalid parent' : 'Block sample reuse has a missing or invalid actual activity')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(rows)
    expect(f.db.isTransaction).toBe(false)
  })

  it('initializes quality unresolved only for genuine unassociated settlements after the original baseline source',()=>{
    const f=fixture(),old=f.input([],0),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}})
    f.ordinary(header)
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:5,outputTokens:2,cacheReadTokens:1,cacheWriteTokens:0}}})
    const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
    acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header})
    expect(f.db.prepare('SELECT COUNT(*) n FROM quality_usage_totals').get()!.n).toBe(0n)
    acceptPrecheck(f.db,old)
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').get()).toEqual({priceActivityId:null,tierOrdinal:null,uncachedInput:0n,cacheRead:0n,cacheWrite:0n,output:0n,unresolvedCalls:1n})
  })

  it('rejects source/XOR/duplicate errors and rolls back every actual measurement and scalar on an injected sample failure',()=>{
    const f=fixture();f.seal();const input=f.input([f.unprepared()])
    expect(()=>preparePrecheck({...input,history:{...input.history,measurementActivityId:activityId(1)}} as AcceptPrecheck)).toThrow('exactly one')
    expect(()=>preparePrecheck({...input,blocks:[...input.blocks,...input.blocks]})).toThrow('repeats')
    expect(()=>preparePrecheck({...input,blocks:[{...f.unprepared(),activityId:9999} as BlockReading]})).toThrow('exact block reading shape')
    expect(()=>preparePrecheck({...input,context:{...input.context,controlOverrides:{reasoningEffort:'high'}}} as unknown as AcceptPrecheck)).toThrow('current JSON text')
    expect(()=>preparePrecheck({...input,context:{...input.context,controlOverrides:'{"set":{"effort":"high"},"omit":[]}'}})).toThrow('Unexpected or missing request-control fields')
    expect(()=>acceptPrecheck(f.db,{...input,context:{...input.context,dependsOnActivityId:activityId(1)}})).toThrow('fixed raw source')
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    f.db.exec("CREATE TRIGGER sample_failure BEFORE INSERT ON block_measurements BEGIN SELECT RAISE(ABORT,'controlled sample failure');END")
    expect(()=>acceptPrecheck(f.db,input)).toThrow('controlled sample failure')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:0n,pendingMeasurements:1n})
    expect(f.db.prepare('SELECT COUNT(*) n FROM economic_intervals').get()!.n).toBe(0n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})
