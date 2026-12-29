import { fixtureDirectory } from '../fixture-directory.js'
import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdir,writeFile } from 'node:fs/promises'
import { describe,expect,it,vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut } from '../../src/storage/primitives.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import type { AcceptReplacement, ApplicationSource, ApplicationTarget, ReplacementAcceptance } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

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

/** Actual authorization, public worker before and receipts. Earlier model/Native IO and after
 * tokens are controlled domain readings; no checkpoint, SSI callback or driver is claimed. */
async function receiptWorkerFixture(count=1) {
  const source=await applicationsFixture({count}),d=source.complete().d,directory=await mkdtemp(join(tmpdir(),'shutter-receipt-worker-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),source.paths.sessionId);await backup(source.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,resources:Store[]=[],changes:StoreCommit[]=[],observations:unknown[]=[]
  let publicationFailure:Error|undefined,guardHeld=true
  const open=()=>{
    const store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted:change=>{
      changes.push(change)
      if(change.kind!=='replacement-receipt') return
      // Independent SQL observation closes synchronously BEFORE another write is issued.
      // A notification is only valid once the whole actual source transaction is visible.
      const db=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true})
      try {
        const receipt=db.prepare('SELECT decisionActivityId,blockNumber FROM replacement_receipts WHERE activityId=?').get(change.activityId)
        const block=db.prepare('SELECT representation,currentRatingActivityId FROM blocks WHERE number=?').get(change.blockNumber)
        const pending=db.prepare('SELECT 1 FROM pending_applications WHERE decisionActivityId=? AND blockNumber=?').get(change.decisionActivityId,change.blockNumber)
        const complete=db.prepare('SELECT afterMeasurementActivityId FROM compression_completions WHERE activityId=?').get(change.activityId)
        const reading=change.afterMeasurementActivityId===null ? undefined : db.prepare('SELECT kind,dependsOnActivityId,basisActivityId,baselineMeasurementActivityId,controlOverridesJson FROM local_measurements WHERE activityId=?').get(change.afterMeasurementActivityId)
        observations.push({change,receipt,block,pending,complete,reading})
      } finally {db.close()}
      if(publicationFailure!==undefined) {const cause=publicationFailure;publicationFailure=undefined;throw cause}
    }})
    resources.push(store);return store
  }
  const store=open();await store.ready
  const before=await store.adoptBefore(source.reading(d)),initial=await store.readPendingApplications({decisionActivityId:d}),application=initial.applications[0]!
  function command(application:ApplicationSource,target:ApplicationTarget,last:boolean):AcceptReplacement {
    const first=target.receipt?.seq??target.original[0]!.seq,end=target.receipt?.seq??target.original.at(-1)!.seq,nodes=source.session.surface.nodes
    const from=nodes.findIndex(seq=>Number(seq)===first),to=nodes.findIndex(seq=>Number(seq)===end)
    if(from<0||to<from) throw new Error('Fixture target is not the actual public surface interval')
    const sources=nodes.slice(from,to+1),representation=target.choice.targetRepresentation
    const body=representation==='hidden' ? null : readPayloads(source.db,{payloadIds:[representation==='reduced' ? target.summary.reducedPayloadId : target.summary.minimalPayloadId]})[0]!.value
    if(body!==null&&typeof body!=='string') throw new Error('Fixture accepted text source')
    const message=buildReplacementCarrier({decisionKey:application.decisionKey,ownerSessionId:paths.sessionId,choice:target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'],text:body})
    const operation={surfaceOp:{op:'replace' as const,startSeq:sources[0]!,endSeq:sources.at(-1)!},sourceEventSeqs:sources}
    const event=message.role==='user' ? source.session.append('user/message',message,operation) : source.session.append('system/message',{turn:1,step:1,message},operation)
    return {decisionActivityId:d,blockNumber:target.choice.blockNumber,event,after:last ? {beforeMeasurementActivityId:application.before!.measurement.activityId,rawEnd:rawCut(event.seq+1),inputTokens:80,history:{measurementActivityId:application.before!.measurement.foregroundHistoryMeasurementActivityId}} : null}
  }
  return {source,d,paths,directory,guard,store,before,application,open,command,changes,observations,
    failPublication(cause:Error){publicationFailure=cause},
    async releaseForChild(){await Promise.all(resources.map(resource=>resource.close()));await guard.release();guardHeld=false},
    async dispose(){await Promise.all(resources.map(resource=>resource.close()));if(guardHeld) await guard.release();await source.close();await rm(directory,{recursive:true,force:true})}}
}

/** Read only after a complete worker operation/notification settles, never a hidden lock
 * held across the following write. Real contention below is deliberate and explicit. */
function facts(path:string) {
  const db=new DatabaseSync(path,{readOnly:true,readBigInts:true})
  try {return {activities:db.prepare('SELECT COUNT(*) count,MAX(activityId) tail FROM activities').get(),raw:db.prepare('SELECT * FROM raw_events ORDER BY seq').all(),receipts:db.prepare('SELECT * FROM replacement_receipts ORDER BY activityId').all(),
    pending:db.prepare('SELECT * FROM pending_applications ORDER BY decisionActivityId,blockNumber').all(),completed:db.prepare('SELECT * FROM compression_completions ORDER BY activityId').all(),statistics:db.prepare('SELECT * FROM session_statistics').get(),quality:db.prepare('SELECT * FROM quality_usage_totals').all()}}
  finally {db.close()}
}

describe('real replacement worker command and commit publication',()=>{
  it('freezes full source/after before IO, keeps cancellation a waiter, and exposes one atomic final completion before notification',async()=>{
    const f=await receiptWorkerFixture(),ordered=new OrderedSession()
    try {
      const command=f.command(f.application,f.application.targets[0]!,true),original=structuredClone(command),count=f.changes.length
      const actual=ordered.reserve(()=>structuredClone(command),fixed=>{
        const accepted=f.store.acceptReplacement(fixed)
        ;(fixed.after as {inputTokens:number}).inputTokens=999
        ;(fixed.event as {time:number}).time+=100
        return accepted
      }),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      caller.abort(new Error('receipt waiter stopped'));await expect(waiting).rejects.toThrow('receipt waiter stopped')
      const result=await actual,after=result.afterMeasurementActivityId!
      expect(result.raw.eventHash).toBe(canonicalJsonHash(original.event).hash)
      expect(f.d).toBeLessThan(f.before.measurementActivityId);expect(f.before.measurementActivityId).toBeLessThan(f.before.adoptionActivityId);expect(f.before.adoptionActivityId).toBeLessThan(result.raw.activityId)
      expect(after).toBeGreaterThan(result.raw.activityId);expect(Object.isFrozen(result.raw)).toBe(true)
      const change={kind:'replacement-receipt',activityId:result.raw.activityId,decisionActivityId:f.d,blockNumber:original.blockNumber,afterMeasurementActivityId:after}
      expect(f.changes.slice(count)).toEqual([change])
      expect(f.observations).toEqual([{change,receipt:{decisionActivityId:BigInt(f.d),blockNumber:BigInt(original.blockNumber)},block:{representation:'reduced',currentRatingActivityId:BigInt(result.raw.activityId)},pending:undefined,
        complete:{afterMeasurementActivityId:BigInt(after)},reading:{kind:'after',dependsOnActivityId:BigInt(result.raw.activityId),basisActivityId:BigInt(result.raw.activityId),baselineMeasurementActivityId:BigInt(after),controlOverridesJson:null}}])
      expect((await f.store.readPendingApplications({decisionActivityId:f.d})).applications).toEqual([])
      const snapshot=facts(f.paths.databasePath)
      expect(await f.store.acceptReplacement({...original,after:null})).toEqual(result)
      expect(await f.store.acceptReplacement(original)).toEqual(result)
      await expect(f.store.acceptReplacement({...original,after:{...original.after!,inputTokens:81}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(facts(f.paths.databasePath)).toEqual(snapshot);expect(f.changes.slice(count)).toEqual([change])
      expect(await ordered.close()).toEqual([])
      const queued=f.store.readPendingApplications({decisionActivityId:f.d}),closed=f.store.close()
      expect((await queued).applications).toEqual([]);expect(await closed).toEqual({release:'released',errors:[]})
      const reopened=f.open();await reopened.ready
      expect(await reopened.acceptReplacement({...original,after:null})).toEqual(result)
      expect(f.changes.slice(count)).toEqual([change]);expect(facts(f.paths.databasePath)).toEqual(snapshot)
    } finally {await ordered.close();await f.dispose()}
  })

  it('accepts partial then reopened last receipt without reselecting the real before or publishing a partial after',async()=>{
    const f=await receiptWorkerFixture(2)
    try {
      const firstCommand=f.command(f.application,f.application.targets[1]!,false),count=f.changes.length,first=await f.store.acceptReplacement(firstCommand)
      expect(first.afterMeasurementActivityId).toBeNull();expect(facts(f.paths.databasePath).completed).toEqual([])
      expect(await f.store.close()).toEqual({release:'released',errors:[]})
      const reopened=f.open();await reopened.ready
      const remaining=(await reopened.readPendingApplications({decisionActivityId:f.d})).applications[0]!
      expect(remaining.targets.map(target=>target.choice.blockNumber)).toEqual([1])
      expect(remaining.before!.measurement.activityId).toBe(f.before.measurementActivityId);expect(remaining.before!.adoptionActivityId).toBe(f.before.adoptionActivityId)
      const lastCommand=f.command(remaining,remaining.targets[0]!,true),last=await reopened.acceptReplacement(lastCommand),snapshot=facts(f.paths.databasePath)
      expect(last.afterMeasurementActivityId).not.toBeNull();expect(snapshot.completed).toHaveLength(1)
      expect(await reopened.acceptReplacement(firstCommand)).toEqual(first)
      expect(await reopened.acceptReplacement({...lastCommand,after:null})).toEqual(last)
      expect(f.changes.slice(count).filter(change=>change.kind==='replacement-receipt')).toHaveLength(2)
      expect(facts(f.paths.databasePath)).toEqual(snapshot)
    } finally {await f.dispose()}
  })

  it('rejects malformed input before a worker message and conflicting authorization without a commit or notification',async()=>{
    const f=await receiptWorkerFixture()
    try {
      const command=f.command(f.application,f.application.targets[0]!,true),before=facts(f.paths.databasePath),count=f.changes.length
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {
        await expect(f.store.acceptReplacement({...command,after:{...command.after!,inputTokens:-1}})).rejects.toThrow('after input')
        expect(posted).toBe(0)
      } finally {await post.join();post.restore()}
      const wrong=structuredClone(command) as any
      wrong.event.data.source.decisionKey='wrong permanent key'
      await expect(f.store.acceptReplacement(wrong)).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await f.store.readIdentity()).sessionId).toBe(f.paths.sessionId)
      expect(facts(f.paths.databasePath)).toEqual(before);expect(f.changes).toHaveLength(count)
    } finally {vi.restoreAllMocks();await f.dispose()}
  })

  it('rolls back a genuine native COMMIT_BUSY completely and retries only the same fixed physical event after contention ends',async()=>{
    const f=await receiptWorkerFixture(),holder=new DatabaseSync(f.paths.databasePath,{readOnly:true})
    try {
      const command=f.command(f.application,f.application.targets[0]!,true),before=facts(f.paths.databasePath),count=f.changes.length
      // Intentional SQLite SHARED lock, not an accidental post-commit observer race. The
      // write transaction can run but its COMMIT must fail and roll back atomically.
      holder.exec('BEGIN');holder.prepare('SELECT activityId FROM activities LIMIT 1').get()
      await expect(f.store.acceptReplacement(command)).rejects.toMatchObject({code:'ERR_SQLITE_ERROR',errcode:5})
      holder.exec('ROLLBACK')
      expect(facts(f.paths.databasePath)).toEqual(before);expect(f.changes).toHaveLength(count)
      expect((await f.store.readIdentity()).sessionId).toBe(f.paths.sessionId)
      const result=await f.store.acceptReplacement(command)
      expect(result.afterMeasurementActivityId).not.toBeNull();expect(f.changes.slice(count)).toHaveLength(1)
    } finally {if(holder.isTransaction) holder.exec('ROLLBACK');holder.close();await f.dispose()}
  })

  it('retains the real committed completion after a publication error and replays it without a second notification',async()=>{
    const f=await receiptWorkerFixture()
    try {
      const command=f.command(f.application,f.application.targets[0]!,true),cause=new Error('formal committed receipt observer failed'),count=f.changes.length
      f.failPublication(cause)
      await expect(f.store.acceptReplacement(command)).rejects.toBe(cause)
      const closed=await f.store.closed;expect(closed.release).toBe('released');expect(closed.errors).toEqual([cause])
      const committed=facts(f.paths.databasePath);expect(committed.receipts).toHaveLength(1);expect(committed.completed).toHaveLength(1)
      const reopened=f.open();await reopened.ready
      const result=await reopened.acceptReplacement({...command,after:null})
      expect(result.afterMeasurementActivityId).toBe(Number(committed.completed[0]!.afterMeasurementActivityId))
      expect(facts(f.paths.databasePath)).toEqual(committed);expect(f.changes.slice(count)).toHaveLength(1)
    } finally {await f.dispose()}
  })

  it('treats a broken promised final completion as fatal after reopen, with actual resource closure and no false replay publication',async()=>{
    const f=await receiptWorkerFixture()
    try {
      const command=f.command(f.application,f.application.targets[0]!,true)
      await f.store.acceptReplacement(command);await f.store.close()
      const damaged=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {damaged.exec('DELETE FROM compression_completions')} finally {damaged.close()}
      const before=facts(f.paths.databasePath),count=f.changes.length,reopened=f.open();await reopened.ready
      await expect(reopened.acceptReplacement({...command,after:null})).rejects.toMatchObject({name:'Error',message:'Historically final receipt lost its complete after'})
      const closed=await reopened.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(facts(f.paths.databasePath)).toEqual(before);expect(f.changes).toHaveLength(count)
    } finally {await f.dispose()}
  })

  it('drains the issued last receipt and queued read through cancellation, native close acknowledgement and actual worker exit',async()=>{
    const f=await receiptWorkerFixture(),log=join(fixtureDirectory,`receipt-worker-boundary-${Date.now()}-${process.pid}`)
    try {
      const command=f.command(f.application,f.application.targets[0]!,true),prior=facts(f.paths.databasePath)
      await f.releaseForChild();await mkdir(log,{recursive:true})
      const script=fileURLToPath(new URL('./fixtures/receipt-boundary-child.mjs',import.meta.url)),preload=new URL('./fixtures/receipt-boundary-preload.mjs',import.meta.url).href,input={paths:f.paths,command}
      await writeFile(join(log,'input.json'),JSON.stringify({execPath:process.execPath,execArgv:['--import',preload],script,input},null,2))
      const entered=Promise.withResolvers<unknown>(),committed=Promise.withResolvers<unknown>(),closed=Promise.withResolvers<unknown>(),exit=Promise.withResolvers<number|null>(),messages:unknown[]=[]
      for(const deferred of [entered,committed,closed,exit]) void deferred.promise.catch(()=>undefined)
      const child=fork(script,[JSON.stringify(input)],{execPath:process.execPath,execArgv:['--import',preload],stdio:['ignore','pipe','pipe','ipc']})
      let stdout='',stderr='',released=false,closeReleased=false
      child.stdout!.on('data',chunk=>{stdout+=String(chunk)});child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
      const fail=(cause:unknown)=>{entered.reject(cause);committed.reject(cause);closed.reject(cause)}
      child.on('error',cause=>{fail(cause);exit.reject(cause)})
      child.on('message',(message:{kind:string;message?:string})=>{
        messages.push(message)
        if(message.kind==='entered') entered.resolve(message)
        if(message.kind==='committed') committed.resolve(message)
        if(message.kind==='closed') closed.resolve(message)
        if(message.kind==='failed') fail(new Error(message.message))
      })
      child.on('exit',code=>{fail(new Error(`Actual receipt child exited (${code}): ${stderr}`));exit.resolve(code)})
      try {
        expect(await entered.promise).toEqual({kind:'entered',cancelled:true,settled:[false,false],closed:false,nativeClosed:0,workerExited:0})
        await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        // The worker has already inserted raw/receipt/after privately, but no reader can
        // observe any part until the same physical transaction really commits.
        expect(facts(f.paths.databasePath)).toEqual(prior)
        child.send({kind:'release'});released=true
        const accepted=await committed.promise as {accepted:ReplacementAcceptance}
        expect(accepted).toMatchObject({kind:'committed',pending:0,queueErrors:0,settled:[true,true],closed:false,observed:true,notifications:1,nativeClosed:0,workerExited:0})
        expect(accepted.accepted.raw.eventHash).toBe(canonicalJsonHash(command.event).hash)
        const afterCommit=facts(f.paths.databasePath)
        expect(afterCommit.receipts).toHaveLength(1);expect(afterCommit.completed).toHaveLength(1);expect(afterCommit.pending).toEqual([])
        // COMMIT is insufficient for handoff: the actual native close remains paused.
        await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        child.send({kind:'release-close'});closeReleased=true
        expect(await closed.promise).toEqual({kind:'closed',release:'released',errors:[],nativeClosed:1,workerExited:1,notifications:1})
        expect(await exit.promise).toBe(0)
        const next=await tryAcquireTargetGuard(f.paths,true)
        if(next===undefined) throw new Error('Stable receipt guard disappeared after actual close')
        await next.release()
      } finally {
        if(child.connected&&!released) child.send({kind:'release'})
        if(child.connected&&!closeReleased) child.send({kind:'release-close'})
        await exit.promise
        await Promise.all([writeFile(join(log,'stdout.log'),stdout),writeFile(join(log,'stderr.log'),stderr),writeFile(join(log,'messages.json'),JSON.stringify(messages,null,2))])
      }
    } finally {await f.dispose()}
  })
})
