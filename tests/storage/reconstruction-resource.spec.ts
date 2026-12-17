import { fixtureDirectory } from '../fixture-directory.js'
import { backup,DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir,mkdtemp,readdir,readFile,rename,rm,writeFile } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describe,expect,it,vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { activityBasis, rawCut } from '../../src/storage/primitives.js'
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import type { StoreResponse } from "../../src/storage/core/command-protocol.js"
import type { SessionStoreResource, SessionPaths, StoreCommit } from '../../src/storage/core/store-types.js'

import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Only this test module observes actual SQL Workers; no prototype or backend is replaced.
const nativeSqlBoundary=vi.hoisted(()=>({active:new Map<import('node:worker_threads').Worker,string>(),acquisitions:0}))
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlBoundary.active.set(worker,args[1]?.workerData.role);nativeSqlBoundary.acquisitions++
    worker.once('exit',()=>nativeSqlBoundary.active.delete(worker))
  })}
})

const {openReconstructionSource}=await import(new URL('../../dist/storage/reconstruction/reconstruction-source.js',import.meta.url).href) as typeof import('../../src/storage/reconstruction/reconstruction-source.js')
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

/** A real complete source copied only to isolate file/guard ownership in these tests.
 * This is not a production fork, target constructor or a DSH publication assertion. */
async function fixture() {
  const source=await applicationsFixture({count:1}),directory=await mkdtemp(join(tmpdir(),'shutter-reconstruction-resource-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),source.paths.sessionId);await backup(source.db,paths.databasePath)
  const first=(await tryAcquireTargetGuard(paths,false))!;await first.release()
  const guard=(await tryAcquireTargetGuard(paths,true))!,resources:SessionStoreResource[]=[],changes:StoreCommit[]=[]
  function open(role:'database'|'recovery'='database') {const reader=openReconstructionSource({guard,role,meterSignature:'decision-meter'});resources.push(reader);return reader}
  function writable() {const store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted:change=>changes.push(change)});resources.push(store);return store}
  function normal() {const reader=SessionReadStore.open({guard,meterSignature:'decision-meter'});resources.push(reader);return reader}
  return {source,directory,paths,guard,open,writable,normal,changes,async dispose(){await Promise.all(resources.map(resource=>resource.close()));await guard.release();await source.close();await rm(directory,{recursive:true,force:true})}}
}
async function bytes(directory:string) {return Object.fromEntries(await Promise.all((await readdir(directory)).sort().map(async name=>[name,(await readFile(join(directory,name))).toString('base64')])))}
/** Internal protocol test only; production source resources have no wire method/URL option. */
function direct(paths:SessionPaths,extra:object={}) {
  const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{paths,meterSignature:'decision-meter',role:'reconstruction-source',fileRole:'database',...extra}})
  const started=Promise.withResolvers<StoreResponse>(),closed=Promise.withResolvers<StoreResponse>(),pending=new Map<number,ReturnType<typeof Promise.withResolvers<StoreResponse>>>(),exit=once(worker,'exit')
  void started.promise.catch(()=>undefined);void closed.promise.catch(()=>undefined)
  worker.on('message',(response:StoreResponse)=>{
    if(response.kind==='ready'||response.kind==='open-failed') started.resolve(response)
    if(response.kind==='database-closed') closed.resolve(response)
    if(response.kind==='result'||response.kind==='failed') {pending.get(response.id)?.resolve(response);pending.delete(response.id)}
  })
  worker.on('error',cause=>{started.reject(cause);closed.reject(cause);for(const value of pending.values()) value.reject(cause)})
  return {started:started.promise,closed:closed.promise,request(request:{id:number;kind:string;input?:unknown}) {const wait=Promise.withResolvers<StoreResponse>();pending.set(request.id,wait);worker.postMessage(request);return wait.promise},async close(){if(worker.threadId!==-1) worker.postMessage({kind:'close'});await exit}}
}

describe('actual fixed-role reconstruction source resources',()=>{
  it('exposes only the narrow source methods, freezes actual worker selections, drains issued reads and reopens without a byte or notification change',async()=>{
    const f=await fixture()
    try {
      const before=await bytes(f.directory),source=f.open(),identity=await source.ready
      expect(identity.enrollmentActivityId).not.toBeNull()
      for(const key of ['readOverview','readIdentity','readBlocks','adoptBefore','acceptReplacement','captureContext','initialize','release']) expect(key in source).toBe(false)
      const input={rawEnd:rawCut(f.source.session.seq)},captured=source.captureReconstructionSource(input);input.rawEnd=rawCut(0)
      const boundary=await captured;expect(boundary.C).toBe(f.source.session.seq)
      const request={kind:'prefix' as const,boundary:structuredClone(boundary),afterActivityId:activityBasis(0),limit:3},actual=source.readReconstructionSourceBatch(request)
      request.limit=0;(request.boundary as {T:number}).T=0
      const page=await actual;expect(page).toMatchObject({kind:'prefix',boundary,facts:expect.any(Array),hasMore:true})
      expect(page.kind==='prefix'&&page.facts).toHaveLength(3);expect(Object.isFrozen(page)).toBe(true)
      const task=Number(f.source.db.prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE startActivityId=?').get(f.source.call.startActivityId)!.taskStartActivityId)
      const roots=[task] as import("../../src/storage/primitives.js").ActivityId[],continuation=source.readReconstructionSourceBatch({kind:'summary-continuation',boundary,batchStartActivityIds:roots});roots[0]=99999 as never
      expect(await continuation).toMatchObject({kind:'summary-continuation',facts:expect.arrayContaining([expect.objectContaining({kind:'summary-batch-start',activityId:task,blockNumbers:[1]})])})
      const starts=[f.source.call.startActivityId],prices=source.readReconstructionSourceBatch({kind:'original-prices',boundary,callStartActivityIds:starts});starts[0]=99999 as never
      expect(await prices).toMatchObject({kind:'original-prices',bindings:[{callStartActivityId:f.source.call.startActivityId,priceActivityId:f.source.call.originalPriceActivityId}]})
      const payload=String(f.source.db.prepare('SELECT instructionPayloadId FROM summary_batches LIMIT 1').get()!.instructionPayloadId)
      expect(await source.readPayloads({payloadIds:[payload]})).toEqual([{payloadId:payload,value:'original summary instruction'}])
      const root=source.readReconstructionSourceBatch({kind:'initialization-root',boundary}),closing=source.close()
      expect(source.close()).toBe(closing);expect(closing).toBe(source.closed)
      expect(await root).toMatchObject({kind:'initialization-root',root:{enrollment:{activityId:identity.enrollmentActivityId}}})
      expect(await closing).toEqual({release:'released',errors:[]})
      await expect(source.captureReconstructionSource(input)).rejects.toThrow('closing')
      const reopened=f.open();await reopened.ready
      expect(await reopened.captureReconstructionSource({rawEnd:boundary.C})).toEqual(boundary)
      await reopened.close();expect(await bytes(f.directory)).toEqual(before);expect(f.changes).toEqual([])
    } finally {await f.dispose()}
  })

  it('reads only the authoritative recovery role and does not make ordinary RO or source database roles bypass recovery',async()=>{
    const f=await fixture()
    try {
      await rename(f.paths.databasePath,f.paths.recoveryPath);await writeFile(f.paths.databasePath,'non-authoritative interrupted product')
      const before=await bytes(f.directory),source=f.open('recovery'),identity=await source.ready
      const boundary=await source.captureReconstructionSource({rawEnd:rawCut(f.source.session.seq)})
      expect(boundary.source).toEqual(identity)
      expect(await source.readReconstructionSourceBatch({kind:'prefix',boundary,afterActivityId:activityBasis(0),limit:1})).toMatchObject({kind:'prefix',facts:[{kind:'enrollment'}]})
      expect(await source.close()).toEqual({release:'released',errors:[]})
      for(const reader of [f.normal(),f.open('database')]) {
        await expect(reader.ready).rejects.toMatchObject({code:'SESSION_NEEDS_RECOVERY'})
        expect(await reader.closed).toEqual({release:'released',errors:[]})
      }
      expect(await bytes(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('rejects absent/alien recovery, invalid roles and initialization before acquiring a DB, preserving both real files',async()=>{
    const f=await fixture()
    try {
      const before=await bytes(f.directory),absent=f.open('recovery')
      await expect(absent.ready).rejects.toMatchObject({code:'ENOENT'});expect(await absent.closed).toEqual({release:'released',errors:[]})
      await linkRejectedEntry(f.paths.databasePath,f.paths.recoveryPath)
      const alien=f.open('recovery');await expect(alien.ready).rejects.toThrow('regular database');expect(await alien.closed).toEqual({release:'released',errors:[]})
      await rm(f.paths.recoveryPath)
      const acquired=nativeSqlBoundary.acquisitions
      for(const bad of [{guard:f.guard,meterSignature:'decision-meter',role:'future'},{guard:f.guard,meterSignature:'decision-meter',role:'database',onCommitted:()=>undefined}]) expect(()=>openReconstructionSource(bad as never)).toThrow(TypeError)
      expect(nativeSqlBoundary.acquisitions).toBe(acquired)
      for(const extra of [{fileRole:undefined},{fileRole:'future'},{initialization:{raw:[],routes:[]}}]) {
        const wire=direct(f.paths,extra)
        try {expect(await wire.started).toMatchObject({kind:'open-failed',error:{name:'TypeError'}});expect(await wire.closed).toEqual({kind:'database-closed',proof:'not-acquired'})}
        finally {await wire.close()}
      }
      expect(await bytes(f.directory)).toEqual(before)
    } finally {vi.restoreAllMocks();await f.dispose()}
  })

  it('refuses product/write/unknown wire commands before SQL while keeping permitted actual source reads healthy',async()=>{
    const f=await fixture(),wire=direct(f.paths)
    try {
      const before=await bytes(f.directory);expect((await wire.started).kind).toBe('ready');let id=0
      for(const kind of ['read-overview','read-identity','read-blocks','read-pending-call-calculations','read-foreground-recovery-reference','read-unassociated-provider-entry','read-call-input-sources','capture-context','accept-raw','accept-replacement','unknown']) {
        expect(await wire.request({kind,id:++id})).toMatchObject({kind:'failed',fatal:false,error:{name:'DomainCommandRejected',message:'Reconstruction source worker refuses this session command'}})
        expect(await wire.request({kind:'capture-reconstruction-source',id:++id,input:{rawEnd:f.source.session.seq}})).toMatchObject({kind:'result',value:{C:f.source.session.seq}})
      }
      await wire.close();expect(await wire.closed).toEqual({kind:'database-closed',proof:'closed'})
      expect(await bytes(f.directory)).toEqual(before)
    } finally {await wire.close();await f.dispose()}
  })

  it('captures on the real writable Ordered queue without notifying, then reads its fixed boundary after an actual later user instruction',async()=>{
    const f=await fixture(),ordered=new OrderedSession()
    try {
      const writer=f.writable();await writer.ready
      const source=ordered.captureCurrent(()=>writer.captureReconstructionSource({rawEnd:rawCut(f.source.session.seq)}))
      const instruction=ordered.reserve(()=>({referenceTaskStartActivityId:null,reason:'S later actual user choice'}),input=>writer.acceptSilence(input))
      const boundary=await source,later=await instruction
      expect(later.activityId).toBeGreaterThan(boundary.S)
      const page=await writer.readReconstructionSourceBatch({kind:'prefix',boundary,afterActivityId:activityBasis(0),limit:Number.MAX_SAFE_INTEGER})
      expect(page.kind==='prefix'&&page.facts.some(fact=>fact.activityId===later.activityId)).toBe(false)
      expect(f.changes).toEqual([{kind:'maintenance-instruction',activityId:later.activityId}])
      expect(await ordered.close()).toEqual([])
    } finally {await ordered.close();await f.dispose()}
  })

  it('rejects malformed ingress before posting and valid missing selections without poisoning an actual source resource',async()=>{
    const f=await fixture()
    try {
      const source=f.open();await source.ready;const boundary=await source.captureReconstructionSource({rawEnd:rawCut(f.source.session.seq)})
      let posted=0
      expect(nativeSqlBoundary.active.size).toBe(1)
      const [worker]=nativeSqlBoundary.active.keys()
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {await expect(source.readReconstructionSourceBatch({kind:'prefix',boundary,afterActivityId:activityBasis(0),limit:0})).rejects.toThrow()
      expect(posted).toBe(0)} finally {await post.join();post.restore()}
      await expect(source.readReconstructionSourceBatch({kind:'summary-continuation',boundary,batchStartActivityIds:[1 as never]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await source.captureReconstructionSource({rawEnd:boundary.C})).toEqual(boundary)
      const actual=source.readReconstructionSourceBatch({kind:'initialization-root',boundary}),caller=new AbortController(),waiter=waitForExecution(actual,caller.signal)
      caller.abort(new Error('source waiter stopped'));await expect(waiter).rejects.toThrow('source waiter stopped')
      expect(await actual).toMatchObject({kind:'initialization-root'});expect(await source.close()).toEqual({release:'released',errors:[]})
    } finally {vi.restoreAllMocks();await f.dispose()}
  })

  it.each(['database','recovery'] as const)('preserves real BUSY/cold-journal/hot776 evidence in the selected read-only role (%s)',async role=>{
    const f=await fixture(),path=role==='database' ? f.paths.databasePath : f.paths.recoveryPath
    try {
      if(role==='recovery') await rename(f.paths.databasePath,path)
      const holder=new DatabaseSync(path);holder.exec('BEGIN EXCLUSIVE')
      try {
        const before=await bytes(f.directory),busy=f.open(role)
        await expect(busy.ready).rejects.toMatchObject({code:'ERR_SQLITE_ERROR',errcode:5})
        expect(await busy.close()).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(before)
      } finally {holder.exec('ROLLBACK');holder.close()}
      const writer=new DatabaseSync(path)
      try {writer.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT')} finally {writer.close()}
      const coldBefore=await bytes(f.directory),cold=f.open(role)
      expect((await readFile(path+'-journal')).length).toBeGreaterThan(0)
      expect((await cold.ready).sessionId).toBe(f.paths.sessionId);expect(await cold.close()).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(coldBefore)
      const child=fork(fileURLToPath(new URL('./fixtures/hot-journal-child.mjs',import.meta.url)),[path],{execPath:process.execPath,execArgv:[],stdio:['ignore','pipe','pipe','ipc']})
      const spilled=Promise.withResolvers<void>(),exit=once(child,'exit');void spilled.promise.catch(()=>undefined)
      child.on('message',message=>{if(message==='journal-spilled') spilled.resolve()});child.on('error',spilled.reject);child.on('exit',()=>spilled.reject(new Error('Hot source exited before its controlled spill')))
      try {await spilled.promise;child.kill('SIGKILL');await exit} finally {if(child.exitCode===null&&!child.killed) child.kill('SIGKILL');await exit}
      const hotBefore=await bytes(f.directory),hot=f.open(role)
      await expect(hot.ready).rejects.toMatchObject({code:'SESSION_NEEDS_RECOVERY',cause:{code:'ERR_SQLITE_ERROR',errcode:776}})
      expect(await hot.close()).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(hotBefore)
    } finally {await f.dispose()}
  })

  it.each(['database','recovery'] as const)('keeps actual reads/close acknowledgement/worker exit separate for its fixed role (%s)',async role=>{
    for(const mode of ['read','close','throw-close','crash'] as const) {
      const f=await fixture(),logs=join(fixtureDirectory, `reconstruction-boundary-${role}-${mode}-${randomUUID()}`)
      try {
        if(role==='recovery') await rename(f.paths.databasePath,f.paths.recoveryPath)
        const before=await bytes(f.directory);await f.guard.release();await mkdir(logs,{recursive:true})
        const input={paths:f.paths,rawEnd:f.source.session.seq,role,mode,meterSignature:'decision-meter',trace:join(logs,'queries.json')},script=fileURLToPath(new URL('./fixtures/source-boundary-child.mjs',import.meta.url))
        const preloads=[new URL('./fixtures/readonly-probe-preload.mjs',import.meta.url),new URL('./fixtures/source-boundary-preload.mjs',import.meta.url),...(mode==='close'||mode==='throw-close' ? [new URL('./fixtures/close-boundary-preload.mjs',import.meta.url)] : [])]
        const execArgv=preloads.flatMap(url=>['--import',url.href])
        await writeFile(join(logs,'input.json'),JSON.stringify({node:process.version,execPath:process.execPath,input,execArgv,script},null,2))
        const child=fork(script,[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']}),entered=Promise.withResolvers<Record<string,unknown>>(),closed=Promise.withResolvers<Record<string,unknown>>(),exit=Promise.withResolvers<number|null>()
        for(const deferred of [entered,closed,exit]) void deferred.promise.catch(()=>undefined)
        let stderr='',ended=false
        const record=(direction:string,value:unknown)=>appendFileSync(join(logs,'ipc.jsonl'),JSON.stringify({direction,value})+'\n')
        child.stdout!.on('data',value=>appendFileSync(join(logs,'stdout.log'),value));child.stderr!.on('data',value=>{stderr+=String(value);appendFileSync(join(logs,'stderr.log'),value)})
        child.on('message',(message:Record<string,unknown>)=>{record('from-child',message);if(message.kind==='entered') entered.resolve(message);if(message.kind==='closed') closed.resolve(message);if(message.kind==='failed') {const cause=new Error(String(message.message));entered.reject(cause);closed.reject(cause)}})
        child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exit.reject(cause)})
        child.on('exit',code=>{ended=true;record('exit',code);const cause=new Error(`Source child exited (${code}): ${stderr}`);entered.reject(cause);closed.reject(cause);exit.resolve(code)})
        const send=(kind:string)=>{record('to-child',{kind});child.send({kind})}
        try {
          if(mode!=='crash') {
            expect(await entered.promise).toMatchObject(mode==='read' ? {settled:[false,false],cancelled:true,closed:false,nativeClosed:0,workerExited:0,readonly:8} : {closed:false,nativeClosed:0,workerExited:0,readonly:8})
            await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'});send('release')
          }
          const result=await closed.promise,unproven=mode==='throw-close'||mode==='crash'
          expect(result).toMatchObject({release:unproven ? 'unproven' : 'released',nativeClosed:unproven ? 0 : 1,workerExited:1,readonly:8,mutationExec:0})
          if(unproven) {
            expect(result.errors).toEqual(expect.arrayContaining([expect.stringContaining(mode==='crash' ? 'exited with code 37' : 'Injected native DatabaseSync.close failure')]))
            await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
          } else {expect(result.errors).toEqual([]);const guard=(await tryAcquireTargetGuard(f.paths,true))!;await guard.release()}
          if(mode==='read') expect(result).toMatchObject({settled:[true,true],count:1,root:1})
          send('finish');expect(await exit.promise).toBe(0);expect(await bytes(f.directory)).toEqual(before)
          const guard=(await tryAcquireTargetGuard(f.paths,true))!;await guard.release()
        } finally {if(!ended&&child.connected) {send('release');send('finish')}await exit.promise}
      } finally {await f.dispose()}
    }
  })
})
