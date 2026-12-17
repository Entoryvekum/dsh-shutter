import { afterEach,describe,expect,it,vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { completeDecision } from '../../src/storage/maintenance/decisions.js'
import { readPrecheckTargets } from '../../src/storage/maintenance/precheck-targets.js'
import { adoptBefore,prepareAdoptBefore,prepareReadPendingApplications,readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { DomainCommandRejected } from '../../src/storage/core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AdoptBefore, ReadPendingApplications } from '../../src/storage/maintenance/maintenance-types.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { createBlockStart,createBlockEnd,readBlockTag } from '../../src/source/block-tag.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { ReasoningEffortId,createSystemMessage } from '@deepseek-ai/dsh-llm'

const fixtures:Awaited<ReturnType<typeof applicationsFixture>>[]=[]
async function fixture(options:Parameters<typeof applicationsFixture>[0]={}) {const f=await applicationsFixture(options);fixtures.push(f);return f}
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) await f.close()})
const count=(f:Awaited<ReturnType<typeof fixture>>)=>f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n

describe('permanent pending sources and actual before adoption',()=>{
  it('detaches exact pending/adoption ingress and rejects invalid unions/controls before SQL',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d),mutable=structuredClone(input) as any,fixed=prepareAdoptBefore(mutable)
    mutable.source.context.inputTokens=999;expect(fixed).toEqual(input)
    expect(prepareReadPendingApplications({decisionActivityId:null})).toEqual({decisionActivityId:null})
    for(const bad of [{},{decisionActivityId:0},{decisionActivityId:null,extra:true}]) expect(()=>prepareReadPendingApplications(bad as ReadPendingApplications)).toThrow(TypeError)
    for(const bad of [{...input,extra:true},{...input,source:{kind:'existing',measurementActivityId:0}},{...input,source:{kind:'reading'}},
      {...input,source:{kind:'existing',measurementActivityId:d,context:{}}},{...input,source:{kind:'reading',context:{...input.source,...{controlOverrides:{tools:[]}}},history:{}}}]) expect(()=>prepareAdoptBefore(bad as AdoptBefore)).toThrow(TypeError)
  })

  it('reads current pending from real completeDecision without changing sources or publishing before early',async()=>{
    const f=await fixture(),{d,result,source}=f.complete(),before=count(f),pending=readPendingApplications(f.db,{decisionActivityId:null})
    expect(result.acceptance.authorizedBlockNumbers).toEqual([1,2]);expect(count(f)).toBe(before)
    expect(pending.applications).toHaveLength(1)
    expect(pending.applications[0]).toMatchObject({decisionActivityId:d,decisionKey:JSON.stringify(['decision-source',source.task.taskStartActivityId]),taskStartActivityId:source.task.taskStartActivityId,
      rateAtHistoryMeasurementActivityId:source.task.foregroundHistoryMeasurementActivityId,before:null})
    expect(pending.applications[0]!.targets.map(target=>target.choice.blockNumber)).toEqual([1,2])
    for(const target of pending.applications[0]!.targets) {
      expect(target.originalSample).toEqual(source.task.targets.find(item=>item.choice.blockNumber===target.choice.blockNumber)!.interval.sample)
      expect(target.receipt).toBeNull();expect(target.original.map(ref=>ref.seq)).toHaveLength(3)
      expect(target.summary.completionActivityId).toBe(f.accepted.samples[0]!.ratingActivityId)
    }
    expect(readPendingApplications(f.db,{decisionActivityId:d})).toEqual(pending)
    expect(()=>readPendingApplications(f.db,{decisionActivityId:activityId(d+1000)})).toThrow(DomainCommandRejected)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('creates separate context m and adoption a with d<m<a in one transaction, retaining actual controls/history',async()=>{
    const controls=controlOverrides({reasoningEffort:ReasoningEffortId('high')}),f=await fixture({controls}),d=f.complete().d,input=f.reading(d),before=count(f),result=adoptBefore(f.db,input),m=result.acceptance.measurementActivityId,a=result.acceptance.adoptionActivityId
    expect(result.changed).toBe(true);expect(d).toBeLessThan(m);expect(m).toBeLessThan(a);expect(count(f)).toBe((before as bigint)+2n)
    expect(f.db.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(a)).toEqual({kind:'before-adoption',resultOfActivityId:null})
    expect(f.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(d)).toEqual({beforeMeasurementActivityId:BigInt(m),beforeAdoptionActivityId:BigInt(a)})
    const source=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.before!
    expect(source.controlOverrides).toEqual(controls);expect(source.measurement).toMatchObject({activityId:m,kind:'context',inputTokens:299,foregroundHistoryMeasurementActivityId:f.accepted.foregroundHistoryMeasurementActivityId})
    expect(adoptBefore(f.db,input)).toEqual({acceptance:result.acceptance,changed:false});expect(count(f)).toBe((before as bigint)+2n)
  })

  it('adopts an already accepted post-d ordinary context and allocates only its distinct adoption',async()=>{
    const f=await fixture(),d=f.complete().d,reading=f.reading(d)
    if(reading.source.kind!=='reading') throw new Error('fixture reading')
    const measured=acceptPrecheck(f.db,{context:reading.source.context,history:reading.source.history,blocks:[]}).acceptance,m=measured.contextMeasurementActivityId,before=count(f)
    const result=adoptBefore(f.db,{decisionActivityId:d,source:{kind:'existing',measurementActivityId:m}})
    expect(result.acceptance.measurementActivityId).toBe(m);expect(result.acceptance.adoptionActivityId).toBeGreaterThan(m);expect(count(f)).toBe((before as bigint)+1n)
    expect(adoptBefore(f.db,reading)).toEqual({acceptance:result.acceptance,changed:false})
  })

  it('rejects task context and a later accepted old-basis m, without making adoption/history facts',async()=>{
    const f=await fixture(),{d,source}=f.complete(),before=count(f)
    expect(()=>adoptBefore(f.db,{decisionActivityId:d,source:{kind:'existing',measurementActivityId:source.task.context.activityId}})).toThrow('post-authorization')
    const late=acceptPrecheck(f.db,{context:{...f.source.context,inputTokens:311,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:f.source.history,blocks:[]}).acceptance.contextMeasurementActivityId
    expect(late).toBeGreaterThan(d)
    expect(()=>adoptBefore(f.db,{decisionActivityId:d,source:{kind:'existing',measurementActivityId:late}})).toThrow('post-authorization')
    const old=f.reading(d);if(old.source.kind!=='reading') throw new Error('fixture reading')
    expect(()=>adoptBefore(f.db,{...old,source:{...old.source,context:{...old.source.context,basisActivityId:activityBasis(d-1)}}})).toThrow('post-authorization')
    expect(f.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(d)).toEqual({beforeMeasurementActivityId:null,beforeAdoptionActivityId:null})
    expect(count(f)).toBe((before as bigint)+1n)
  })

  it('replays the original m/a after partial receipt and later raw/price/quality changes, without recapturing or writing',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d),adoption=adoptBefore(f.db,input),first=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.targets[0]!
    f.partial(d,first);f.user('later original after partial')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:896000,controlOverrides:null},history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:20000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},blocks:[]})
    f.foreground({fixedCost:7,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.7,missPrice:0.8,outputPrice:0.9}]})
    const before=count(f),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    expect(adoptBefore(f.db,input)).toEqual({acceptance:adoption.acceptance,changed:false});expect(count(f)).toBe(before)
    expect(queries.some(sql=>/INSERT|UPDATE|FROM price_|FROM quality_usage_totals|FROM activities ORDER BY activityId DESC LIMIT 1/.test(sql))).toBe(false)
    const pending=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!
    expect(pending.before!.measurement.activityId).toBe(adoption.acceptance.measurementActivityId);expect(pending.targets.map(target=>target.choice.blockNumber)).toEqual([2])
    const other=f.reading(d)
    expect(()=>adoptBefore(f.db,other)).toThrow('already adopted')
  })

  it('rejects conflicting replay readings/history/controls and preserves the original adopted fact',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d),accepted=adoptBefore(f.db,input),before=count(f)
    if(input.source.kind!=='reading') throw new Error('fixture reading')
    for(const changed of [{...input.source.context,inputTokens:300},{...input.source.context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})}])
      expect(()=>adoptBefore(f.db,{...input,source:{...input.source,context:changed}})).toThrow('already adopted')
    expect(()=>adoptBefore(f.db,{...input,source:{...input.source,history:{measurementActivityId:activityId(d)}}})).toThrow('different history')
    expect(()=>adoptBefore(f.db,{decisionActivityId:d,source:{kind:'existing',measurementActivityId:activityId(d)}})).toThrow('different measurement')
    expect(adoptBefore(f.db,input)).toEqual({acceptance:accepted.acceptance,changed:false});expect(count(f)).toBe(before)
  })

  it('rolls back a new m and a when accepting the decision references fails',async()=>{
    const f=await fixture(),d=f.complete().d
    f.user('new original requires its new history measurement')
    const original=f.reading(d),before=count(f),input:AdoptBefore={...original,source:{...original.source,history:{dependsOnActivityId:original.source.context.dependsOnActivityId,reading:{tokens:12000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}}}}
    f.db.exec("CREATE TRIGGER test_adoption_failure BEFORE UPDATE ON decisions WHEN NEW.beforeAdoptionActivityId IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected adoption write failure'); END")
    expect(()=>adoptBefore(f.db,input)).toThrow('injected adoption write failure');expect(count(f)).toBe(before)
    expect(readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.before).toBeNull()
    f.db.exec('DROP TRIGGER test_adoption_failure');expect(adoptBefore(f.db,input).changed).toBe(true)
  })

  it('keeps all-renewal completion empty and forbids making before without permanent authorization',async()=>{
    const f=await fixture(),d=f.renew(),before=count(f)
    expect(readPendingApplications(f.db,{decisionActivityId:d}).applications).toEqual([])
    expect(readPendingApplications(f.db,{decisionActivityId:null}).applications).toEqual([])
    expect(()=>adoptBefore(f.db,f.reading(d))).toThrow('nonempty permanent authorization');expect(count(f)).toBe(before)
  })

  it('treats missing promised authorization/sample/summary parents as corruption, never empty pending',async()=>{
    for(const broken of ['authorization','sample','summary','decision'] as const) {
      const f=await fixture(),d=f.complete().d
      f.db.exec('PRAGMA foreign_keys=OFF')
      if(broken==='authorization') f.db.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=? AND blockNumber=1').run(d)
      else if(broken==='sample') f.db.prepare('DELETE FROM block_measurements WHERE activityId=?').run(f.accepted.samples[0]!.activityId)
      else if(broken==='summary') f.db.prepare('DELETE FROM summary_results WHERE completionActivityId=? AND blockNumber=1').run(f.accepted.samples[0]!.ratingActivityId!)
      else f.db.prepare('DELETE FROM decisions WHERE activityId=?').run(d)
      expect(()=>readPendingApplications(f.db,{decisionActivityId:null})).toThrow(Error)
      try {readPendingApplications(f.db,{decisionActivityId:null})} catch(cause) {expect(cause).not.toBeInstanceOf(DomainCommandRejected)}
    }
  })

  it('retains original null/tag/body membership after the real start without absorbing earlier header metadata',async()=>{
    const f=await fixture(),hash=(n:number)=>Buffer.alloc(32,n).toString('base64url')
    const end3=f.session.append('user/message',createBlockEnd(readBlockTag(createBlockStart(3,hash(3)))!),{surfaceOp:'append'});f.ordinary(end3)
    sealBlock(f.db,{blockNumber:blockNumber(3),endEvent:end3,history:{tokens:15000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}})
    const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const tag=createBlockStart(4,hash(4)),start=f.session.append('user/message',tag,{surfaceOp:'append'});f.ordinary(start)
    const gap=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('gap before block four identity')},{surfaceOp:'append'});f.ordinary(gap)
    const empty=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('')},{surfaceOp:'append'});f.ordinary(empty)
    f.user('fourth original')
    const end=f.session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'});f.ordinary(end)
    const seal=sealBlock(f.db,{blockNumber:blockNumber(4),endEvent:end,history:{tokens:20000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}}).acceptance
    f.ordinary(f.session.append('user/message',createBlockStart(5,hash(5)),{surfaceOp:'append'}));f.user('current fifth block')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}),source={context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:300,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:26000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}}}
    acceptPrecheck(f.db,{...source,blocks:[]})
    const batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal.sealActivityId,basisActivityId:fixed.basisActivityId,instruction:'gap summary',blockNumbers:[blockNumber(4)]})!
    const call=beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual gap summary input'}],
      cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const callEnd=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'gap summary'}],replayMessage:null,retainedToolCalls:null}}).acceptance
    const checked=recordSummaryValidation(f.db,{callEndActivityId:callEnd.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(4),status:'accepted',reason:null}]}),summary=completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,
      results:[{blockNumber:blockNumber(4),acceptedAtValidationActivityId:checked.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(4,hash(4),'reduced','minimal',0)}]}).acceptance
    const measured=acceptPrecheck(f.db,{...source,blocks:[{blockNumber:blockNumber(4),sourceRepresentation:'raw',ratingActivityId:summary.completionActivityId,rawContextTokens:120,reducedContextTokens:60,minimalContextTokens:30,hiddenContextTokens:10,prefixContextTokens:5}]}).acceptance
    const d=f.completeTask(f.task(measured.contextMeasurementActivityId,[{blockNumber:blockNumber(4),measurementActivityId:measured.samples[0]!.activityId}],undefined,true)).d
    const target=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.targets[0]!
    expect(target.original.map(ref=>ref.seq)).toEqual([start.seq,gap.seq,empty.seq,empty.seq+1,end.seq])
    expect(deriveEventMessage(empty)).toBeNull();expect(target.original.some(ref=>Number(ref.seq)===Number(header.seq))).toBe(false)
    expect(target.original[0]!.seq).toBe(start.seq)
    expect(target.receipt).toBeNull()
  })

  it('keeps logical block order with nonmonotonic compressed carrier seq and reads completed batches as empty',async()=>{
    const f=await fixture(),first=f.complete(f.input.targets.map(target=>({blockNumber:target.blockNumber,hash:String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash),targetRepresentation:'reduced',retentionLevel:1})))
    const reading=f.reading(first.d),adoption=adoptBefore(f.db,reading),old=readPendingApplications(f.db,{decisionActivityId:first.d}).applications[0]!
    const receipt2=f.partial(first.d,old.targets[1]!),receipt1=f.partial(first.d,old.targets[0]!)
    expect(receipt1).toBeGreaterThan(receipt2);expect(readPendingApplications(f.db,{decisionActivityId:first.d}).applications).toEqual([])
    expect(adoptBefore(f.db,reading)).toEqual({acceptance:adoption.acceptance,changed:false})
    f.user('later original advances the retained L1 lifetime')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}),measured=acceptPrecheck(f.db,{context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:300,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:20000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},
      blocks:[receipt1,receipt2].map((receipt,index)=>({blockNumber:blockNumber(index+1),sourceRepresentation:'reduced' as const,ratingActivityId:receipt,rawContextTokens:350,reducedContextTokens:300,minimalContextTokens:100,hiddenContextTokens:50,prefixContextTokens:10}))}).acceptance
    const later=f.completeTask(f.task(measured.contextMeasurementActivityId,measured.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})),undefined,true)).d
    const pending=readPendingApplications(f.db,{decisionActivityId:later}).applications[0]!
    expect(pending.targets.map(target=>target.choice.blockNumber)).toEqual([1,2])
    expect(pending.targets.map(target=>target.receipt!.activityId)).toEqual([receipt1,receipt2])
    expect(pending.targets[0]!.receipt!.seq).toBeGreaterThan(pending.targets[1]!.receipt!.seq)
    expect(pending.targets.every(target=>target.originalSample.sourceRepresentation==='reduced')).toBe(true)
  })

  it('checks explicit history reading replay and rejects a damaged final completion instead of returning empty',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d),accepted=adoptBefore(f.db,input)
    if(input.source.kind!=='reading') throw new Error('fixture reading')
    const h=f.db.prepare('SELECT dependsOnActivityId,tokens,anchorStartSeq,conversionBoundarySeq,anchorOffset FROM foreground_history_measurements WHERE activityId=?').get(f.accepted.foregroundHistoryMeasurementActivityId)!
    const replay:AdoptBefore={...input,source:{...input.source,history:{dependsOnActivityId:activityId(Number(h.dependsOnActivityId)),reading:{tokens:Number(h.tokens),anchorStartSeq:rawSeq(Number(h.anchorStartSeq)),conversionBoundarySeq:rawCut(Number(h.conversionBoundarySeq)),anchorOffset:Number(h.anchorOffset)}}}}
    expect(adoptBefore(f.db,replay)).toEqual({acceptance:accepted.acceptance,changed:false})
    if(replay.source.kind!=='reading'||!('reading' in replay.source.history)) throw new Error('fixture clock')
    const replaySource=replay.source,replayHistory=replaySource.history
    if(!('reading' in replayHistory)) throw new Error('fixture clock reading')
    expect(()=>adoptBefore(f.db,{...replay,source:{...replaySource,history:{...replayHistory,reading:{...replayHistory.reading,tokens:Number(h.tokens)+1}}}})).toThrow('different history reading')
    const targets=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.targets
    for(const target of targets) f.partial(d,target)
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM compression_completions WHERE decisionActivityId=?').run(d)
    expect(()=>readPendingApplications(f.db,{decisionActivityId:d})).toThrow('complete final after')
  })

  it('excludes only pending blocks from new decisions without ending their waiting intervals',async()=>{
    const f=await fixture(), task=f.task(undefined,f.input.targets.slice(0,1),undefined,true)
    const {input,d}=f.completeTask(task)
    const before=count(f)
    const selected=readPrecheckTargets(f.db,{contextMeasurementActivityId:f.input.contextMeasurementActivityId,purpose:'economic'})
    if(selected.purpose!=='economic') throw new Error('Wrong selection')
    expect(selected.candidates.map(item=>item.block.block.blockNumber)).toEqual([2])
    expect(f.db.prepare('SELECT COUNT(*) n FROM economic_intervals WHERE exitActivityId IS NULL').get()!.n).toBe(2n)
    expect(()=>f.task()).toThrow('pending replacement')
    expect(completeDecision(f.db,input).changed).toBe(false)
    expect(count(f)).toBe(before)
    expect(readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!.targets).toHaveLength(1)
    expect(f.task(undefined,f.input.targets.slice(1)).started.targets).toEqual(f.input.targets.slice(1))
  })

  it('rejects a late renewal or second authorization without affecting pending work',async()=>{
    const f=await fixture(), late=f.task(), {d}=f.complete()
    const pending=readPendingApplications(f.db,{decisionActivityId:d}),before=count(f)
    const input={taskStartActivityId:late.started.taskStartActivityId,callEndActivityId:late.end.endActivityId,
      lowerTolerance:0.1,plan:null,economics:null}
    for(const choices of [late.choices,late.choices.map(c=>({...c,targetRepresentation:'raw' as const,retentionLevel:2 as const}))])
      expect(()=>completeDecision(f.db,{...input,choices})).toThrow('pending replacement')
    expect(count(f)).toBe(before)
    expect(readPendingApplications(f.db,{decisionActivityId:d})).toEqual(pending)
    expect(f.db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(late.started.taskStartActivityId)!.endActivityId).toBeNull()
  })

  it('uses original pending authorization after independently accepted current rating/expiry facts change',async()=>{
    const f=await fixture(),d=f.complete().d,old=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!
    // Inject an inconsistent ordering for this isolated reader test. Real commands
    // cannot renew a still-pending authorization.
    f.db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=?').run(d)
    const renewed=f.renew()
    f.db.prepare('INSERT INTO pending_applications SELECT * FROM authorized_applications WHERE decisionActivityId=?').run(d)
    f.user('later original history reaches the newer rating expiry')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    acceptPrecheck(f.db,{context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:400,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:60000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}},blocks:[]})
    expect(f.db.prepare('SELECT currentRatingActivityId,expiryActivityId FROM blocks WHERE number=1').get()).toMatchObject({currentRatingActivityId:BigInt(renewed),expiryActivityId:expect.any(BigInt)})
    const selected=readPendingApplications(f.db,{decisionActivityId:d}).applications[0]!
    expect(selected.targets).toEqual(old.targets)
    const reading=f.reading(d)
    expect(adoptBefore(f.db,{...reading,source:{...reading.source,history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:60000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}}}}).changed).toBe(true)
  })

  it('distinguishes unmanaged and missing selected decisions from a healthy empty pending view',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d)
    expect(()=>readPendingApplications(f.db,{decisionActivityId:activityId(d+10000)})).toThrow(DomainCommandRejected)
    f.db.prepare('DELETE FROM enrollments').run()
    expect(()=>readPendingApplications(f.db,{decisionActivityId:null})).toThrow('not managed')
    expect(()=>adoptBefore(f.db,input)).toThrow('not managed')
  })

  it('fails on a missing adopted m/a parent instead of adopting a replacement or returning unknown',async()=>{
    for(const missing of ['measurement','adoption'] as const) {
      const f=await fixture(),d=f.complete().d,input=f.reading(d),accepted=adoptBefore(f.db,input),before=count(f)
      f.db.exec('PRAGMA foreign_keys=OFF')
      f.db.prepare('DELETE FROM activities WHERE activityId=?').run(missing==='measurement' ? accepted.acceptance.measurementActivityId : accepted.acceptance.adoptionActivityId)
      expect(()=>adoptBefore(f.db,input)).toThrow(Error)
      try {adoptBefore(f.db,input)} catch(cause) {expect(cause).not.toBeInstanceOf(DomainCommandRejected)}
      expect(count(f)).toBe((before as bigint)-1n)
    }
  })

  it('checks the addressed authorization-minus-receipt projection rather than interpreting damage as completion',async()=>{
    const missing=await fixture(),d=missing.complete().d
    missing.db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=? AND blockNumber=1').run(d)
    expect(()=>readPendingApplications(missing.db,{decisionActivityId:d})).toThrow('pending disagrees')
    const duplicate=await fixture(),decision=duplicate.complete().d
    adoptBefore(duplicate.db,duplicate.reading(decision))
    duplicate.partial(decision,readPendingApplications(duplicate.db,{decisionActivityId:decision}).applications[0]!.targets[0]!)
    duplicate.db.prepare('INSERT INTO pending_applications VALUES (?,1)').run(decision)
    expect(()=>readPendingApplications(duplicate.db,{decisionActivityId:null})).toThrow('pending disagrees')
  })

  it('uses current pending and selected block-member indexes without fetching controls/payload bodies for new before',async()=>{
    const f=await fixture(),d=f.complete().d,input=f.reading(d),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    readPendingApplications(f.db,{decisionActivityId:null})
    const pendingPlan=prepare('EXPLAIN QUERY PLAN SELECT decisionActivityId FROM pending_applications GROUP BY decisionActivityId ORDER BY decisionActivityId').all()
    expect(pendingPlan.map(row=>row.detail).join('\n')).toMatch(/COVERING INDEX sqlite_autoindex_pending_applications_1/)
    expect(prepare('EXPLAIN QUERY PLAN SELECT seq FROM block_sources WHERE blockNumber=? ORDER BY seq').all(1).map(row=>row.detail).join('\n')).toMatch(/SEARCH block_sources USING COVERING INDEX/)
    queries.length=0;adoptBefore(f.db,input)
    expect(queries.some(sql=>/WHERE source.blockNumber|payloadJson|FROM price_|quality_usage_totals/.test(sql))).toBe(false)
  })
})
