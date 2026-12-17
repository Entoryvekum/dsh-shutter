import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { describe,expect,it,vi } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId } from '../../src/storage/primitives.js'
import type { CapturePrecheckEconomics } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { decisionTaskFixture } from './decision-task-fixture.js'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'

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
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained:unknown[]=[]
async function fixture() {
  const f=await decisionTaskFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-precheck-economics-')),paths=sessionPaths(await materializeStorageRoot(directory),f.paths.sessionId)
  await backup(f.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,changes:StoreCommit[]=[],stores:Store[]=[]
  const open=()=>{const store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted:change=>changes.push(change)});stores.push(store);return store}
  const input:CapturePrecheckEconomics={contextMeasurementActivityId:f.accepted.contextMeasurementActivityId,schedulingRoute:f.input.schedulingRoute,targets:f.input.targets,planInputTokens:50,liveReferences:[]}
  return {f,paths,guard,changes,open,input,async close(expectedDiagnostic?:RegExp){const closures=await Promise.all(stores.map(store=>store.close()));if(closures.some(value=>value.release!=='released')) {retained.push({f,guard,stores,directory,closures});throw new Error('Unexpected unproven formal worker owner')}
    await guard.release();await f.close();await rm(directory,{recursive:true,force:true})
    if(expectedDiagnostic===undefined) expect(closures.every(value=>value.errors.length===0)).toBe(true)
    else expect(closures.flatMap(value=>value.errors).some(error=>error instanceof Error&&expectedDiagnostic.test(error.message))).toBe(true)}}
}

describe('actual RW-only precheck economics and fixed action IPC',()=>{
  it('detaches ingress before issue, drains the actual cancelled read and close, then reopens unchanged without facts or notifications',async()=>{
    const f=await fixture()
    try {
      const store=f.open();await store.ready
      const input=structuredClone(f.input),actual=store.capturePrecheckEconomics(input),caller=new AbortController(),waiter=waitForExecution(actual,caller.signal)
      Object.assign(input.targets[0]!,{blockNumber:99});Object.assign(input.schedulingRoute,{provider:'mutated'})
      caller.abort(new Error('only waiter cancelled'));await expect(waiter).rejects.toThrow('only waiter cancelled')
      const closing=store.close(),value=await actual
      expect(value.schedulingRoute.provider).toBe('p');expect(value.targets.map(target=>target.interval.sample.blockNumber)).toEqual([1,2]);expect(Object.isFrozen(value.targets[0]!.interval.sample)).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]});expect(await store.closed).toEqual({release:'released',errors:[]});expect(f.changes).toEqual([])
      const again=f.open();await again.ready;expect(await again.capturePrecheckEconomics(f.input)).toEqual(value)
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const invalid=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {await expect(again.capturePrecheckEconomics({...f.input,targets:[]})).rejects.toThrow(TypeError);expect(posted).toBe(0)} finally {await invalid.join();invalid.restore()}
      await expect(again.capturePrecheckEconomics({...f.input,contextMeasurementActivityId:activityId(1)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await again.readIdentity()).sessionId).toBe(f.paths.sessionId);expect(f.changes).toEqual([])
      expect(await again.close()).toEqual({release:'released',errors:[]})
      const check=new DatabaseSync(f.paths.databasePath,{readOnly:true,readBigInts:true})
      try {expect(check.prepare('SELECT COUNT(*) n FROM activities').get()).toEqual(f.f.db.prepare('SELECT COUNT(*) n FROM activities').get());expect(check.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(0n)} finally {check.close()}
    } finally {await f.close()}
  })

  it('reserves capture and Native wait together so later price/raw/summary work cannot enter the original economic view',async()=>{
    const f=await fixture(),ordered=new OrderedSession(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
    try {
      const store=f.open();await store.ready;let later=false
      const actual=ordered.reserve(()=>f.input,async input=>{
        const first=await store.capturePrecheckEconomics(input);entered.resolve();await release.promise
        expect(later).toBe(false);expect(await store.capturePrecheckEconomics(input)).toEqual(first);return first
      })
      await entered.promise
      const future=ordered.reserve(()=>undefined,async()=>{later=true;return store.beginForegroundCall({route:{provider:'p',model:'m'},price:{fixedCost:999,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:2,missPrice:3,outputPrice:1}]},inputBasisActivityId:(await store.readOverview()).basisActivityId,
        generationOptions:{},inputOverride:null,actualInputTokens:300,cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})})
      expect(later).toBe(false);release.resolve();const before=await actual;await future
      const after=await store.capturePrecheckEconomics(f.input)
      expect(after.context).toEqual(before.context);expect(after.rawEnd).toBe(before.rawEnd);expect(after.basisActivityId).toBeGreaterThan(before.basisActivityId)
      expect(before.tier.input.price!.fixedCost).toBe(0);expect(after.tier.input.price!.fixedCost).toBe(999)
    } finally {release.resolve();await ordered.close();await f.close()}
  })

  it('fails a promised selected parent after ready and still proves real Native close plus worker exit',async()=>{
    const f=await fixture()
    try {
      const store=f.open();await store.ready
      const corrupt=new DatabaseSync(f.paths.databasePath,{readBigInts:true})
      try {corrupt.exec('PRAGMA foreign_keys=OFF');corrupt.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=1').run(f.f.accepted.samples[0]!.ratingActivityId!)} finally {corrupt.close()}
      await expect(store.capturePrecheckEconomics(f.input)).rejects.toMatchObject({name:'Error',message:expect.stringMatching(/rating|source/iu)})
      const closure=await store.close();expect(closure.release).toBe('released');expect(closure.errors.length).toBeGreaterThan(0)
      expect(await store.closed).toEqual(closure);expect(f.changes).toEqual([])
    } finally {await f.close(/rating|source/iu)}
  })

  it('preserves actual RO/source wire boundaries and existing healthy reads',async()=>{
    const f=await fixture();let released=true
    try {
      const ro=SessionReadStore.open({guard:f.guard,meterSignature:'decision-meter'})
      try {await ro.ready;expect('capturePrecheckEconomics' in ro).toBe(false)} finally {expect(await ro.close()).toEqual({release:'released',errors:[]})}
      for(const role of ['read-only','reconstruction-source'] as const) {
        const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{paths:f.paths,meterSignature:'decision-meter',role,...(role==='reconstruction-source' ? {fileRole:'database'} : {})}}),owner=ownConstructionWire(worker)
        try {
          expect(await owner.next()).toMatchObject({kind:'ready'});worker.postMessage({id:1,kind:'capture-precheck-economics',input:f.input})
          expect(await owner.next()).toMatchObject({kind:'failed',id:1,fatal:false,error:{name:'DomainCommandRejected'}})
          worker.postMessage({id:2,kind:'read-raw-refs',input:{fromSeq:0,toSeq:0}});expect(await owner.next()).toMatchObject({kind:'result',id:2,value:[]})
        } finally {const proof=await owner.close();if(!proof.released) {released=false;retained.push({f,worker,owner})}expect(proof).toEqual({released:true,code:0,errors:[]})}
      }
    } finally {if(released) await f.close()}
  })
})
