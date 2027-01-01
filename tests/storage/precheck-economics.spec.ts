import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { capturePrecheckEconomics,evaluatePrecheckEconomics,prepareCapturePrecheckEconomics } from '../../src/storage/maintenance/precheck-economics.js'
import { readSelectedWaitingAmounts } from '../../src/economics/history.js'
import { readCurrentWaiting } from '../../src/storage/accounting/current-waiting.js'
import { readSessionStatistics } from '../../src/storage/reads/reads.js'
import { completeDecision } from '../../src/storage/maintenance/decisions.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CapturePrecheckEconomics, PrecheckEconomicSources, PrecheckEconomicReading } from '../../src/storage/maintenance/maintenance-types.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

const fixtures:Awaited<ReturnType<typeof decisionEconomicFixture>>[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) await f.close()})
async function fixture(options:Parameters<typeof decisionEconomicFixture>[0]={}) {const f=await decisionEconomicFixture(options);fixtures.push(f);return f}
const digest=(n:number)=>Buffer.alloc(32,n).toString('base64url')
function input(f:Awaited<ReturnType<typeof fixture>>,change:Partial<CapturePrecheckEconomics>={}):CapturePrecheckEconomics {
  return {contextMeasurementActivityId:f.accepted.contextMeasurementActivityId,schedulingRoute:f.input.schedulingRoute,targets:f.input.targets,liveReferences:[],planInputTokens:50,...change}
}
/** Actual SQL source/termination/sample commands; complete-input geometry and comparisons
 * below are explicit Native IO counterparts, not claims that Native encoded these values. */
function reading(source:PrecheckEconomicSources):PrecheckEconomicReading {
  const ref=source.tier.previewSource?.reference
  return {plan:{inputTokens:source.context.inputTokens,planTokens:50,inputHash:digest(1),planHash:digest(2),rewritePosition:10,
    coverage:source.targets.map((target,i)=>({id:String(target.interval.sample.blockNumber),ranges:[{start:20+i*50,end:40+i*50}],start:20+i*50,end:40+i*50}))},
    routes:source.cache.routes.map(route=>({routeId:route.routeId,comparisons:route.alternatives.map(alternative=>({source:alternative.source,
      referenceInputHash:alternative.source.kind==='call' ? digest(route.routeId+2) : null,sharedPrefixTokens:alternative.source.kind==='none' ? 0 : alternative.source.kind==='unassociated' ? null : 0}))})),
    preview:source.tier.previewSource===null ? null : ref?.kind==='no-prior' ? {status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}
      : ref?.kind==='unknown'||ref?.inputTokens===null ? {status:'unknown',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}
        : {status:'known',referenceInputHash:digest(9),referenceInputTokens:ref!.inputTokens,normalMissTokens:source.context.inputTokens-ref!.inputTokens!}}
}

describe('real fixed precheck economic capture and shared final composition',()=>{
  it('captures original mI without allocating task/end/route and retains the actual later economic tail',async()=>{
    const f=await fixture(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,source=capturePrecheckEconomics(f.db,input(f))
    expect(source.context.activityId).toBe(f.accepted.contextMeasurementActivityId);expect(source.context.basisActivityId).toBe(f.source.context.basisActivityId)
    expect(source.basisActivityId).toBeGreaterThan(source.context.activityId);expect(source.rawEnd).toBe(f.session.seq)
    expect(source.targets.map(target=>target.interval.sample)).toEqual(f.accepted.samples)
    expect(source.targets.map(target=>target.targetRepresentation)).toEqual(['reduced','reduced'])
    expect(source.waiting).toEqual({Hkv:{status:'known',amount:0,knownSubtotal:0}})
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT * FROM decision_tasks').all()).toEqual([])
    const result=evaluatePrecheckEconomics(source,reading(source))
    expect(result.cache.modelRule).toBe('fixed-source-cache-v1');expect(result.quality.modelRule).toBe('token-quality-v1')
    expect(result.tier.status).toBe('not-applicable')
    const witness=reading(source),changed={...witness,plan:{...witness.plan,planTokens:51}};expect(()=>evaluatePrecheckEconomics(source,changed)).toThrow('captured complete input lengths')
  })

  it('keeps explicit signed H subset instead of borrowing all-member zero and includes real endpoint calls with original price',async()=>{
    const f=await fixture({openTool:true}),accepted=f.closeTool('signed'),call=f.foreground(),end=f.finish(call)
    const all=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:accepted.contextMeasurementActivityId,targets:accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))}))
    expect(transaction(f.db,false,()=>readCurrentWaiting(f.db,all.basisActivityId,all.quality.prices,readSessionStatistics(f.db)))).toEqual(all.waiting)
    expect(all.context.dependsOnActivityId).toBeLessThan(end.endActivityId);expect(all.waiting.Hkv.amount).toBe(0)
    const first=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:accepted.contextMeasurementActivityId,targets:[{blockNumber:blockNumber(1),measurementActivityId:accepted.samples[0]!.activityId}]}))
    expect(first.waiting.Hkv).toEqual({status:'known',amount:10,knownSubtotal:10})
    const changed=f.foreground({fixedCost:7,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:2,missPrice:3,outputPrice:1}]});f.finish(changed)
    const after=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:accepted.contextMeasurementActivityId,targets:[{blockNumber:blockNumber(1),measurementActivityId:accepted.samples[0]!.activityId}]}))
    expect(after.waiting.Hkv.amount).toBe(210);expect(after.context).toEqual(first.context);expect(after.rawEnd).toBe(first.rawEnd)
  })

  it('excludes unprepared volume from the economic comparison',async()=>{
    const f=await fixture({count:1})
    f.ordinary(f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('actual unprepared block2')},{surfaceOp:'append'}))
    const end=f.session.append('user/message',createBlockEnd(readBlockTag(createBlockStart(2,Buffer.alloc(32,2).toString('base64url')))!),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(2),endEvent:end,history:{tokens:10000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}})
    f.ordinary(f.session.append('user/message',createBlockStart(3,Buffer.alloc(32,3).toString('base64url')),{surfaceOp:'append'}));f.user('current block3 protects itself')
    const cut=rawCut(f.session.seq),fixed=captureContext(f.db,{rawEnd:cut,blockNumbers:[]})
    const accepted=acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:11000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:cut,anchorOffset:0}},
      blocks:[{blockNumber:blockNumber(2),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:70000,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:50000,prefixContextTokens:0}]}).acceptance
    const call=f.foreground();f.finish(call)
    const source=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:accepted.contextMeasurementActivityId}))
    expect(source.targets.map(target=>target.interval.sample.blockNumber)).toEqual([1]);expect(source.waiting).toMatchObject({Hkv:{status:'known',amount:6}})
    expect(transaction(f.db,false,()=>readSessionStatistics(f.db)).compressibleTokens).toBe(60)
    expect(source.rawEnd).toBe(cut);expect(evaluatePrecheckEconomics(source,reading(source)).H).toEqual(source.waiting)
  })

  it('leaves R02 unclassified H unknown with known subtotal and retains opaque K rather than inventing source input',async()=>{
    const f=await fixture(),call=f.foreground();f.finish(call);const opaque=f.unassociated()
    const source=capturePrecheckEconomics(f.db,input(f)),result=evaluatePrecheckEconomics(source,reading(source))
    expect(source.waiting.Hkv.status).toBe('unknown');expect(source.waiting.Hkv.knownSubtotal).toBe(12)
    expect(source.cache.routes.some(route=>route.alternatives.some(alternative=>alternative.source.kind==='unassociated'))).toBe(true)
    expect(result.cache.Kcache.status).toBe('unknown')
    expect(source.inputs.map(call=>call.startActivityId)).not.toContain(opaque.activityId)
  })

  it('represents a genuinely unregistered scheduling identity as NULL without borrowing another route or inventing free K',async()=>{
    const f=await fixture(),before=f.db.prepare('SELECT COUNT(*) n FROM routes').get(),source=capturePrecheckEconomics(f.db,input(f,{schedulingRoute:{provider:'new-provider',model:'unregistered'}}))
    expect(source.schedulingRoute).toEqual({provider:'new-provider',model:'unregistered',routeId:null});expect(source.tier.input).toMatchObject({routeId:null,price:null});expect(source.tier.previewSource).toBeNull()
    const value=evaluatePrecheckEconomics(source,reading(source))
    expect(value.cache.Kcache.status).toBe('unknown');expect(value.cache.Bnow.status).toBe('unknown');expect(value.cache.routes).toEqual([]);expect(source.inputs).toEqual([])
    expect(f.db.prepare('SELECT COUNT(*) n FROM routes').get()).toEqual(before)
    expect(()=>evaluatePrecheckEconomics({...source,tier:{...source.tier,input:{...source.tier.input,price:source.quality.prices[0]!}}},reading(source))).toThrow('Unregistered')
    const registered=capturePrecheckEconomics(f.db,input(f))
    expect(()=>evaluatePrecheckEconomics({...registered,schedulingRoute:{...registered.schedulingRoute,routeId:null}},reading(registered))).toThrow('contradicts')
  })

  it('proves B=0 from signed X=0 for an unregistered s while F/K remains genuinely unknown',async()=>{
    const f=await fixture({openTool:true}),accepted=f.closeTool('signed'),source=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:accepted.contextMeasurementActivityId,
      targets:accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})),schedulingRoute:{provider:'new',model:'unregistered'}}))
    expect(evaluatePrecheckEconomics(source,reading(source))).toMatchObject({cache:{Bnow:{status:'known',amount:0,knownSubtotal:0},Kcache:{status:'unknown',amount:null}},tier:{status:'not-applicable'}})
  })

  it('shares final subset H/J/K/B/quality without fake callEnd, then force authorizes genuine unknown K only at real task completion',async()=>{
    const f=await fixture(),source=capturePrecheckEconomics(f.db,input(f)),value=evaluatePrecheckEconomics(source,reading(source))
    const task=f.task(),choices=task.choices.map(choice=>({...choice,targetRepresentation:'reduced' as const,retentionLevel:2 as const})),final=task.read(choices,[],50)
    const counterpart={...source,basisActivityId:final.basisActivityId,context:final.task.context,targets:final.task.targets.map(target=>({interval:target.interval,targetRepresentation:'reduced' as const})),
      tier:final.tier,cache:final.cache,quality:final.quality,waiting:readSelectedWaitingAmounts(final.waiting),inputs:final.inputs}
    const finalValue=evaluatePrecheckEconomics(counterpart,reading(counterpart))
    expect(finalValue.H).toEqual(value.H);expect(finalValue.tier).toEqual(value.tier);expect(finalValue.quality.contribution).toEqual(value.quality.contribution)
    const other=await fixture(),unknown=capturePrecheckEconomics(other.db,input(other,{schedulingRoute:{provider:'new',model:'route'}}))
    expect(evaluatePrecheckEconomics(unknown,reading(unknown)).cache.Kcache.status).toBe('unknown')
    const forced=other.task(undefined,undefined,{provider:'new',model:'route'},true),actual=forced.read(),fixed={...unknown,basisActivityId:actual.basisActivityId,context:actual.task.context,
      targets:actual.task.targets.map(target=>({interval:target.interval,targetRepresentation:'hidden' as const})),cache:actual.cache,tier:actual.tier,quality:actual.quality,inputs:actual.inputs,waiting:readSelectedWaitingAmounts(actual.waiting)}
    const witness=reading(fixed),accepted=completeDecision(other.db,{taskStartActivityId:forced.started.taskStartActivityId,callEndActivityId:forced.end.endActivityId,choices:forced.choices,
      plan:witness.plan,economics:{basisActivityId:actual.basisActivityId,liveReferences:[],routes:witness.routes,preview:witness.preview}})
    expect(accepted.acceptance.authorizedBlockNumbers).toEqual([1,2]);expect(other.db.prepare('SELECT KStatus,Kcache FROM decisions WHERE activityId=?').get(accepted.acceptance.decisionActivityId)).toEqual({KStatus:'unknown',Kcache:null})
  })

  it('captures actual first-cross preview and preserves a later R01 unknown boundary instead of filtering it out',async()=>{
    const f=await fixture(),rule={fixedCost:7,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},{tierOrdinal:1,lowerBoundTokens:256,hitPrice:0.05,missPrice:0.1,outputPrice:0.2}]}
    const low=f.foreground(rule),lowEnd=f.finish(low);f.local(lowEnd.endActivityId);const context=f.measure(),source=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:context.contextMeasurementActivityId}))
    expect(source.tier.previewSource?.contextMeasurementActivityId).toBe(context.contextMeasurementActivityId)
    expect(evaluatePrecheckEconomics(source,reading(source)).tier.terms.some(term=>term.previewMeasurementActivityId===context.contextMeasurementActivityId)).toBe(true)
    const high=f.foreground(rule,300,'unknown',100),highEnd=f.finish(high,300)
    const later=f.measure(),actual=capturePrecheckEconomics(f.db,input(f,{contextMeasurementActivityId:later.contextMeasurementActivityId}))
    expect(actual.tier.evidence.boundaries.some(boundary=>boundary.normalMissTokens===null)).toBe(true)
    expect(evaluatePrecheckEconomics(actual,reading(actual)).tier.terms).toContainEqual(expect.objectContaining({boundarySettlementActivityId:highEnd.endActivityId,normalMissTokens:null,termStatus:expect.stringMatching(/unknown|omitted-positive/)}))
  })

  it('uses narrow selected source columns and indexed predecessors despite large unrelated response/raw history',async()=>{
    const f=await fixture(),queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    f.task() // Actual selected model response has >64KiB of persisted assembled text.
    for(let i=0;i<64;i++) f.ordinary(f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}}))
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const value=capturePrecheckEconomics(f.db,input(f));expect(value.context.basisActivityId).toBe(f.source.context.basisActivityId)
    expect(queries.join('\n')).not.toMatch(/assembledResponseJson|replayMessageJson|controlOverridesJson|payload\.json|SELECT \* FROM (raw_events|maintenance_responses)/)
    // Full membership uses the current aggregate even if more raw events arrived.
    // A proper subset must still use indexed predecessors to price the selected intervals.
    const groupQuery='settled.priceActivityId=? AND settled.tierOrdinal=?'
    expect(queries.some(sql=>sql.includes(groupQuery))).toBe(false)
    queries.length=0
    const subset=capturePrecheckEconomics(f.db,input(f,{targets:f.input.targets.slice(0,1)}))
    expect(subset.targets).toHaveLength(1)
    const group=queries.find(sql=>sql.includes(groupQuery))
    expect(group).toBeDefined()
    expect(prepare('EXPLAIN QUERY PLAN '+group).all(value.quality.prices[0]!.activityId,0,value.basisActivityId).map(row=>String(row.detail)).join('\n')).toMatch(/foreground_settlements_group/)
  })

  it('rejects bad ingress and wrong selected addresses healthily, while promised parent damage is hard failure',async()=>{
    const f=await fixture(),mutable=input(f),fixed=prepareCapturePrecheckEconomics(mutable);Object.assign(mutable.targets[0]!,{blockNumber:blockNumber(99)})
    expect(fixed.targets[0]!.blockNumber).toBe(1)
    expect(()=>prepareCapturePrecheckEconomics({...fixed,targets:[]})).toThrow(TypeError)
    expect(()=>prepareCapturePrecheckEconomics({...fixed,liveReferences:[],taskStartActivityId:1} as never)).toThrow(TypeError)
    expect(()=>capturePrecheckEconomics(f.db,{...fixed,contextMeasurementActivityId:f.call.startActivityId})).toThrow('ordinary context')
    expect(()=>capturePrecheckEconomics(f.db,{...fixed,targets:[{blockNumber:blockNumber(99),measurementActivityId:fixed.targets[0]!.measurementActivityId}]})).toThrow('does not exist')
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=1').run(f.accepted.samples[0]!.ratingActivityId!)
    expect(()=>capturePrecheckEconomics(f.db,fixed)).toThrow(Error);expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(before)
  })
})
