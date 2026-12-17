import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm,readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { accountingFixture } from './accounting-fixture.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginSummaryBatch } from '../../src/storage/maintenance/summary.js'
import { prepareReconstructionFact } from '../../src/storage/reconstruction/reconstruction-ingress.js'
import { captureReconstructionSource,readReconstructionSourceBatch } from '../../src/storage/reconstruction/target-reconstruction-sources.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import type { MaintenanceResponse } from '../../src/storage/accounting/call-types.js'

const {openReconstructionSource}=await import(new URL('../../dist/storage/reconstruction/reconstruction-source.js',import.meta.url).href) as typeof import('../../src/storage/reconstruction/reconstruction-source.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const unknown={streamOutcome:{error:{code:'TRANSPORT',message:'incomplete actual public response'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}
const removedEvidence={...unknown,streamOutcome:{...unknown.streamOutcome,responseEvidence:{lineage:'unknown',providerUsage:null}}}
function fixture(kind:'known'|'unknown'|'no-pull'='known') {
  const f=accountingFixture(),seal=activityId(Number(f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
  const batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:f.input().context.basisActivityId,instruction:'fixed source',blockNumbers:[blockNumber(1)]})!
  const call=beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual source input'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const ended=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:kind==='known' ? 'complete' : 'error',pullObserved:kind==='no-pull' ? false : null,
    response:kind==='known' ? {streamOutcome:{finish:{kind:'stop'}},assembledResponse:[],retainedToolCalls:[],replayMessage:null} : unknown}).acceptance
  const boundary=captureReconstructionSource(f.db,{rawEnd:rawCut(f.session.seq)})
  const request={kind:'prefix' as const,boundary,afterActivityId:activityBasis(call.startActivityId),limit:1}
  const read=()=>readReconstructionSourceBatch(f.db,request)
  function damage(response:MaintenanceResponse=unknown) {
    // Deliberate corruption of an immutable accepted response. No FK needs disabling here;
    // no validation references this response yet, and no construction uses this mechanism.
    f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(ended.endActivityId)
    f.db.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(ended.endActivityId,canonicalJson(response.streamOutcome),response.assembledResponse===null ? null : canonicalJson(response.assembledResponse),
      response.replayMessage===null ? null : canonicalJson(response.replayMessage),response.retainedToolCalls===null ? null : canonicalJson(response.retainedToolCalls))
  }
  return {...f,request,read,damage}
}
describe('reconstruction source public maintenance invariants',()=>{
  it('rejects an external contradictory fact in sole prepare without upgrading a legitimate historical NULL',()=>{
    const f=fixture()
    try {
      const source=f.read();if(source.kind!=='prefix') throw new Error('Expected actual prefix batch')
      const end=source.facts[0]!;if(end.kind!=='maintenance-call-end') throw new Error('Expected real call end')
      expect(()=>prepareReconstructionFact({...end,response:removedEvidence})).toThrow('Unexpected or missing maintenance response fields')
      // A returned invocation can genuinely lack a complete business response. Its
      // original end and NULL participation remain facts; task acceptance is separate.
      expect(prepareReconstructionFact({...end,response:unknown})).toMatchObject({endKind:'complete',response:unknown})
      expect(prepareReconstructionFact({...end,endKind:'error',pullObserved:null,response:unknown})).toMatchObject({pullObserved:null,response:unknown})
      expect(f.read()).toEqual(source)
    } finally {f.db.close()}
  })
  it('fails a real short source batch on stored unsupported private evidence without accepting facts or leaving a transaction',()=>{
    const f=fixture()
    try {
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      f.damage(removedEvidence)
      expect(()=>f.read()).toThrow('Unexpected or missing maintenance response fields')
      expect(f.db.isTransaction).toBe(false)
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      expect(f.db.prepare('SELECT endKind FROM maintenance_calls').get()!.endKind).toBe('complete')
    } finally {f.db.close()}
  })
  it.each([
    {streamOutcome:{usage:{inputTokens:0,outputTokens:0}},assembledResponse:null,replayMessage:null,retainedToolCalls:null},
    {streamOutcome:{finish:{kind:'stop'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null},
    {streamOutcome:{},assembledResponse:[],replayMessage:null,retainedToolCalls:null},
  ] as MaintenanceResponse[])('rejects contradictory no-pull material before target acceptance and from the real source transaction %j',response=>{
    const f=fixture('no-pull')
    try {
      const source=f.read();if(source.kind!=='prefix') throw new Error('Expected actual prefix batch')
      const end=source.facts[0]!;if(end.kind!=='maintenance-call-end') throw new Error('Expected actual end')
      const before=f.db.prepare('SELECT * FROM call_accounting_counts').all(),activities=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>prepareReconstructionFact({...end,response})).toThrow('No-pull maintenance termination')
      // This legal historical NULL remains NULL even though new Finish would normalize
      // the same actual response to true. No E stage or accepted field is rewritten.
      expect(prepareReconstructionFact({...end,pullObserved:null,response})).toMatchObject({pullObserved:null,response})
      expect(f.read()).toEqual(source)
      f.damage(response)
      expect(()=>f.read()).toThrow('No-pull maintenance termination')
      expect(f.db.isTransaction).toBe(false)
      expect(f.db.prepare('SELECT * FROM call_accounting_counts').all()).toEqual(before)
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(activities)
      expect(f.db.prepare('SELECT endPullObserved FROM maintenance_calls').get()!.endPullObserved).toBe(0n)
    } finally {f.db.close()}
  })
  it.each(['known','unknown','no-pull'] as const)('uses the actual source worker and close proof for %s source material',async kind=>{
    const f=fixture(kind),directory=await mkdtemp(join(tmpdir(),'shutter-reconstruction-lineage-'))
    let resource:ReconstructionSourceResource|undefined,guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      if(kind==='known') f.damage(removedEvidence)
      if(kind==='no-pull') f.damage({streamOutcome:{usage:{inputTokens:0,outputTokens:0}},assembledResponse:null,replayMessage:null,retainedToolCalls:null})
      const paths=sessionPaths(await materializeStorageRoot(directory),'accounting');await backup(f.db,paths.databasePath)
      const bytes=await readFile(paths.databasePath)
      guard=(await tryAcquireTargetGuard(paths,false))!
      resource=openReconstructionSource({guard,role:'database',meterSignature:'meter'});await resource.ready
      if(kind!=='unknown') {
        await expect(resource.readReconstructionSourceBatch(f.request)).rejects.toMatchObject({name:'TypeError',message:kind==='known'
          ? 'Unexpected or missing maintenance response fields' : 'No-pull maintenance termination contradicts actual provider response material'})
        const closed=await resource.closed
        expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      } else {
        const batch=await resource.readReconstructionSourceBatch(f.request)
        if(batch.kind!=='prefix') throw new Error('Expected actual prefix batch')
        expect(batch.facts).toHaveLength(1)
        expect(batch.facts[0]).toMatchObject({kind:'maintenance-call-end',endKind:'error',pullObserved:null,response:unknown})
        expect(await resource.close()).toEqual({release:'released',errors:[]})
      }
      expect(await readFile(paths.databasePath)).toEqual(bytes)
      expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {await resource?.close();await guard?.release();f.db.close();await rm(directory,{recursive:true,force:true})}
  })
})
