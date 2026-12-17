import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe,expect,it } from 'vitest'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { acceptPrecheck,projectFirstPreparationVolume,projectBlockExpiry } from '../../src/storage/maintenance/precheck.js'
import { ReconstructionFactReader } from '../../src/storage/reconstruction/reconstruction-facts.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { ReconstructionFact } from '../../src/storage/reconstruction/reconstruction-types.js'
import { accountingFixture } from './accounting-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'

const tail=(db:DatabaseSync)=>Number(db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
async function pair(after=false) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-sample-project-')),source=accountingFixture()
  if(after) source.installAfter()
  const path=join(directory,'target.sqlite');await backup(source.db,path)
  const target=new DatabaseSync(path,{readBigInts:true,enableForeignKeyConstraints:true})
  return {source,target,async close(){source.db.close();target.close();await rm(directory,{recursive:true,force:true})}}
}
function factsAfter(db:DatabaseSync,from:number):readonly ReconstructionFact[] {
  return transaction(db,false,()=>{const reader=new ReconstructionFactReader(db,tail(db));return db.prepare('SELECT activityId FROM activities WHERE activityId>? ORDER BY activityId').all(from).map(row=>reader.read(activityId(Number(row.activityId))))})
}
/** Only actual accepted measurement/expiry facts are installed with their source IDs. The
 * source's volume/waiting/current rows are never copied, and no accepting command is replayed. */
function install(target:DatabaseSync,facts:readonly ReconstructionFact[]) {
  for(const fact of facts) {
    target.prepare('INSERT INTO activities(activityId,kind,resultOfActivityId) VALUES (?,?,?)').run(fact.activityId,fact.kind,fact.resultOfActivityId)
    if(fact.kind==='foreground-history-measurement') target.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,?,?,?,?)').run(fact.activityId,fact.dependsOnActivityId,fact.tokens,fact.anchorStartSeq,fact.conversionBoundarySeq,fact.anchorOffset)
    else if(fact.kind==='local-measurement') {
      const m=fact.measurement
      target.prepare(`INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,controlOverridesJson,inputTokens,reasoningTokens,visibleOutputTokens,cacheRead,cacheWrite,priceActivityId,tierOrdinal,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId,decisionTaskStartActivityId)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(fact.activityId,m.kind,m.dependsOnActivityId,m.basisActivityId,m.controlOverrides===null ? null : canonicalJson(m.controlOverrides),m.inputTokens,m.reasoningTokens,m.visibleOutputTokens,m.cacheRead,m.cacheWrite,m.priceActivityId,m.tierOrdinal,m.foregroundHistoryMeasurementActivityId,m.baselineMeasurementActivityId,m.decisionTaskStartActivityId)
    } else if(fact.kind==='block-measurement') {
      const s=fact.sample
      target.prepare('INSERT INTO block_measurements VALUES (?,?,?,?,?,?,?,?,?)').run(s.activityId,s.blockNumber,s.contextMeasurementActivityId,s.ratingActivityId,s.rawContextTokens,s.reducedContextTokens,s.minimalContextTokens,s.hiddenContextTokens,s.prefixContextTokens)
      projectFirstPreparationVolume(target,s.activityId)
      if(fact.interval!==null) {
        // Installation is the retained real fact, not a target-current eligibility guess.
        const changes=new WaitingChanges(target,s.activityId);changes.install(s.blockNumber,s.activityId,s.ratingActivityId===null);changes.save()
      }
    } else if(fact.kind==='block-expiry') {
      target.prepare('INSERT INTO block_expiries VALUES (?,?,?,?)').run(fact.activityId,fact.blockNumber,fact.ratingActivityId,fact.foregroundHistoryMeasurementActivityId)
      projectBlockExpiry(target,fact.activityId)
    } else throw new Error('Unexpected test source kind '+fact.kind)
  }
}
function derived(db:DatabaseSync) {
  return {blocks:db.prepare('SELECT * FROM blocks ORDER BY number').all(),volume:db.prepare('SELECT * FROM preparation_volume').get(),stats:db.prepare('SELECT * FROM session_statistics').get(),
    waiting:db.prepare('SELECT * FROM foreground_waiting_history ORDER BY activityId').all(),intervals:db.prepare('SELECT * FROM economic_intervals ORDER BY measurementActivityId').all(),
    expiry:db.prepare('SELECT * FROM block_expiries ORDER BY activityId').all(),activities:db.prepare('SELECT * FROM activities ORDER BY activityId').all()}
}
describe('same-source sample and expiry projections',()=>{
  it.each([{raw:100,hidden:20,delta:80},{raw:10,hidden:30,delta:-20}])('preserves the actual first signed volume and real installation with raw $raw/hidden $hidden',async sample=>{
    const f=await pair()
    try {
      const before=tail(f.source.db),reading={blockNumber:blockNumber(1),sourceRepresentation:'raw' as const,ratingActivityId:null,rawContextTokens:sample.raw,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:sample.hidden,prefixContextTokens:0}
      const input={...f.source.input(),blocks:[reading]},accepted=acceptPrecheck(f.source.db,input).acceptance
      const facts=factsAfter(f.source.db,before)
      transaction(f.target,true,()=>install(f.target,facts))
      expect(derived(f.target)).toEqual(derived(f.source.db))
      expect(f.target.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:BigInt(sample.delta),pendingMeasurements:0n})
      expect(f.target.prepare('SELECT unpreparedWaitingTokens FROM session_statistics').get()!.unpreparedWaitingTokens).toBe(BigInt(Math.max(0,sample.delta)))
      const first=accepted.samples[0]!.activityId,old=tail(f.source.db)
      const next=acceptPrecheck(f.source.db,{...input,context:{...input.context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},blocks:[{...reading,rawContextTokens:200}]}).acceptance
      const laterFacts=factsAfter(f.source.db,old)
      transaction(f.target,true,()=>install(f.target,laterFacts))
      expect(next.samples[0]!.activityId).not.toBe(first);expect(next.intervals).toEqual([])
      expect(derived(f.target)).toEqual(derived(f.source.db))
      expect(f.target.prepare('SELECT volumeMeasurementActivityId FROM blocks WHERE number=1').get()!.volumeMeasurementActivityId).toBe(BigInt(first))
      expect(f.target.prepare('SELECT pendingTokens FROM preparation_volume').get()!.pendingTokens).toBe(BigInt(sample.delta))
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('projects the retained expiry without recalculating age or allocating IDs, keeping its original rating and clock',async()=>{
    const f=await pair(true)
    try {
      // Prior after/authorization are explicitly typed source counterparts from the shared
      // fixture. The new context/history/expiry below execute the actual precheck writer.
      const before=tail(f.source.db),input=f.source.input(),cut=rawCut(f.source.session.seq)
      acceptPrecheck(f.source.db,{...input,history:{dependsOnActivityId:input.context.dependsOnActivityId,reading:{tokens:20000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:cut,anchorOffset:0}},blocks:[]})
      const facts=factsAfter(f.source.db,before),expiry=facts.find(fact=>fact.kind==='block-expiry')!
      expect(expiry).toBeDefined()
      expect(()=>projectBlockExpiry(f.target,expiry.activityId)).toThrow('actual source transaction')
      transaction(f.target,true,()=>install(f.target,facts))
      expect(derived(f.target)).toEqual(derived(f.source.db))
      const current=derived(f.target)
      expect(()=>transaction(f.target,true,()=>projectBlockExpiry(f.target,expiry.activityId))).toThrow('already applied')
      expect(derived(f.target)).toEqual(current);expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await f.close()}
  })
  it('rejects a missing promised sample without changing counters or accepting a fabricated zero',async()=>{
    const f=await pair()
    try {
      const before=derived(f.target)
      expect(()=>projectFirstPreparationVolume(f.target,activityId(9999))).toThrow('actual sample transaction')
      expect(()=>transaction(f.target,true,()=>projectFirstPreparationVolume(f.target,activityId(9999)))).toThrow('actual sealed sample')
      expect(derived(f.target)).toEqual(before)
    } finally {await f.close()}
  })
})
