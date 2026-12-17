import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,readFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantStreamAccumulator, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { controlOverrides } from './control-overrides-fixture.js'
import { projectStatusBlock } from '../../src/ui/host-status.js'
import { describe,expect,it,vi } from 'vitest'
import { readOverview } from '../../src/storage/reads/overview.js'
import { readBlock,readBlocks,captureContext } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { activityBasis, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { SessionReadStore as ReadStore } from '../../src/storage/session-read-store.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained:unknown[]=[]

/** Actual sources/writers with explicit measured counterparts, not Native or model claims. */
async function samples(firstSample=true) {
  const f=await overviewFixture(),seal=f.sealed(),capture=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
  const context={basisActivityId:capture.basisActivityId,dependsOnActivityId:capture.dependsOnActivityId!,controlOverrides:null,inputTokens:200}
  const first=firstSample?acceptPrecheck(f.db,{context,history:{measurementActivityId:seal.foregroundHistoryMeasurementActivityId},blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,
    rawContextTokens:80,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:100,prefixContextTokens:5}]}).acceptance.samples[0]!:null
  const unprepared=readBlock(f.db,{number:blockNumber(1)})!
  const batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal.sealActivityId,basisActivityId:capture.basisActivityId,instruction:'actual summary instruction',blockNumbers:[blockNumber(1)]})!
  const call=beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'complete records'}],retainedToolCalls:null,replayMessage:null}}).acceptance
  const checked=recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
  const hash=String(f.db.prepare('SELECT hash FROM blocks WHERE number=1').get()!.hash)
  const complete=completeSummary(f.db,{batchStartActivityId:batch.batchStartActivityId,results:[{blockNumber:blockNumber(1),acceptedAtValidationActivityId:checked.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(1,hash)}]}).acceptance
  const prepared=()=>acceptPrecheck(f.db,{context,history:{measurementActivityId:seal.foregroundHistoryMeasurementActivityId},blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:complete.completionActivityId,
    rawContextTokens:80,reducedContextTokens:30,minimalContextTokens:10,hiddenContextTokens:100,prefixContextTokens:5}]}).acceptance.samples[0]!
  return {f,first,prepared,seal,unprepared,context}
}

describe('same-view SQL status clock, H and actual samples',()=>{
  it('keeps complete evidence ahead of a later accepted old raw-only sample without altering volume',async()=>{
    const {f,first,prepared,seal,context}=await samples()
    try {
      const complete=prepared(),before=readOverview(f.db)
      const late=acceptPrecheck(f.db,{context:{...context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:{measurementActivityId:seal.foregroundHistoryMeasurementActivityId},
        blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:90,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:100,prefixContextTokens:5}]}).acceptance.samples[0]!
      expect(late.activityId).toBeGreaterThan(complete.activityId)
      expect(late.basisActivityId).toBeLessThan(complete.activityId)
      const selected=readBlock(f.db,{number:blockNumber(1)})!
      expect(selected.sample).toEqual(complete);expect(selected.volumeMeasurementActivityId).toBeNull()
      expect(readOverview(f.db).volume).toEqual(before.volume)
      expect(f.db.prepare('SELECT rawContextTokens FROM block_measurements WHERE activityId=?').get(first!.activityId)!.rawContextTokens).toBe(80n)
      const queries:string[]=[],prepare=f.db.prepare.bind(f.db),spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {readBlock(f.db,{number:blockNumber(1)})}finally{spy.mockRestore()}
      expect(queries.some(sql=>sql.includes('ORDER BY sample.activityId DESC LIMIT 1')&&!sql.includes('reducedContextTokens IS NOT NULL'))).toBe(false)
    }finally{await f.close()}
  })
  it('preserves genuinely absent measurements after a legal summary without inventing raw or summary counts',async()=>{
    const {f}=await samples(false)
    try {
      const block=readBlock(f.db,{number:blockNumber(1)})!
      expect(block.summary).not.toBeNull();expect(block.sample).toBeNull()
      expect(projectStatusBlock(block,readOverview(f.db).foregroundHistory)).toMatchObject({prepared:true,rawTokens:undefined,reducedTokens:undefined,minimalTokens:undefined})
      expect(f.db.prepare('SELECT COUNT(*) n FROM block_measurements').get()!.n).toBe(0n)
      expect(readOverview(f.db).volume).toEqual({pendingTokens:0,pendingMeasurements:0})
    }finally{await f.close()}
  })
  it('cold-reads raw evidence after summary consumption through an actual read-only worker',async()=>{
    const {f,first}=await samples(),directory=await mkdtemp(join(tmpdir(),'shutter-raw-status-')),paths=sessionPaths(await materializeStorageRoot(directory),'overview')
    await backup(f.db,paths.databasePath)
    const guard=(await tryAcquireTargetGuard(paths,false))!,reader=SessionReadStore.open({guard,meterSignature:'overview-meter'})
    try {
      await reader.ready
      const block=await reader.readBlock({number:blockNumber(1)})
      expect(block!.sample).toEqual(first);expect(block!.summary).not.toBeNull();expect(block!.volumeMeasurementActivityId).toBeNull()
      expect(projectStatusBlock(block!,(await reader.readOverview()).foregroundHistory)).toMatchObject({rawTokens:-20,reducedTokens:undefined,minimalTokens:undefined,sample:first})
      expect((await reader.readOverview()).volume).toEqual({pendingTokens:0,pendingMeasurements:0})
    }finally{const closed=await reader.close();if(closed.release==='released'){await guard.release();await rm(directory,{recursive:true,force:true})}else retained.push({reader,guard,directory});await f.close()}
  })
  it('keeps summary addresses separate from unavailable four-tier evidence and the fixed signed first volume',async()=>{
    const {f,first,prepared,unprepared}=await samples()
    try {
      const before=readBlock(f.db,{number:blockNumber(1)})!
      expect(before.summary).not.toBeNull();expect(before.sample).toEqual(first)
      expect(before.sample!.reducedContextTokens).toBeNull();expect(before.sample!.minimalContextTokens).toBeNull()
      expect(unprepared.sample).toEqual(first);expect(unprepared.sample!.rawContextTokens-unprepared.sample!.hiddenContextTokens).toBe(-20)
      expect(before.volumeMeasurementActivityId).toBeNull() // Only the statistical responsibility was consumed.
      const latest=prepared(),after=readBlock(f.db,{number:blockNumber(1)})!,overview=readOverview(f.db),page=readBlocks(f.db,{afterNumber:null,limit:2})
      expect(after.sample).toEqual(latest);expect(after.volumeMeasurementActivityId).toBeNull();expect(unprepared.sample).toEqual(first)
      expect(after.sample!.reducedContextTokens!-after.sample!.hiddenContextTokens).toBe(-70)
      expect(after.sample!.minimalContextTokens!-after.sample!.hiddenContextTokens).toBe(-90)
      expect(overview.volume.pendingTokens).toBe(0) // The actual summary consumed the original signed -20 once.
      expect(overview.acceptedRawEnd).toBe(f.session.seq);expect(page.basisActivityId).toBe(overview.basisActivityId)
      expect(page.foregroundHistory).toEqual(overview.foregroundHistory)
      expect(overview.foregroundHistory!.reading.tokens).toBe(5000);expect(overview.quality.current!.inputTokens).toBe(200)
      expect(overview.waiting).toEqual({Hkv:{status:'known',amount:0,knownSubtotal:0},Hu:{status:'known',amount:0,knownSubtotal:0}})
    } finally {await f.close()}
  })

  it('reads original-group known H and a genuine missing-price E without inventing a plan or erasing its known subtotal',async()=>{
    const {f,prepared}=await samples()
    try {
      prepared();f.finish(f.fore())
      const known=readOverview(f.db);expect(known.waiting.Hkv).toEqual({status:'known',amount:5,knownSubtotal:5})
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'finish',reason:{kind:'stop'}}})
      acceptRaw(f.db,{kind:'unassociated-settlement',requestHeader:header,event:f.session.append('assistant/attempt',{turn:1,step:2,stream:[...stream.snapshot()]})})
      const prepare=f.db.prepare.bind(f.db),queries:string[]=[],spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      let value:ReturnType<typeof readOverview>
      try {value=readOverview(f.db)}finally {spy.mockRestore()}
      expect(value!.waiting.Hkv).toEqual({status:'unknown',amount:null,knownSubtotal:5});expect(value!.waiting.Hu).toEqual({status:'known',amount:0,knownSubtotal:0})
      const interval=queries.find(sql=>sql.includes('FROM economic_intervals AS interval'))!
      expect(queries.filter(sql=>sql===interval)).toHaveLength(1)
      expect(prepare('EXPLAIN QUERY PLAN '+interval).all().map(row=>String(row.detail)).join('\n')).toContain('economic_intervals_exit')
      expect(queries.some(sql=>/payloadJson|assembledResponseJson|controlOverridesJson/.test(sql))).toBe(false)
    } finally {await f.close()}
  })

  it.each(['prepared-as-volume','sample-parent'] as const)('rejects a damaged chosen source instead of using another sample (%s)',async damage=>{
    const {f,first,prepared}=await samples()
    try {
      const latest=prepared();f.db.exec('PRAGMA foreign_keys=OFF;PRAGMA ignore_check_constraints=ON')
      if(damage==='sample-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(latest.activityId)
      if(damage==='prepared-as-volume') {
        const row=f.db.prepare('SELECT * FROM blocks WHERE number=1').get()!
        f.db.prepare('DELETE FROM blocks WHERE number=1').run()
        f.db.prepare(`INSERT INTO blocks(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.entries({...row,volumeMeasurementActivityId:BigInt(latest.activityId)}).map(([,value])=>value))
      }
      expect(()=>readBlock(f.db,{number:blockNumber(1)})).toThrow(damage==='sample-parent' ? 'measurement/context parent' : 'preparation-volume sample')
    } finally {await f.close()}
  })

  it('fails a missing current volume sample instead of finding another row or returning zero',async()=>{
    const f=await overviewFixture()
    try {
      const seal=f.sealed(),capture=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]})
      const sample=acceptPrecheck(f.db,{context:{basisActivityId:capture.basisActivityId,dependsOnActivityId:capture.dependsOnActivityId!,inputTokens:100,controlOverrides:null},history:{measurementActivityId:seal.foregroundHistoryMeasurementActivityId},
        blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,rawContextTokens:90,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:100,prefixContextTokens:0}]}).acceptance.samples[0]!
      expect(readBlock(f.db,{number:blockNumber(1)})!.sample).toEqual(sample)
      f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM block_measurements WHERE activityId=?').run(sample.activityId)
      expect(()=>readBlock(f.db,{number:blockNumber(1)})).toThrow('preparation-volume sample')
    } finally {await f.close()}
  })

  it('has an indexed no-E path without all-member/history/response reads and fails a missing selected raw-tail parent',async()=>{
    const f=await overviewFixture()
    try {
      for(let i=0;i<32;i++) f.finish(f.fore(),100,false)
      f.finish(f.fore())
      const prepare=f.db.prepare.bind(f.db),queries:string[]=[],spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {expect(readOverview(f.db).waiting.Hkv.amount).toBe(0)}finally {spy.mockRestore()}
      expect(queries.some(sql=>sql.includes('FROM economic_intervals'))).toBe(false)
      const probe=queries.find(sql=>sql.startsWith('SELECT eventActivityId FROM foreground_settlements WHERE hasBillingEvidence=1'))!
      expect(prepare('EXPLAIN QUERY PLAN '+probe).all(1_000_000).map(row=>String(row.detail)).join('\n')).toContain('foreground_settlements_unclassified')
      const group=queries.find(sql=>sql.startsWith('SELECT history.*,actual.kind'))!
      expect(prepare('EXPLAIN QUERY PLAN '+group).all(readOverview(f.db).prices[0]!.activityId,0,1_000_000).map(row=>String(row.detail)).join('\n')).toMatch(/SEARCH history USING INDEX foreground_waiting_history_tail \(priceActivityId=\? AND tierOrdinal=\? AND activityId<\?\)/)
      const actual=f.db.prepare('SELECT eventActivityId FROM foreground_settlements ORDER BY eventActivityId DESC LIMIT 1').get()!.eventActivityId!
      f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM raw_events WHERE activityId=?').run(actual)
      expect(()=>readOverview(f.db)).toThrow('Waiting tail lost its actual raw source')
    } finally {await f.close()}
  })

  it('preserves a genuinely missing clock and absent samples as null on an initialized empty source',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-empty-status-')),paths=sessionPaths(await materializeStorageRoot(directory),'empty-status'),guard=(await tryAcquireTargetGuard(paths,false))!,changes:unknown[]=[]
    const store=SessionStore.initialize({guard,meterSignature:'status-meter',onCommitted:change=>changes.push(change)},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:0,outputPrice:0}]}}]})
    try {
      await store.ready;const count=changes.length,overview=await store.readOverview(),page=await store.readBlocks({afterNumber:null,limit:2})
      expect(overview.acceptedRawEnd).toBe(0);expect(overview.foregroundHistory).toBeNull();expect(page.foregroundHistory).toBeNull();expect(page.blocks).toEqual([])
      expect(overview.waiting).toEqual({Hkv:{status:'known',amount:0,knownSubtotal:0},Hu:{status:'known',amount:0,knownSubtotal:0}});expect(changes).toHaveLength(count)
    } finally {
      if((await store.close()).release==='released') {await guard.release();await rm(directory,{recursive:true,force:true})}else retained.push({guard,store,directory})
    }
  })

  it('reads RW/RO through the real worker, accepts a later lower clock, and preserves historical sample references',async()=>{
    const {f,first,prepared}=await samples(),latest=prepared(),directory=await mkdtemp(join(tmpdir(),'shutter-status-sql-')),paths=sessionPaths(await materializeStorageRoot(directory),'overview')
    await backup(f.db,paths.databasePath)
    const guard=(await tryAcquireTargetGuard(paths,false))!,resources:(Store|ReadStore)[]=[],changes:unknown[]=[]
    const open=()=>{const value=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});resources.push(value);return value}
    try {
      const store=open();await store.ready
      const overview=await store.readOverview(),page=await store.readBlocks({afterNumber:null,limit:5})
      expect(page.foregroundHistory).toEqual(overview.foregroundHistory);expect(page.blocks[0]!.volumeMeasurementActivityId).toBeNull();expect(page.blocks[0]!.sample).toEqual(latest)
      expect(page.blocks[0]!.sample).not.toBeNull();expect(Object.isFrozen(page.blocks[0]!.sample)).toBe(true);expect(changes).toEqual([])
      await expect(store.readBlocks({afterNumber:null,limit:0})).rejects.toThrow(TypeError)
      expect(await store.close()).toEqual({release:'released',errors:[]})
      const bytes=await readFile(paths.databasePath),ro=SessionReadStore.open({guard,meterSignature:'overview-meter'});resources.push(ro);await ro.ready
      expect(await ro.readOverview()).toEqual(overview);expect(await ro.readBlocks({afterNumber:null,limit:5})).toEqual(page)
      expect(await ro.close()).toEqual({release:'released',errors:[]});expect(await readFile(paths.databasePath)).toEqual(bytes)
      const reopened=open();await reopened.ready
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});await reopened.acceptRaw({kind:'ordinary',event:header})
      const capture=await reopened.captureContext({rawEnd:rawCut(header.seq+1),blockNumbers:[]})
      await reopened.acceptPrecheck({context:{basisActivityId:capture.basisActivityId,dependsOnActivityId:capture.dependsOnActivityId!,inputTokens:220,controlOverrides:null},
        history:{dependsOnActivityId:capture.dependsOnActivityId!,reading:{tokens:4999,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(header.seq+1),anchorOffset:0}},blocks:[]})
      const count=changes.length,after=await reopened.readBlocks({afterNumber:null,limit:5}),newOverview=await reopened.readOverview()
      expect(after.foregroundHistory!.reading.tokens).toBe(4999);expect(after.foregroundHistory!.activityId).toBeGreaterThan(page.foregroundHistory!.activityId)
      expect(newOverview.acceptedRawEnd).toBe(header.seq+1);expect(newOverview.foregroundHistory).toEqual(after.foregroundHistory)
      expect(after.blocks[0]!.volumeMeasurementActivityId).toBeNull();expect(after.blocks[0]!.sample).toEqual(latest);expect(changes).toHaveLength(count)
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM activities WHERE activityId=?').run(after.foregroundHistory!.activityId)}finally {corrupt.close()}
      await expect(reopened.readBlocks({afterNumber:null,limit:5})).rejects.toThrow('Foreground history lost its actual')
      const closed=await reopened.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
    } finally {
      let released=true;for(const resource of resources) if((await resource.close()).release!=='released') released=false
      if(released) {await guard.release();await rm(directory,{recursive:true,force:true})}else retained.push({guard,resources,directory})
      await f.close()
    }
  })
})
