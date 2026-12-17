import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { capturePrecheckEconomics } from '../../src/storage/maintenance/precheck-economics.js'
import { readCurrentWaiting } from '../../src/storage/accounting/current-waiting.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext,readSessionStatistics } from '../../src/storage/reads/reads.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import * as selectedWaiting from '../../src/storage/maintenance/decision-economics.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CapturePrecheckEconomics } from '../../src/storage/maintenance/maintenance-types.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

type Fixture=Awaited<ReturnType<typeof decisionEconomicFixture>>
const fixtures:Fixture[]=[]
afterEach(async()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) await f.close()})
async function fixture(options:Parameters<typeof decisionEconomicFixture>[0]={}) {const f=await decisionEconomicFixture(options);fixtures.push(f);return f}
function input(f:Fixture,context=f.accepted.contextMeasurementActivityId,targets=f.input.targets):CapturePrecheckEconomics {
  return {contextMeasurementActivityId:context,schedulingRoute:f.input.schedulingRoute,targets,liveReferences:[],planInputTokens:50}
}
/** Actual raw/seal/precheck source commands; token observations are explicit domain IO
 * counterparts. No Native, model, scheduler or public-source IO performance is claimed. */
async function unprepared(count:number,groups=1) {
  const f=await fixture({count:1}),numbers=[]
  for(let number=2;number<=count+1;number++) {
    numbers.push(blockNumber(number))
    f.ordinary(f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('actual unprepared '+number)},{surfaceOp:'append'}))
    const end=f.session.append('user/message',createBlockEnd(readBlockTag(createBlockStart(number,Buffer.alloc(32,number).toString('base64url')))!),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(number),endEvent:end,history:{tokens:number*5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}})
    f.ordinary(f.session.append('user/message',createBlockStart(number+1,Buffer.alloc(32,number+1).toString('base64url')),{surfaceOp:'append'}))
  }
  f.user('current open block only')
  const original=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
  const split=Math.ceil(numbers.length/2)
  const sample=(number:ReturnType<typeof blockNumber>)=>({blockNumber:number,sourceRepresentation:'raw' as const,ratingActivityId:null,rawContextTokens:1000,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:500,prefixContextTokens:0})
  const first=acceptPrecheck(f.db,{context:{basisActivityId:original.basisActivityId,dependsOnActivityId:original.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
    history:{dependsOnActivityId:original.dependsOnActivityId!,reading:{tokens:200000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:original.rawEnd,anchorOffset:0}},
    blocks:numbers.slice(0,split).map(sample)}).acceptance
  if(split<numbers.length) {
    const next=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    acceptPrecheck(f.db,{context:{basisActivityId:next.basisActivityId,dependsOnActivityId:next.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
      history:{measurementActivityId:first.foregroundHistoryMeasurementActivityId},blocks:numbers.slice(split).map(sample)})
  }
  for(let group=1;group<groups;group++) f.finish(f.foreground({fixedCost:group,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}))
  const fresh=()=>{
    const current=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    return acceptPrecheck(f.db,{context:{basisActivityId:current.basisActivityId,dependsOnActivityId:current.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
      history:{measurementActivityId:first.foregroundHistoryMeasurementActivityId},blocks:[]}).acceptance
  }
  return {f,numbers,first,fresh}
}
interface Query {sql:string;method:'get'|'all';rows:number}
function trace(f:Fixture) {
  const queries:Query[]=[],prepare=f.db.prepare.bind(f.db)
  const spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{
    const statement=prepare(sql),get=statement.get.bind(statement),all=statement.all.bind(statement)
    vi.spyOn(statement,'get').mockImplementation((...args)=>{const row=get(...args);queries.push({sql,method:'get',rows:row===undefined ? 0 : 1});return row})
    vi.spyOn(statement,'all').mockImplementation((...args)=>{const rows=all(...args);queries.push({sql,method:'all',rows:rows.length});return rows})
    return statement
  })
  return {queries,stop:()=>spy.mockRestore(),prepare}
}
function summarize(queries:readonly Query[]) {
  return {statements:queries.length,rows:queries.reduce((n,q)=>n+q.rows,0),
    unprepared:queries.filter(q=>q.sql.includes('INDEXED BY blocks_unprepared')),
    intervalEnumeration:queries.filter(q=>q.sql.includes('WHERE interval.exitActivityId IS NULL ORDER BY interval.measurementActivityId')),
    tails:queries.filter(q=>q.sql.includes('FROM foreground_waiting_history AS history')),
    hPredecessors:queries.filter(q=>q.sql.includes('settled.priceActivityId=? AND settled.tierOrdinal=?'))}
}

describe('proved whole-current precheck H without repeated U times G reads',()=>{
  it('bounds actual query calls/returned rows independently of existing U and uses only original G tails on fresh and repeated I',async()=>{
    for(const groups of [1,4]) {
      const runs=[]
      for(const U of [1,24]) {
        const {f,fresh}=await unprepared(U,groups),accepted=fresh(),fixed=input(f,accepted.contextMeasurementActivityId)
        const bases=f.db.prepare(`SELECT DISTINCT context.basisActivityId FROM blocks AS block JOIN block_measurements AS sample ON sample.activityId=block.unpreparedMeasurementActivityId
          JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId`).all()
        expect(bases).toHaveLength(U===1 ? 1 : 2)
        const observed=trace(f),first=capturePrecheckEconomics(f.db,fixed),firstQueries=observed.queries.splice(0)
        expect(capturePrecheckEconomics(f.db,fixed)).toEqual(first)
        const repeated=observed.queries.splice(0);observed.stop()
        const current=transaction(f.db,false,()=>readCurrentWaiting(f.db,first.basisActivityId,first.quality.prices,readSessionStatistics(f.db)))
        expect(first.waiting).toEqual(current);expect(first.context.activityId).toBe(accepted.contextMeasurementActivityId)
        expect(first.quality.prices.flatMap(price=>price.tiers)).toHaveLength(groups)
        const summary=summarize(firstQueries),again=summarize(repeated)
        expect(summary.unprepared).toEqual([]);expect(summary.intervalEnumeration).toEqual([]);expect(summary.hPredecessors).toEqual([])
        expect(summary.tails).toHaveLength(groups);expect(again).toEqual(summary)
        const parents=firstQueries.find(q=>q.sql==='SELECT activityId FROM local_measurements ORDER BY activityId DESC LIMIT 2')!
        expect(parents.rows).toBeLessThanOrEqual(2)
        const candidate=firstQueries.find(q=>q.sql.includes('COUNT(*) AS count FROM blocks INDEXED BY blocks_candidates'))!
        const seal=firstQueries.find(q=>q.sql.includes("WHERE kind='block-seal' ORDER BY activityId DESC LIMIT 1"))!
        const plans=[parents,candidate,seal].map(query=>({sql:query.sql,plan:observed.prepare('EXPLAIN QUERY PLAN '+query.sql).all().map(row=>String(row.detail))}))
        expect(plans[0]!.plan.join('\n')).not.toMatch(/TEMP B-TREE/)
        expect(plans[1]!.plan.join('\n')).toMatch(/blocks_candidates/)
        expect(plans[2]!.plan.join('\n')).toMatch(/SEARCH .*activities.*kind/)
        runs.push(summary)
        // Next genuine ordinary measurement still uses the original current member
        // identities; no call/Native result or historical sample is rewritten.
        const next=fresh(),nextObserved=trace(f);capturePrecheckEconomics(f.db,input(f,next.contextMeasurementActivityId))
        expect(summarize(nextObserved.queries)).toEqual(summary);nextObserved.stop()
      }
      expect(runs[1]).toEqual(runs[0])
    }
  })

  it('does not borrow same-raw future-basis U for an older mI',async()=>{
    const {f,numbers}=await unprepared(1)
    // Block3 was not yet sampled. A later ordinary context at the SAME raw cut
    // installs its true U member; old mI must not include that future basis.
    const end=f.session.append('user/message',createBlockEnd(readBlockTag(createBlockStart(3,Buffer.alloc(32,3).toString('base64url')))!),{surfaceOp:'append'});f.ordinary(end)
    sealBlock(f.db,{blockNumber:blockNumber(3),endEvent:end,history:{tokens:210000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(f.session.seq),anchorOffset:0}})
    f.ordinary(f.session.append('user/message',createBlockStart(4,Buffer.alloc(32,4).toString('base64url')),{surfaceOp:'append'}));f.user('protect block4')
    const fixed=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    const before=acceptPrecheck(f.db,{context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
      history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:220000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:fixed.rawEnd,anchorOffset:0}},blocks:[]}).acceptance
    const newer=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    const accepted=acceptPrecheck(f.db,{context:{basisActivityId:newer.basisActivityId,dependsOnActivityId:newer.dependsOnActivityId!,inputTokens:70001,controlOverrides:null},history:{measurementActivityId:before.foregroundHistoryMeasurementActivityId},
      blocks:[{blockNumber:blockNumber(3),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:1000,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:500,prefixContextTokens:0}]}).acceptance
    expect(f.session.seq).toBe(fixed.rawEnd);expect(newer.basisActivityId).toBeGreaterThan(fixed.basisActivityId)
    expect(accepted.samples[0]!.basisActivityId).toBeGreaterThan(fixed.basisActivityId)
    const selected=vi.spyOn(selectedWaiting,'readSelectedWaitingSources')
    const observed=trace(f),source=capturePrecheckEconomics(f.db,input(f,before.contextMeasurementActivityId));observed.stop()
    expect(source.rawEnd).toBe(fixed.rawEnd);expect(source.waiting.Hu.amount).toBe(0)
    expect(summarize(observed.queries).unprepared[0]!.rows).toBe(numbers.length+1)
    expect(summarize(observed.queries).hPredecessors.length).toBeGreaterThan(0)
    expect(selected).toHaveBeenCalledTimes(1)
    expect(selected.mock.calls[0]![3].map(interval=>interval.sample.blockNumber)).toEqual([1,...numbers])
    expect(selected.mock.calls[0]![3].map(interval=>interval.sample.activityId)).not.toContain(accepted.samples[0]!.activityId)
  })

  it('uses actual candidate identities rather than a later complete sample and keeps a genuine signed subset exact',async()=>{
    const f=await fixture({openTool:true}),accepted=f.closeTool('signed'),original=accepted.samples
    f.finish(f.foreground())
    const current=f.measure(320,'positive'),fixed=input(f,current.contextMeasurementActivityId,original.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})))
    const observed=trace(f),whole=capturePrecheckEconomics(f.db,fixed);observed.stop()
    expect(whole.targets.map(target=>target.interval.sample.activityId)).toEqual(original.map(sample=>sample.activityId))
    expect(current.samples.map(sample=>sample.activityId)).not.toEqual(original.map(sample=>sample.activityId))
    expect(whole.waiting.Hkv).toEqual({status:'known',amount:0,knownSubtotal:0})
    expect(summarize(observed.queries).hPredecessors).toEqual([])
    const subset=capturePrecheckEconomics(f.db,{...fixed,targets:[fixed.targets[0]!]})
    expect(subset.waiting.Hkv).toEqual({status:'known',amount:10,knownSubtotal:10})
    expect(()=>capturePrecheckEconomics(f.db,{...fixed,targets:current.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))})).toThrow('selected current continuous sample')
  })

  it('keeps late accepted old-basis context/samples legal while conservatively declining the whole-current proof',async()=>{
    const {f,first}=await unprepared(1),held=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
    f.foreground() // A genuine independent call advances the SQL tail without adding raw.
    const newer=f.measure(),late=acceptPrecheck(f.db,{context:{basisActivityId:held.basisActivityId,dependsOnActivityId:held.dependsOnActivityId!,inputTokens:70000,controlOverrides:null},
      history:{measurementActivityId:first.foregroundHistoryMeasurementActivityId},blocks:[{blockNumber:blockNumber(2),sourceRepresentation:'raw',ratingActivityId:null,
        rawContextTokens:1000,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:500,prefixContextTokens:0}]}).acceptance
    expect(late.contextMeasurementActivityId).toBeGreaterThan(newer.contextMeasurementActivityId)
    expect(late.samples[0]!.basisActivityId).toBe(held.basisActivityId);expect(late.samples[0]!.activityId).toBeGreaterThan(late.contextMeasurementActivityId)
    const selected=vi.spyOn(selectedWaiting,'readSelectedWaitingSources'),source=capturePrecheckEconomics(f.db,input(f,late.contextMeasurementActivityId))
    expect(source.context.basisActivityId).toBe(held.basisActivityId);expect(source.rawEnd).toBe(held.rawEnd)
    expect(selected).toHaveBeenCalledTimes(1)
  })

  it('uses the existing E path on a fresh whole-current view, while a signed subset remains unknown with its original known subtotal',async()=>{
    const f=await fixture({openTool:true}),accepted=f.closeTool('signed'),targets=accepted.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId}))
    f.finish(f.foreground());f.unassociated()
    const fresh=f.measure(),fixed=input(f,fresh.contextMeasurementActivityId,targets),selected=vi.spyOn(selectedWaiting,'readSelectedWaitingSources')
    const observed=trace(f),whole=capturePrecheckEconomics(f.db,fixed);observed.stop()
    expect(selected).not.toHaveBeenCalled();expect(summarize(observed.queries).hPredecessors).toEqual([])
    expect(summarize(observed.queries).intervalEnumeration[0]!.rows).toBe(2)
    expect(whole.waiting).toEqual(transaction(f.db,false,()=>readCurrentWaiting(f.db,whole.basisActivityId,whole.quality.prices,readSessionStatistics(f.db))))
    expect(whole.waiting.Hkv).toEqual({status:'known',amount:0,knownSubtotal:0})
    const subset=capturePrecheckEconomics(f.db,{...fixed,targets:[targets[0]!]})
    expect(selected).toHaveBeenCalledTimes(1)
    expect(subset.waiting.Hkv).toEqual({status:'unknown',amount:null,knownSubtotal:10})
  })

  it('does not reconnect an old protected I after the real spanning tool has closed',async()=>{
    const f=await fixture({openTool:true}),closed=f.closeTool('positive')
    expect(()=>capturePrecheckEconomics(f.db,input(f,f.accepted.contextMeasurementActivityId,closed.samples.map(sample=>({blockNumber:sample.blockNumber,measurementActivityId:sample.activityId})))))
      .toThrow('crossed protection in the original input')
  })
})
