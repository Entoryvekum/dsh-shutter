import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,readFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { createAssistantMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { prepareReadCallInputSources } from '../../src/storage/accounting/call-references.js'
import { beginSummaryBatch,recordSummaryValidation,completeSummary } from '../../src/storage/maintenance/summary.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { activityBasis, activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import type { CallStart, ReadCallInputSources } from '../../src/storage/accounting/call-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'
import { createBlockStart } from '../../src/source/block-tag.js'

import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Isolated test-module constructor boundary; every selected instance/IO remains native.
const nativeSqlWorkers=vi.hoisted(()=>new Set<import('node:worker_threads').Worker>())
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlWorkers.add(worker) // Register before installing any per-instance method hook.
    worker.once('exit',()=>nativeSqlWorkers.delete(worker))
  })}
})

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained:unknown[]=[]

/** Real task/call/end/validation/summary commands; explicit controlled material isolates
 * this cold SQL graph/worker contract, not a real model invocation or Native reconstruction. */
async function fixture() {
  const f=await overviewFixture(),seal=f.sealed()
  const original=activityId(Number(f.db.prepare("SELECT activityId FROM raw_events WHERE eventType='system/message' ORDER BY activityId DESC LIMIT 1").get()!.activityId))
  f.ordinary(f.session.append('user/message',createBlockStart(2,Buffer.alloc(32,2).toString('base64url')),{surfaceOp:'append'}))
  const later=f.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'after original seal, before fixed task basis'}]}),{surfaceOp:'append'});f.ordinary(later)
  const capture=captureContext(f.db,{rawEnd:rawCut(f.session.seq),blockNumbers:[]}),task=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal.sealActivityId,basisActivityId:capture.basisActivityId,instruction:'summary instruction',blockNumbers:[blockNumber(1)]})!
  const start=(base:CallStart|null=null,replay:ActivityId|null=null)=>beginMaintenanceCall(f.db,{taskStartActivityId:task.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:base?.startActivityId??null,
    parts:replay===null ? [{sourceEventActivityId:original},{payload:'actual root instruction'}] : [{responseEndActivityId:replay},{payload:'repair increment'}],
    cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  const finish=(call:CallStart)=>finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'actual response'}],retainedToolCalls:[],
    replayMessage:createAssistantMessage({source:{provider:'p',model:'m'},content:[{type:'text',text:'actual response'}]}) as unknown as import("../../src/storage/primitives.js").JsonValue}}).acceptance
  const root=start(),prior=finish(root),repair=start(root,prior.endActivityId),end=finish(repair)
  const validation=recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
  const hash=String(f.db.prepare('SELECT hash FROM blocks WHERE number=1').get()!.hash)
  completeSummary(f.db,{batchStartActivityId:task.batchStartActivityId,results:[{blockNumber:blockNumber(1),acceptedAtValidationActivityId:validation.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(1,hash)}]})
  const directory=await mkdtemp(join(tmpdir(),'shutter-pending-input-graph-')),paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(f.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,changes:unknown[]=[],store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});await store.ready
  return {f,store,guard,changes,paths,root,repair,end,task,original,later,cut:rawCut(Number(f.db.prepare('SELECT endTagSeq FROM blocks WHERE number=1').get()!.endTagSeq)+1),async close(){
    const proof=await store.close()
    if(proof.release==='released') {await guard.release();await rm(directory,{recursive:true,force:true})}else retained.push({guard,store,directory})
    await f.close()
  }}
}

describe('actual RW selected local-pending input graph',()=>{
  it('reads a completed summary repair/base at the pending page bound, preserving its original cut rather than current raw or input basis',async()=>{
    const f=await fixture()
    try {
      const page=await f.store.readPendingCallCalculations({afterStartActivityId:null,limit:10}),basis=page.basisActivityId
      expect(page.items.some(item=>item.startActivityId===f.repair.startActivityId&&item.calculators.includes('local'))).toBe(true)
      const bytes=await readFile(f.paths.databasePath),input:ReadCallInputSources={startActivityIds:[f.repair.startActivityId,f.repair.startActivityId],basisActivityId:basis},actual=f.store.readCallInputSources(input)
      ;(input.startActivityIds as ActivityId[]).length=0
      ;(input as {basisActivityId:number}).basisActivityId=0
      const graph=await actual
      expect(graph.map(value=>value.startActivityId)).toEqual([f.repair.startActivityId,f.root.startActivityId])
      expect(graph.every(value=>value.purpose==='summary'&&value.rawEnd===f.cut&&value.basisActivityId===f.task.basisActivityId)).toBe(true)
      expect(graph[0]).toMatchObject({baseCallStartActivityId:f.root.startActivityId,parts:[{replayEndActivityId:graph[1]!.end!.activityId},{payloadId:expect.any(String)}]})
      expect(f.later.seq).toBeGreaterThanOrEqual(f.cut);expect(graph[1]).toMatchObject({parts:[{raw:{activityId:f.original}},{payloadId:expect.any(String)}]})
      expect(Object.isFrozen(graph[0]!.generationOptions)).toBe(true)
      await expect(f.store.readMaintenanceTaskPreparation({taskStartActivityId:f.task.batchStartActivityId})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(f.store.readCallInputSources({startActivityIds:[f.repair.startActivityId],basisActivityId:f.task.basisActivityId})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(f.store.readCallInputSources({startActivityIds:[],basisActivityId:activityBasis(basis+1000)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await f.store.readCallInputSources({startActivityIds:[],basisActivityId:basis})).toEqual([])
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {await expect(f.store.readCallInputSources({startActivityIds:[0 as ActivityId],basisActivityId:basis})).rejects.toThrow(TypeError);expect(posted).toBe(0)}finally {await post.join();post.restore()}
      expect(f.changes).toEqual([]);expect(await readFile(f.paths.databasePath)).toEqual(bytes)
      expect((await f.store.readIdentity()).sessionId).toBe('overview')
      // A later independent entry advances the real head without changing any original
      // input source. The pending page's bound remains valid; it is not an equality gate.
      await f.store.acceptProviderCallEntry({dependsOnActivityId:f.end.endActivityId,quantities:null})
      const count=f.changes.length
      expect((await f.store.readPendingCallCalculations({afterStartActivityId:null,limit:10})).basisActivityId).toBeGreaterThan(basis)
      expect(await f.store.readCallInputSources({startActivityIds:[f.repair.startActivityId],basisActivityId:basis})).toEqual(graph)
      expect(f.changes).toHaveLength(count)
    } finally {await f.close()}
  })

  it.each(['base-parent','raw-cut'] as const)('fails actual selected graph damage without repairs or partial metadata (%s)',async damage=>{
    const f=await fixture()
    try {
      const page=await f.store.readPendingCallCalculations({afterStartActivityId:null,limit:10}),db=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false,readBigInts:true})
      try {
        if(damage==='base-parent') db.prepare('DELETE FROM activities WHERE activityId=?').run(f.root.startActivityId)
        else {
          // Actual later message is <= original task basis but outside original seal cut.
          const id=db.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(f.later.seq)!.activityId!
          db.prepare('DELETE FROM maintenance_input_parts WHERE callStartActivityId=? AND ordinal=0').run(f.root.startActivityId)
          db.prepare('INSERT INTO maintenance_input_parts VALUES (?,0,?,NULL,NULL)').run(f.root.startActivityId,id)
        }
      }finally {db.close()}
      const bytes=await readFile(f.paths.databasePath)
      await expect(f.store.readCallInputSources({startActivityIds:[f.repair.startActivityId],basisActivityId:page.basisActivityId})).rejects.toThrow(damage==='base-parent' ? 'same-task replay source' : 'original task cut')
      const closed=await f.store.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(f.changes).toEqual([]);expect(await readFile(f.paths.databasePath)).toEqual(bytes)
    } finally {await f.close()}
  })

  it('fixes exact roots and bound before IO, deduplicating without changing first-root order',()=>{
    const input={startActivityIds:[activityId(2),activityId(1),activityId(2)],basisActivityId:activityBasis(3)},fixed=prepareReadCallInputSources(input)
    input.startActivityIds.length=0;expect(fixed.startActivityIds).toEqual([2,1])
    for(const bad of [null,{}, {...input,startActivityIds:null},{...input,basisActivityId:-1},{...input,extra:1}]) expect(()=>prepareReadCallInputSources(bad as ReadCallInputSources)).toThrow(TypeError)
  })
})
