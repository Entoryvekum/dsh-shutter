import { DatabaseSync } from 'node:sqlite'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { applicationsFixture } from './applications-fixture.js'
import { acceptReplacement,adoptBefore,prepareAcceptReplacement,readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { readAdoptedBeforeSource,readApplicationAfterReference,readHistoricalReceiptAfter } from '../../src/storage/maintenance/application-sources.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { buildReplacementCarrier,readShutterReplacement } from '../../src/source/replacement-carrier.js'
import { SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { DomainCommandRejected,transaction } from '../../src/storage/core/sql-domain.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { readCurrentQuality } from '../../src/storage/accounting/quality-period.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AcceptReplacement, ApplicationSource, ApplicationTarget, AfterReading, DecisionChoice } from '../../src/storage/maintenance/maintenance-types.js'

const fixtures:Awaited<ReturnType<typeof applicationsFixture>>[]=[]
async function fixture(options:Parameters<typeof applicationsFixture>[0]={}) {const f=await applicationsFixture(options);fixtures.push(f);return f}
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) await f.close()})
type Fixture=Awaited<ReturnType<typeof fixture>>
const rows=(db:DatabaseSync)=>Object.fromEntries(SESSION_TABLE_NAMES.map(table=>[table,db.prepare('SELECT * FROM '+table).all()]))
const pending=(f:Fixture,d:AcceptReplacement['decisionActivityId'])=>readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!
function choices(f:Fixture,representation:'reduced'|'minimal'|'hidden'):DecisionChoice[] {
  return f.input.targets.map(target=>({blockNumber:target.blockNumber,hash:String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash),
    targetRepresentation:representation,retentionLevel:representation==='hidden' ? null : 2})) as DecisionChoice[]
}
/** Real SQL authorization/adoption and public Session carrier append. Native token values and
 * prior model responses are controlled counterparts. No checkpoint/driver/worker is claimed. */
function start(f:Fixture,representation:'reduced'|'minimal'|'hidden'='hidden') {
  const d=f.complete(choices(f,representation)).d,before=adoptBefore(f.db,f.reading(d)).acceptance
  return {d,before,source:pending(f,d)}
}
/** The public Session enforces this actual source interval. The domain test selects its known
 * tag/carrier endpoints, not a production replacement-range validator or Native measurement. */
function event(f:Fixture,source:ApplicationSource,target:ApplicationTarget,owner=f.paths.sessionId) {
  const first=target.receipt?.seq??target.original[0]!.seq,last=target.receipt?.seq??target.original.at(-1)!.seq
  const nodes=f.session.surface.nodes,from=nodes.indexOf(SessionSeq(first)),to=nodes.indexOf(SessionSeq(last))
  if(from<0||to<from) throw new Error('Fixture source is not a real public surface interval')
  const sources=nodes.slice(from,to+1),representation=target.choice.targetRepresentation
  const body=representation==='hidden' ? null : readPayloads(f.db,{payloadIds:[representation==='reduced' ? target.summary.reducedPayloadId : target.summary.minimalPayloadId]})[0]!.value
  if(body!==null&&typeof body!=='string') throw new Error('Fixture text source')
  const message=buildReplacementCarrier({decisionKey:source.decisionKey,ownerSessionId:owner,choice:target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'],text:body})
  const op={surfaceOp:{op:'replace' as const,startSeq:sources[0]!,endSeq:sources.at(-1)!},sourceEventSeqs:sources}
  return message.role==='user' ? f.session.append('user/message',message,op) : f.session.append('system/message',{turn:1,step:1,message},op)
}
function after(source:ApplicationSource,event:SessionEvent,inputTokens=80):AfterReading {
  return {beforeMeasurementActivityId:source.before!.measurement.activityId,rawEnd:rawCut(event.seq+1),inputTokens,history:{measurementActivityId:source.before!.measurement.foregroundHistoryMeasurementActivityId}}
}
function input(source:ApplicationSource,target:ApplicationTarget,event:SessionEvent,reading:AfterReading|null=null):AcceptReplacement {
  return {decisionActivityId:source.decisionActivityId,blockNumber:target.choice.blockNumber,event,after:reading}
}

describe('actual replacement receipts and final after domain acceptance',()=>{
  it('detaches exact ingress and rejects malformed after/carrier unions before SQL',async()=>{
    const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),original=input(s.source,target,e,after(s.source,e)),mutable=structuredClone(original) as any
    const fixed=prepareAcceptReplacement(mutable);mutable.after.inputTokens=999;expect(fixed).toEqual(original)
    for(const bad of [{...original,extra:true},{...original,after:undefined},{...original,blockNumber:2},{...original,after:{...original.after,inputTokens:-1}},
      {...original,after:{...original.after,basisActivityId:s.d}},{...original,after:{...original.after,history:{}}}]) expect(()=>prepareAcceptReplacement(bad as AcceptReplacement)).toThrow(TypeError)
  })

  it('accepts partial then a fresh connection补收 final receipt with the same adopted before',async()=>{
    const f=await fixture(),s=start(f),first=s.source.targets[1]!,e=event(f,s.source,first),one=acceptReplacement(f.db,input(s.source,first,e))
    expect(one.changed).toBe(true);expect(one.acceptance.afterMeasurementActivityId).toBeNull()
    expect(pending(f,s.d).targets.map(target=>target.choice.blockNumber)).toEqual([1])
    expect(f.db.prepare('SELECT hiddenBlocks,completedCompressions FROM session_statistics').get()).toEqual({hiddenBlocks:1n,completedCompressions:0n})
    expect(f.db.prepare('SELECT 1 FROM compression_completions').get()).toBeUndefined()
    const partialState=rows(f.db)
    expect(acceptReplacement(f.db,input(s.source,first,e))).toEqual({...one,changed:false})
    expect(transaction(f.db,false,()=>readHistoricalReceiptAfter(f.db,s.d,one.acceptance.raw.activityId))).toBeNull()
    expect(rows(f.db)).toEqual(partialState)
    const second=readPendingApplications(f.db,{decisionActivityId:s.d}).applications[0]!,last=second.targets[0]!,lastEvent=event(f,second,last),command=input(second,last,lastEvent,after(second,lastEvent))
    const reopened=new DatabaseSync(f.paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true})
    try {
      const result=acceptReplacement(reopened,command),id=result.acceptance.afterMeasurementActivityId!
      expect(result.changed).toBe(true);expect(id).toBeGreaterThan(result.acceptance.raw.activityId)
      expect(readPendingApplications(reopened,{decisionActivityId:s.d}).applications).toEqual([])
      const actual=transaction(reopened,false,()=>readApplicationAfterReference(reopened,id))
      expect(transaction(reopened,false,()=>readHistoricalReceiptAfter(reopened,s.d,one.acceptance.raw.activityId))).toBeNull()
      expect(transaction(reopened,false,()=>readHistoricalReceiptAfter(reopened,s.d,result.acceptance.raw.activityId))).toBe(id)
      expect(actual.before.measurement.activityId).toBe(s.before.measurementActivityId)
      expect(actual.measurement).toMatchObject({kind:'after',basisActivityId:result.acceptance.raw.activityId,dependsOnActivityId:result.acceptance.raw.activityId,baselineMeasurementActivityId:id,inputTokens:80})
      expect(reopened.prepare('SELECT controlOverridesJson FROM local_measurements WHERE activityId=?').get(id)).toEqual({controlOverridesJson:null})
      expect(reopened.prepare('SELECT activityId,decisionActivityId,afterMeasurementActivityId FROM compression_completions').get()).toEqual({activityId:BigInt(result.acceptance.raw.activityId),decisionActivityId:BigInt(s.d),afterMeasurementActivityId:BigInt(id)})
      expect(reopened.prepare('SELECT hiddenBlocks,completedCompressions FROM session_statistics').get()).toEqual({hiddenBlocks:2n,completedCompressions:1n})
      expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {reopened.close()}
  })

  it.each(['reduced','minimal','hidden'] as const)('applies %s once with the authorized rating semantics and immutable text',async representation=>{
    const f=await fixture({count:1}),s=start(f,representation),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e)),result=acceptReplacement(f.db,command)
    expect(f.db.prepare('SELECT representation,currentRatingActivityId,expiryActivityId,candidateMeasurementActivityId FROM blocks WHERE number=1').get()).toEqual({representation,currentRatingActivityId:representation==='hidden' ? null : BigInt(result.acceptance.raw.activityId),expiryActivityId:null,candidateMeasurementActivityId:null})
    const rating=f.db.prepare('SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=?').get(result.acceptance.raw.activityId)
    expect(rating).toEqual(representation==='hidden' ? undefined : {retentionLevel:2n,foregroundHistoryMeasurementActivityId:BigInt(s.source.rateAtHistoryMeasurementActivityId)})
    const snapshot=rows(f.db)
    expect(acceptReplacement(f.db,{...command,after:null})).toEqual({...result,changed:false})
    expect(acceptReplacement(f.db,command)).toEqual({...result,changed:false});expect(rows(f.db)).toEqual(snapshot)
    const h=f.db.prepare('SELECT * FROM foreground_history_measurements WHERE activityId=?').get(s.source.before!.measurement.foregroundHistoryMeasurementActivityId)!
    const explicit={dependsOnActivityId:activityId(Number(h.dependsOnActivityId)),reading:{tokens:Number(h.tokens),anchorStartSeq:rawSeq(Number(h.anchorStartSeq)),conversionBoundarySeq:rawCut(Number(h.conversionBoundarySeq)),anchorOffset:Number(h.anchorOffset)}}
    expect(acceptReplacement(f.db,{...command,after:{...command.after!,history:explicit}})).toEqual({...result,changed:false})
    expect(()=>acceptReplacement(f.db,{...command,after:{...command.after!,history:{...explicit,reading:{...explicit.reading,tokens:explicit.reading.tokens+1}}}})).toThrow('history reading')
    expect(rows(f.db)).toEqual(snapshot)
  })

  it('requires last after, forbids partial after and rolls back every rejected shape',async()=>{
    const f=await fixture(),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),snapshot=rows(f.db)
    expect(()=>acceptReplacement(f.db,input(s.source,target,e,after(s.source,e)))).toThrow('nonfinal')
    expect(rows(f.db)).toEqual(snapshot);acceptReplacement(f.db,input(s.source,target,e))
    const rest=pending(f,s.d),last=rest.targets[0]!,lastEvent=event(f,rest,last),before=rows(f.db)
    expect(()=>acceptReplacement(f.db,input(rest,last,lastEvent))).toThrow('requires its complete after')
    expect(()=>acceptReplacement(f.db,input(rest,last,lastEvent,{...after(rest,lastEvent),beforeMeasurementActivityId:s.d}))).toThrow('adopted before')
    expect(()=>acceptReplacement(f.db,input(rest,last,lastEvent,{...after(rest,lastEvent),rawEnd:rawCut(lastEvent.seq)}))).toThrow('actual final raw cut')
    expect(rows(f.db)).toEqual(before)
    acceptReplacement(f.db,input(rest,last,lastEvent,after(rest,lastEvent)))
    expect(()=>acceptReplacement(f.db,input(s.source,target,e,after(s.source,e)))).toThrow('nonfinal receipt')
  })

  it('replays frozen receipt/after without current prices, quality or tail reads after later facts',async()=>{
    const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e)),accepted=acceptReplacement(f.db,command)
    f.user('later original');f.foreground({fixedCost:2,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:3,missPrice:4,outputPrice:5}]})
    const before=rows(f.db),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    expect(acceptReplacement(f.db,{...command,after:null})).toEqual({...accepted,changed:false})
    expect(queries.some(sql=>/INSERT|UPDATE|DELETE|FROM price_|FROM quality_usage_totals|FROM activities ORDER BY activityId DESC LIMIT 1/.test(sql))).toBe(false)
    expect(rows(f.db)).toEqual(before)
    expect(()=>acceptReplacement(f.db,{...command,after:{...command.after!,inputTokens:81}})).toThrow('Conflicting complete final after')
    expect(()=>acceptReplacement(f.db,{...command,event:{...e,time:e.time+1}})).toThrow('different actual replacement')
  })

  it('replays its own old receipt after legitimate later expiry and downgrade using only permanent parents',async()=>{
    const f=await fixture(),s=start(f,'reduced'),commands:AcceptReplacement[]=[]
    for(const target of s.source.targets) {
      const source=pending(f,s.d),e=event(f,source,target),command=input(source,target,e,source.targets.length===1 ? after(source,e) : null)
      acceptReplacement(f.db,command);commands.push(command)
    }
    f.user('later original advances the selected L2 rating to expiry')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}),old=f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=1').get()!.currentRatingActivityId
    const measured=acceptPrecheck(f.db,{context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:300,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:60000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},
      blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'reduced',ratingActivityId:activityId(Number(old)),rawContextTokens:350,reducedContextTokens:300,minimalContextTokens:100,hiddenContextTokens:50,prefixContextTokens:10}]}).acceptance
    const later=f.completeTask(f.task(measured.contextMeasurementActivityId,measured.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})),undefined,true)).d
    const reading=f.reading(later)
    adoptBefore(f.db,{...reading,source:{...reading.source,history:{measurementActivityId:measured.foregroundHistoryMeasurementActivityId}}})
    const source=pending(f,later),target=source.targets[0]!,e=event(f,source,target)
    acceptReplacement(f.db,input(source,target,e,after(source,e)))
    expect(f.db.prepare('SELECT representation FROM blocks WHERE number=1').get()!.representation).toBe('hidden')
    const before=rows(f.db),queries:string[]=[],prepare=f.db.prepare.bind(f.db),spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    expect(acceptReplacement(f.db,commands[0]!)).toMatchObject({changed:false,acceptance:{afterMeasurementActivityId:null}})
    expect(queries.some(sql=>/currentRatingActivityId|expiryActivityId|block\.representation|ORDER BY (pending|authorized)\.blockNumber|FROM blocks AS block LEFT JOIN block_ratings/.test(sql))).toBe(false)
    expect(queries.some(sql=>/INSERT|UPDATE|DELETE|FROM price_|FROM quality_usage_totals/.test(sql))).toBe(false)
    spy.mockRestore();expect(rows(f.db)).toEqual(before)
    const immutable=queries.find(sql=>sql.startsWith('SELECT block.number,block.hash'))!
    const plan=f.db.prepare('EXPLAIN QUERY PLAN '+immutable).all(1).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH block USING INTEGER PRIMARY KEY/);expect(plan).not.toMatch(/SCAN/)
    const historical=queries.find(sql=>sql.startsWith('SELECT 1 FROM authorized_applications AS authorized')&&sql.includes('received.activityId<=?'))!
    expect(historical).toBeDefined()
    const boundary=f.db.prepare('SELECT activityId FROM raw_events WHERE seq=?').get((commands[0]!.event as SessionEvent).seq)!.activityId
    const coveragePlan=f.db.prepare('EXPLAIN QUERY PLAN '+historical).all(s.d,boundary!).map(row=>String(row.detail)).join('\n')
    expect(coveragePlan).toMatch(/SEARCH authorized .*\(decisionActivityId=\?\)/)
    expect(coveragePlan).toMatch(/SEARCH received .*\(decisionActivityId=\? AND blockNumber=\?/);expect(coveragePlan).not.toMatch(/SCAN/)
    // Only an original permanent validation parent is damaged; the new current metadata
    // remains unrelated to replay's immutable source obligation.
    f.db.exec('PRAGMA foreign_keys=OFF')
    const validation=f.db.prepare('SELECT acceptedAtValidationActivityId FROM summary_results WHERE blockNumber=1').get()!.acceptedAtValidationActivityId
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(validation!)
    expect(()=>acceptReplacement(f.db,commands[0]!)).toThrow('complete summary source')
  })

  it('rejects a receipt and its own pending pair coexisting without inspecting unrelated pending targets',async()=>{
    const f=await fixture(),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e)
    acceptReplacement(f.db,command)
    f.db.prepare('INSERT INTO pending_applications VALUES (?,?)').run(s.d,target.choice.blockNumber)
    const before=rows(f.db)
    expect(()=>acceptReplacement(f.db,command)).toThrow('atomic pending outcome')
    expect(rows(f.db)).toEqual(before)
  })

  it('rejects replay of a historically final receipt when its permanent completion is missing',async()=>{
    const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e)),accepted=acceptReplacement(f.db,command)
    expect(accepted.acceptance.afterMeasurementActivityId).not.toBeNull()
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM compression_completions WHERE activityId=?').run(accepted.acceptance.raw.activityId)
    const before=rows(f.db)
    expect(()=>acceptReplacement(f.db,{...command,after:null})).toThrow('final receipt lost its complete after')
    expect(rows(f.db)).toEqual(before)
  })

  it('rejects replay of a partial receipt whose raw acquired a foreground result association',async()=>{
    const f=await fixture(),lost=f.foreground(),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e),accepted=acceptReplacement(f.db,command)
    // This ordinary FK-valid one-fill is legal for an unassociated assistant end, but a
    // Shutter replacement raw can never become that foreground end. No FK is disabled here.
    f.db.prepare('UPDATE activities SET resultOfActivityId=? WHERE activityId=?').run(lost.startActivityId,accepted.acceptance.raw.activityId)
    const before=rows(f.db)
    expect(()=>acceptReplacement(f.db,command)).toThrow('receipt raw has a foreground result association')
    expect(()=>readPendingApplications(f.db,{decisionActivityId:s.d})).toThrow('receipt raw has a foreground result association')
    expect(()=>adoptBefore(f.db,{decisionActivityId:s.d,source:{kind:'existing',measurementActivityId:s.before.measurementActivityId}})).toThrow('receipt raw has a foreground result association')
    expect(rows(f.db)).toEqual(before)
  })

  it.each(['omitted-after','provided-after','pending-query'] as const)('treats a missing promised after as corruption in %s while external absent addresses still reject normally',async path=>{
    const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e)),accepted=acceptReplacement(f.db,command)
    expect(()=>transaction(f.db,false,()=>readApplicationAfterReference(f.db,activityId(accepted.acceptance.afterMeasurementActivityId!+10000)))).toThrow(DomainCommandRejected)
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(accepted.acceptance.afterMeasurementActivityId!)
    const before=rows(f.db),run=path==='pending-query' ? ()=>readPendingApplications(f.db,{decisionActivityId:s.d})
      : ()=>acceptReplacement(f.db,{...command,after:path==='provided-after' ? command.after : null})
    expect(run).toThrow('promised accepted source')
    try {run()} catch(cause) {expect(cause).not.toBeInstanceOf(DomainCommandRejected)}
    expect(rows(f.db)).toEqual(before)
  })

  it('uses the actual surface source after a normal SDK rewrite without changing original membership',async()=>{
    const f=await fixture({count:1}),s=start(f,'minimal'),target=s.source.targets[0]!,old=target.original[1]!.seq
    const rewrite=f.session.append('user/message',createUserMessage({source:JSON.parse('{"kind":"runtime-context"}'),content:[{type:'text',text:'SDK updated body'}]}),
      {surfaceOp:{op:'replace',startSeq:SessionSeq(old),endSeq:SessionSeq(old)},sourceEventSeqs:[SessionSeq(old)]})
    f.ordinary(rewrite)
    const actual=pending(f,s.d),e=event(f,actual,actual.targets[0]!),parsed=readShutterReplacement(e)!
    expect(parsed.sourceEventSeqs).toEqual([target.original[0]!.seq,rewrite.seq,target.original.at(-1)!.seq])
    const result=acceptReplacement(f.db,input(actual,actual.targets[0]!,e,after(actual,e)))
    expect(result.changed).toBe(true)
    expect(f.db.prepare('SELECT seq FROM block_sources WHERE blockNumber=1 ORDER BY seq').all().map(row=>Number(row.seq))).toEqual(target.original.map(ref=>ref.seq))
  })

  it('rolls back raw, receipt, intervals, rating, pending, history, after and quality on a final fault',async()=>{
    const f=await fixture({count:1}),s=start(f,'reduced'),target=s.source.targets[0]!,e=event(f,s.source,target),reading=after(s.source,e)
    const h=f.db.prepare('SELECT dependsOnActivityId FROM foreground_history_measurements WHERE activityId=?').get(s.source.rateAtHistoryMeasurementActivityId)!
    const command=input(s.source,target,e,{...reading,history:{dependsOnActivityId:activityId(Number(h.dependsOnActivityId)),reading:{tokens:12001,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(e.seq),anchorOffset:0}}})
    const before=rows(f.db)
    f.db.exec("CREATE TRIGGER test_final_failure BEFORE INSERT ON compression_completions BEGIN SELECT RAISE(ABORT,'injected final write failure'); END")
    expect(()=>acceptReplacement(f.db,command)).toThrow('injected final write failure')
    expect(rows(f.db)).toEqual(before);expect(f.db.isTransaction).toBe(false)
    f.db.exec('DROP TRIGGER test_final_failure')
    expect(acceptReplacement(f.db,command).changed).toBe(true)
  })

  it('retains original cold controls and ignores old-period provider usage after the new after',async()=>{
    const controls=controlOverrides({reasoningEffort:ReasoningEffortId('high')}),f=await fixture({count:1,controls}),old=f.foreground(),end=f.finish(old),s=start(f),target=s.source.targets[0]!
    const e=event(f,s.source,target),result=acceptReplacement(f.db,input(s.source,target,e,after(s.source,e)))
    const actual=transaction(f.db,false,()=>readApplicationAfterReference(f.db,result.acceptance.afterMeasurementActivityId!))
    const adopted=transaction(f.db,false,()=>readAdoptedBeforeSource(f.db,actual.decisionActivityId))
    expect(adopted).toEqual({...actual.before,controlOverrides:controls});expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual([])
    acceptProviderCallEntry(f.db,{dependsOnActivityId:end.endActivityId,quantities:{uncachedInput:100,cacheRead:0,cacheWrite:0,output:5}})
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual([])
    expect(f.db.prepare('SELECT COUNT(*) n FROM provider_prefixes').get()!.n).toBe(1n)
  })

  it('does not reapprove old authorization after a later hard-exhaustion reading, and retains that first fact',async()=>{
    const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!
    f.ordinary(f.session.append('request/header',{reason:'change',header:{config:{provider:'p',model:'m',reasoningEffort:ReasoningEffortId('high')}}}))
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    const exhausted=acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:896000,controlOverrides:null},history:{measurementActivityId:s.source.before!.measurement.foregroundHistoryMeasurementActivityId},blocks:[]}).acceptance.contextMeasurementActivityId
    const e=event(f,s.source,target),result=acceptReplacement(f.db,input(s.source,target,e,after(s.source,e)))
    const quality=transaction(f.db,false,()=>readCurrentQuality(f.db))
    expect(quality.current!.activityId).toBe(result.acceptance.afterMeasurementActivityId)
    expect(quality.current!.inputTokens).toBe(80);expect(quality.firstExhaustion!.activityId).toBe(exhausted)
  })

  it('replays a retained parent receipt only within the verified inherited exclusive range',async()=>{
    for(const valid of [true,false]) {
      const f=await fixture({count:1}),s=start(f),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e)),accepted=acceptReplacement(f.db,command)
      // Explicit E namespace counterpart: retain actual parent facts/IDs and its already
      // accepted receipt. This does not run constructTarget, DSH seed/lineage or file handoff.
      const metadata=f.db.prepare('SELECT sessionId,meterSignature FROM session_metadata').get()!
      f.db.prepare('DELETE FROM session_metadata').run()
      f.db.prepare('INSERT INTO session_metadata VALUES (?,?,?)').run('current-child',metadata.meterSignature!,metadata.sessionId!)
      f.db.prepare('INSERT INTO inheritance_owners VALUES (?,?)').run(metadata.sessionId!,e.seq+(valid ? 1 : 0))
      const before=rows(f.db)
      if(valid) expect(acceptReplacement(f.db,{...command,after:null})).toEqual({...accepted,changed:false})
      else {
        expect(()=>acceptReplacement(f.db,command)).toThrow('promised accepted source')
        try {acceptReplacement(f.db,command)} catch(cause) {expect(cause).not.toBeInstanceOf(DomainCommandRejected)}
      }
      expect(rows(f.db)).toEqual(before)
    }
  })

  it('rejects a second different real Session replacement for the same authorized pair',async()=>{
    const f=await fixture({count:1}),s=start(f,'minimal'),target=s.source.targets[0]!,e=event(f,s.source,target),first=acceptReplacement(f.db,input(s.source,target,e,after(s.source,e)))
    const message=buildReplacementCarrier({decisionKey:s.source.decisionKey,ownerSessionId:f.paths.sessionId,choice:{...target.choice,targetRepresentation:'minimal'},text:'minimal'})
    if(message.role!=='user') throw new Error('Fixture visible carrier')
    const next=f.session.append('user/message',message,{surfaceOp:{op:'replace',startSeq:e.seq,endSeq:e.seq},sourceEventSeqs:[e.seq]})
    const before=rows(f.db)
    expect(()=>acceptReplacement(f.db,input(s.source,target,next))).toThrow('different actual replacement')
    expect(rows(f.db)).toEqual(before);expect(first.acceptance.raw.seq).toBe(e.seq)
  })

  it('keeps declined model choices without turning them into a permanent application',async()=>{
    const f=await fixture({count:1})
    f.foreground({...f.price,fixedCost:100000})
    const done=f.completeTask(f.task()),d=done.d
    expect(done.result.acceptance.authorizedBlockNumbers).toEqual([])
    expect(f.db.prepare('SELECT targetRepresentation FROM decision_choices WHERE decisionActivityId=?').get(d)!.targetRepresentation).toBe('hidden')
    const hash=String(f.db.prepare('SELECT hash FROM blocks WHERE number=1').get()!.hash),key=String(f.db.prepare('SELECT decisionKey FROM decisions WHERE activityId=?').get(d)!.decisionKey)
    const message=buildReplacementCarrier({decisionKey:key,ownerSessionId:f.paths.sessionId,choice:{blockNumber:1,hash,targetRepresentation:'hidden'},text:null})
    if(message.role!=='system') throw new Error('Fixture hidden carrier')
    const seqs=f.db.prepare('SELECT seq FROM block_sources WHERE blockNumber=1 ORDER BY seq').all().map(row=>SessionSeq(Number(row.seq)))
    const e=f.session.append('system/message',{turn:1,step:1,message},{surfaceOp:{op:'replace',startSeq:seqs[0]!,endSeq:seqs.at(-1)!},sourceEventSeqs:seqs}),before=rows(f.db)
    expect(()=>acceptReplacement(f.db,{decisionActivityId:d,blockNumber:blockNumber(1),event:e,after:null})).toThrow('permanent authorized target')
    expect(rows(f.db)).toEqual(before)
  })

  it('preserves frozen force-unknown H/K instead of recalculating an old authorization during application',async()=>{
    const f=await fixture();f.unassociated()
    const s=start(f),frozen=f.db.prepare('SELECT HStatus,Hkv,KStatus,Kcache FROM decisions WHERE activityId=?').get(s.d)!
    expect(frozen).toMatchObject({HStatus:'unknown',Hkv:null,KStatus:'unknown',Kcache:null})
    for(const target of s.source.targets) {
      const current=pending(f,s.d),e=event(f,current,target),last=current.targets.length===1
      acceptReplacement(f.db,input(current,target,e,last ? after(current,e) : null))
      expect(f.db.prepare('SELECT HStatus,Hkv,KStatus,Kcache FROM decisions WHERE activityId=?').get(s.d)).toEqual(frozen)
    }
  })

  it('fails rather than silently accepting a partial receipt with a missing statistics singleton',async()=>{
    const f=await fixture(),s=start(f)
    // Isolate the statistics check after the waiting member has already exited.
    transaction(f.db,true,()=>{
      const waiting=new WaitingChanges(f.db,s.before.adoptionActivityId)
      waiting.exit(s.source.targets[0]!.choice.blockNumber)
      waiting.save()
    })
    f.db.prepare('DELETE FROM session_statistics').run()
    const target=s.source.targets[0]!,e=event(f,s.source,target),before=rows(f.db)
    expect(()=>acceptReplacement(f.db,input(s.source,target,e))).toThrow('representation statistics')
    expect(rows(f.db)).toEqual(before)
  })

  it('exits only the applied member and preserves the other candidate signed H across a receipt',async()=>{
    const f=await fixture({openTool:true}),measured=f.closeTool('signed'),done=f.completeTask(f.task(measured.contextMeasurementActivityId,measured.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})),undefined,true)),d=done.d
    const call=f.foreground();f.finish(call)
    const reading=f.reading(d)
    adoptBefore(f.db,{...reading,source:{...reading.source,history:{measurementActivityId:measured.foregroundHistoryMeasurementActivityId}}})
    const source=pending(f,d),target=source.targets[0]!,e=event(f,source,target)
    const sample=f.db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=2').get()!.candidateMeasurementActivityId
    const before=f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens
    acceptReplacement(f.db,input(source,target,e))
    expect(before).toBe(0n)
    expect(f.db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(-100n)
    expect(f.db.prepare('SELECT candidateMeasurementActivityId FROM blocks WHERE number=2').get()!.candidateMeasurementActivityId).toBe(sample)
    expect(f.db.prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?').get(sample!)!.exitActivityId).toBeNull()
    const price=f.db.prepare('SELECT priceActivityId FROM foreground_settlements WHERE eventActivityId=(SELECT endActivityId FROM foreground_requests WHERE startActivityId=?)').get(call.startActivityId)!.priceActivityId
    expect(f.db.prepare('SELECT compressibleTokenCalls FROM foreground_waiting_history WHERE priceActivityId=? ORDER BY activityId DESC LIMIT 1').get(price!)!.compressibleTokenCalls).toBe(-100n)
  })

  it('rejects unmatched authorization/key/body/owner and refuses corrupt promised raw or summary parents',async()=>{
    for(const failure of ['unauthorized','key','body','owner','parent','raw','summary'] as const) {
      const f=await fixture({count:1}),s=start(f,'minimal'),target=s.source.targets[0]!,e=event(f,s.source,target),command=input(s.source,target,e,after(s.source,e))
      let changed:any=structuredClone(command)
      if(failure==='unauthorized') changed={...changed,decisionActivityId:activityId(s.d+999)}
      else if(failure==='key') changed.event.data.source.decisionKey='foreign decision key'
      else if(failure==='body') changed.event.data.content[0].text=changed.event.data.content[0].text.replace('\nminimal\n','\nnot-the-accepted-body\n')
      else if(failure==='owner') changed.event.data.source.ownerSessionId='foreign-owner'
      else if(failure==='parent') {f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(target.original[1]!.activityId)}
      else if(failure==='raw') {f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM raw_events WHERE seq=?').run(target.original[1]!.seq)}
      else {f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(target.summary.minimalPayloadId)}
      const before=rows(f.db)
      expect(()=>acceptReplacement(f.db,changed)).toThrow(failure==='body' ? 'immutable summary' : undefined)
      if(failure==='parent'||failure==='raw'||failure==='summary') {
        try {acceptReplacement(f.db,changed)} catch(cause) {expect(cause).not.toBeInstanceOf(DomainCommandRejected)}
      }
      expect(rows(f.db)).toEqual(before)
    }
  })
})
