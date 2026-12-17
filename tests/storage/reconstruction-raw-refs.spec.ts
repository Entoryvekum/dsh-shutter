import { testSession } from '../test-session.js'
import { fixtureDirectory } from '../fixture-directory.js'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir,mkdtemp,readFile,rename,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createSystemMessage,createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { createBlockStart,createBlockEnd,readBlockTag } from '../../src/source/block-tag.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { sealBlock } from '../../src/storage/maintenance/seal.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { SESSION_READS } from '../../src/storage/core/schema.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { RawRefRange } from '../../src/storage/core/source-types.js'
import type { SessionFileRole } from '../../src/storage/core/store-types.js'
import type { StoreResponse } from "../../src/storage/core/command-protocol.js"
import type { ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'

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
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

async function fixture(role:SessionFileRole) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-source-raw-')),paths=sessionPaths(await materializeStorageRoot(directory),'source-raw')
  const db=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true}),session=testSession(SessionId(paths.sessionId)),events:SessionEvent[]=[]
  const head=session.append('system/message',{turn:1,step:1,message:createSystemMessage('public initial head')},{surfaceOp:'append'})
  const header=session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});events.push(head,header)
  initializeSession(db,paths,'raw-meter',prepareInitialization({rawEvents:events,routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]}))
  const accept=(event:SessionEvent)=>{acceptRaw(db,{kind:'ordinary',event});events.push(event);return event}
  const start=createBlockStart(1,Buffer.alloc(32,1).toString('base64url'))
  accept(session.append('user/message',start,{surfaceOp:'append'}))
  accept(session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'actual original input'}]}),{surfaceOp:'append'}))
  const end=accept(session.append('user/message',createBlockEnd(readBlockTag(start)!),{surfaceOp:'append'}))
  sealBlock(db,{blockNumber:blockNumber(1),endEvent:end,history:{tokens:1000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
  accept(session.append('user/message',createBlockStart(2,Buffer.alloc(32,2).toString('base64url')),{surfaceOp:'append'}))
  const gap=accept(session.append('system/message',{turn:1,step:1,message:createSystemMessage('real open original')},{surfaceOp:'append'}))
  accept(session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}}))
  const expected=events.map(event=>({activityId:activityId(Number(db.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(event.seq)!.activityId)),
    seq:rawSeq(event.seq),eventType:event.type,eventHash:canonicalJsonHash(event).hash}))
  const plans=db.prepare('EXPLAIN QUERY PLAN '+SESSION_READS.rawRefs).all(0,events.length)
  db.close()
  const first=(await tryAcquireTargetGuard(paths,false))!;await first.release()
  if(role==='recovery') {await rename(paths.databasePath,paths.recoveryPath);await writeFile(paths.databasePath,'interrupted non-authoritative product')}
  const guard=(await tryAcquireTargetGuard(paths,true))!,path=role==='database' ? paths.databasePath : paths.recoveryPath,resources:ReconstructionSourceResource[]=[]
  function open() {const resource=openReconstructionSource({guard,role,meterSignature:'raw-meter'});resources.push(resource);return resource}
  return {directory,paths,path,guard,events,gap,expected,plans,open,async close(){await Promise.all(resources.map(resource=>resource.close()));await guard.release();await rm(directory,{recursive:true,force:true})}}
}
/** Deliberate immutable-source corruption only. No production recovery/construct disables
 * constraints; these rows are outside routine ready's current-source certification scope. */
function corrupt(path:string,kind:'kind'|'hash'|'missing-parent') {
  const db=new DatabaseSync(path)
  try {
    const id=db.prepare('SELECT activityId FROM raw_events WHERE seq=0').get()!.activityId!
    db.exec('PRAGMA foreign_keys=OFF;PRAGMA ignore_check_constraints=ON')
    if(kind==='hash') {
      const row=db.prepare('SELECT * FROM raw_events WHERE seq=0').get()!
      db.prepare('DELETE FROM raw_events WHERE seq=0').run()
      db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(row.activityId!,row.seq!,row.eventType!,'invalid-hash')
    } else {
      db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
      if(kind==='kind') db.prepare("INSERT INTO activities(activityId,kind) VALUES (?,'price-adoption')").run(id)
    }
  } finally {db.close()}
}

describe('actual reconstruction source raw metadata surface',()=>{
  it.each(['database','recovery'] as const)('returns complete/segmented/empty exact identities including pre-enrollment head, non-surface header and original gap (%s)',async role=>{
    const f=await fixture(role)
    try {
      const bytes=await readFile(f.path),source=f.open();await source.ready
      const range={fromSeq:rawSeq(0),toSeq:rawCut(f.events.length)},actual=source.readRawRefs(range)
      range.fromSeq=rawSeq(f.events.length);range.toSeq=rawCut(f.events.length)
      const refs=await actual
      expect(refs).toEqual(f.expected);expect(Object.isFrozen(refs)).toBe(true);expect(refs.every(Object.isFrozen)).toBe(true)
      expect(refs.some(ref=>ref.activityId!==ref.seq+1)).toBe(true)
      expect(refs.map(ref=>({seq:ref.seq,eventType:ref.eventType,eventHash:ref.eventHash}))).toEqual(f.events.map(event=>({seq:event.seq,eventType:event.type,eventHash:canonicalJsonHash(event).hash})))
      expect(await source.readRawRefs({fromSeq:rawSeq(1),toSeq:rawCut(4)})).toEqual(refs.slice(1,4))
      for(const position of [0,f.events.length,f.events.length+1]) expect(await source.readRawRefs({fromSeq:rawSeq(position),toSeq:rawCut(position)})).toEqual([])
      const inspect=new DatabaseSync(f.path,{readOnly:true})
      try {
        expect(inspect.prepare('SELECT hash,startTagSeq FROM blocks WHERE number=2').get()).toEqual({hash:Buffer.alloc(32,2).toString('base64url'),startTagSeq:f.gap.seq-1})
        expect(inspect.prepare('SELECT seq FROM block_sources WHERE blockNumber=2').all()).toEqual([{seq:f.gap.seq-1},{seq:f.gap.seq}])
        expect(refs.some(ref=>ref.seq===rawSeq(f.gap.seq))).toBe(true)
      } finally {inspect.close()}
      if(role==='database') {
        const product=SessionReadStore.open({guard:f.guard,meterSignature:'raw-meter'})
        try {await product.ready;expect(await product.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(f.events.length)})).toEqual(refs)} finally {await product.close()}
      }
      expect(f.plans.map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH raw USING (?:COVERING )?INDEX .*\(seq>\? AND seq<\?\)/)
      expect(f.plans.map(row=>String(row.detail)).join(' ')).toMatch(/SEARCH activity USING INTEGER PRIMARY KEY/)
      expect(await source.close()).toEqual({release:'released',errors:[]})
      const reopened=f.open();await reopened.ready;expect(await reopened.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(f.events.length)})).toEqual(refs)
      expect(await reopened.close()).toEqual({release:'released',errors:[]});expect(await readFile(f.path)).toEqual(bytes)
    } finally {await f.close()}
  })
  it.each(['database','recovery'] as const)('rejects bad range ingress before posting without poisoning the source (%s)',async role=>{
    const f=await fixture(role)
    try {
      const source=f.open();await source.ready;const bytes=await readFile(f.path)
      let posted=0
      expect(nativeSqlBoundary.active.size).toBe(1)
      const [worker]=nativeSqlBoundary.active.keys()
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {for(const range of [{fromSeq:-0,toSeq:1},{fromSeq:-1,toSeq:1},{fromSeq:1.5,toSeq:2},{fromSeq:NaN,toSeq:2},{fromSeq:0,toSeq:Infinity},{fromSeq:0,toSeq:-0},{fromSeq:2,toSeq:1}]) {
        await expect(source.readRawRefs(range as RawRefRange)).rejects.toBeInstanceOf(TypeError)
      }
      expect(posted).toBe(0)} finally {await post.join();post.restore()}
      expect(await source.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(f.events.length)})).toEqual(f.expected)
      expect(await source.close()).toEqual({release:'released',errors:[]});expect(await readFile(f.path)).toEqual(bytes)
    } finally {vi.restoreAllMocks();await f.close()}
  })
  it.each((['database','recovery'] as const).flatMap(role=>(['kind','hash','missing-parent'] as const).map(kind=>({role,kind}))))('fails only when the requested source contains its damaged identity %j',async({role,kind})=>{
    const f=await fixture(role)
    try {
      corrupt(f.path,kind);const bytes=await readFile(f.path),source=f.open();await source.ready
      // A routine SQL-ready proof does not certify an unrequested historical head. Both
      // requested ranges use the same sole mapper; no missing parent/hash is repaired.
      expect(await source.readRawRefs({fromSeq:rawSeq(1),toSeq:rawCut(f.events.length)})).toEqual(f.expected.slice(1))
      await expect(source.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(f.events.length)})).rejects.toThrow('Invalid persisted raw identity')
      const closed=await source.closed
      expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(await readFile(f.path)).toEqual(bytes)
    } finally {await f.close()}
  })
  it.each(['database','recovery'] as const)('permits only the added raw-range wire command while still rejecting product/write commands (%s)',async role=>{
    const f=await fixture(role),worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{paths:f.paths,meterSignature:'raw-meter',role:'reconstruction-source',fileRole:role}})
    const exit=once(worker,'exit'),messages=new Map<number,ReturnType<typeof Promise.withResolvers<StoreResponse>>>(),ready=Promise.withResolvers<StoreResponse>(),closed=Promise.withResolvers<StoreResponse>()
    void ready.promise.catch(()=>undefined);void closed.promise.catch(()=>undefined)
    worker.on('message',(response:StoreResponse)=>{if(response.kind==='ready'||response.kind==='open-failed') ready.resolve(response);if(response.kind==='database-closed') closed.resolve(response);if(response.kind==='result'||response.kind==='failed') {messages.get(response.id)?.resolve(response);messages.delete(response.id)}})
    worker.on('error',cause=>{ready.reject(cause);closed.reject(cause);for(const deferred of messages.values()) deferred.reject(cause)})
    const request=(message:object,id:number)=>{const result=Promise.withResolvers<StoreResponse>();messages.set(id,result);worker.postMessage({...message,id});return result.promise}
    try {
      const bytes=await readFile(f.path);expect((await ready.promise).kind).toBe('ready');let id=0
      for(const kind of ['read-overview','read-blocks','read-raw-refs-by-seqs','accept-silence','accept-replacement','unknown']) {
        expect(await request({kind},++id)).toMatchObject({kind:'failed',fatal:false,error:{name:'DomainCommandRejected'}})
        const result=await request({kind:'read-raw-refs',input:{fromSeq:0,toSeq:f.events.length}},++id)
        expect(result).toEqual({kind:'result',id,value:f.expected})
      }
      worker.postMessage({kind:'close'});expect(await closed.promise).toEqual({kind:'database-closed',proof:'closed'});await exit
      expect(await readFile(f.path)).toEqual(bytes)
    } finally {if(worker.threadId!==-1) worker.postMessage({kind:'close'});await exit;await f.close()}
  })
  it.each(['database','recovery'] as const)('joins an issued range and queued empty read before actual close, despite caller cancellation (%s)',async role=>{
    const f=await fixture(role),logs=join(fixtureDirectory, `source-raw-refs-boundary-${role}-${randomUUID()}`);await mkdir(logs,{recursive:true})
    try {
      const bytes=await readFile(f.path);await f.guard.release()
      const input={paths:f.paths,rawEnd:f.events.length,role,mode:'raw-refs',meterSignature:'raw-meter',trace:join(logs,'queries.json')},script=fileURLToPath(new URL('./fixtures/source-boundary-child.mjs',import.meta.url))
      const execArgv=[new URL('./fixtures/readonly-probe-preload.mjs',import.meta.url),new URL('./fixtures/source-boundary-preload.mjs',import.meta.url)].flatMap(url=>['--import',url.href])
      await writeFile(join(logs,'input.json'),JSON.stringify({node:process.version,execPath:process.execPath,input,execArgv,script},null,2))
      const child=fork(script,[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']}),entered=Promise.withResolvers<Record<string,unknown>>(),ended=Promise.withResolvers<Record<string,unknown>>(),exit=Promise.withResolvers<number|null>()
      for(const deferred of [entered,ended,exit]) void deferred.promise.catch(()=>undefined)
      let finished=false
      const record=(direction:string,value:unknown)=>appendFileSync(join(logs,'ipc.jsonl'),JSON.stringify({direction,value})+'\n')
      child.stdout!.on('data',value=>appendFileSync(join(logs,'stdout.log'),value));child.stderr!.on('data',value=>appendFileSync(join(logs,'stderr.log'),value))
      child.on('message',(message:Record<string,unknown>)=>{record('from-child',message);if(message.kind==='entered') entered.resolve(message);if(message.kind==='closed') ended.resolve(message);if(message.kind==='failed'){const cause=new Error(String(message.message));entered.reject(cause);ended.reject(cause)}})
      child.on('error',cause=>{
        record('child-error',String(cause));entered.reject(cause);ended.reject(cause)
        if(child.pid===undefined) exit.reject(cause)
        else if(!finished) child.kill('SIGTERM') // A spawned child's error is not proof of exit; join the real event below.
      })
      child.on('exit',code=>{finished=true;record('exit',code);entered.reject(new Error('Source child exited before entering its gate'));ended.reject(new Error('Source child exited before closed proof'));exit.resolve(code)})
      const send=(kind:string)=>{record('to-child',{kind});child.send({kind})}
      try {
        expect(await entered.promise).toMatchObject({settled:[false,false],cancelled:true,closed:false,nativeClosed:0,workerExited:0,readonly:8})
        await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'});send('release')
        expect(await ended.promise).toMatchObject({settled:[true,true],release:'released',errors:[],nativeClosed:1,workerExited:1,readonly:8,mutationExec:0,count:f.events.length,empty:0})
        const guard=(await tryAcquireTargetGuard(f.paths,true))!;await guard.release();send('finish');expect(await exit.promise).toBe(0)
        expect(await readFile(f.path)).toEqual(bytes)
        const trace=JSON.parse(await readFile(input.trace,'utf8')) as {trace:{phase:string;method:string;sql:string}[]}
        const reads=trace.trace.filter(row=>row.phase==='read'&&row.method==='prepare')
        expect(reads.map(row=>row.sql)).toEqual([SESSION_READS.rawRefs,SESSION_READS.rawRefs])
      } finally {
        if(!finished) {if(child.connected) {send('release');send('finish')}else child.kill('SIGTERM')}
        await exit.promise
      }
    } finally {await f.close()}
  })
})
