import { backup,DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe,expect,it } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../../src/runtime/execution.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { insertRaw } from '../../src/storage/core/raw.js'
import { prepareEvent } from '../../src/storage/core/source-events.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { WaitingChanges } from '../../src/storage/accounting/waiting.js'
import { activityId } from '../../src/storage/primitives.js'
import type { AdoptBefore, ApplicationTarget, BeforeAdoption } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { applicationsFixture } from './applications-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

async function fixture() {
  const source=await applicationsFixture(),completed=source.complete(),directory=await mkdtemp(join(tmpdir(),'shutter-before-worker-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),'decision-source');await backup(source.db,paths.databasePath)
  const guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Explicit application target lost guard')
  const changes:StoreCommit[]=[],stores:Store[]=[],observed:BeforeAdoption[]=[]
  const inspect=<T>(read:(db:DatabaseSync)=>T)=>{const db=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true});try{return read(db)}finally{db.close()}}
  const open=()=>{
    const store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted(change){
      if(change.kind==='before-adoption') inspect(db=>{
        const row=db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(change.decisionActivityId)!
        const m=Number(row.beforeMeasurementActivityId),a=Number(row.beforeAdoptionActivityId)
        expect(m).toBeGreaterThan(change.decisionActivityId);expect(a).toBeGreaterThan(m);expect(a).toBe(change.activityId)
        expect(db.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(a)).toEqual({kind:'before-adoption',resultOfActivityId:null})
        expect(db.prepare('SELECT kind,basisActivityId FROM local_measurements WHERE activityId=?').get(m)!.kind).toBe('context')
        expect(Number(db.prepare('SELECT basisActivityId FROM local_measurements WHERE activityId=?').get(m)!.basisActivityId)).toBeGreaterThanOrEqual(change.decisionActivityId)
        expect(db.prepare('SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber').all(change.decisionActivityId).map(row=>Number(row.blockNumber))).toEqual(change.blockNumbers)
        expect(db.prepare('SELECT representation FROM blocks WHERE number<=2 ORDER BY number').all()).toEqual([{representation:'raw'},{representation:'raw'}])
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(0n)
        observed.push({decisionActivityId:change.decisionActivityId,measurementActivityId:activityId(m),adoptionActivityId:activityId(a)})
      })
      changes.push(change)
    }})
    stores.push(store);return store
  }
  const store=open();await store.ready
  return {source,completed,d:completed.d,input:source.reading(completed.d),paths,guard,store,open,changes,observed,inspect,
    async close(){await Promise.all(stores.map(store=>store.close()));await guard.release();await source.close();await rm(directory,{recursive:true,force:true})}}
}

/** Accepted partial SQL counterpart only. The original/authorization/before/receipt/waiting
 * parents agree; no DSH replace/checkpoint or production receipt-writer claim is made. */
function partial(f:Awaited<ReturnType<typeof fixture>>,target:ApplicationTarget):void {
  const db=new DatabaseSync(f.paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true})
  try {transaction(db,true,()=>{
    const event=f.source.session.append('system/message',{turn:1,step:1,message:createSystemMessage('explicit partial receipt counterpart')},{surfaceOp:'append'})
    const raw=insertRaw(db,prepareEvent(event)).raw
    db.prepare('INSERT INTO replacement_receipts VALUES (?,?,?)').run(raw.activityId,f.d,target.choice.blockNumber)
    const waiting=new WaitingChanges(db,raw.activityId);waiting.exit(target.choice.blockNumber);waiting.save()
    db.prepare("UPDATE blocks SET representation='hidden',currentRatingActivityId=NULL,expiryActivityId=NULL WHERE number=?").run(target.choice.blockNumber)
    db.exec('UPDATE session_statistics SET hiddenBlocks=hiddenBlocks+1')
    db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=? AND blockNumber=?').run(f.d,target.choice.blockNumber)
  })} finally {db.close()}
}

describe('actual pending-reader and before-adoption worker bridge',()=>{
  it('fixes input before IO, cancels only the waiter, publishes m/a once after commit and reopens the original adoption',async()=>{
    const f=await fixture(),ordered=new OrderedSession()
    try {
      const selection={decisionActivityId:f.d},read=f.store.readPendingApplications(selection)
      selection.decisionActivityId=activityId(999999)
      const pending=await read,initial=f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)
      expect(pending.applications).toHaveLength(1);expect(pending.applications[0]!.before).toBeNull();expect(f.changes).toEqual([])
      const notificationPlan=f.inspect(db=>db.prepare('EXPLAIN QUERY PLAN SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber').all(f.d).map(row=>row.detail).join('\n'))
      expect(notificationPlan).toMatch(/SEARCH authorized_applications USING COVERING INDEX .*\(decisionActivityId=\?\)/)
      const original=structuredClone(f.input),actual=ordered.reserve(()=>structuredClone(f.input),input=>f.store.adoptBefore(input)),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(f.input.source.context as {inputTokens:number}).inputTokens=999
      caller.abort(new Error('only before waiter stopped'));await expect(waiting).rejects.toBe(caller.signal.reason)
      const next=ordered.captureCurrent(()=>f.store.readPendingApplications({decisionActivityId:f.d})),draining=ordered.close()
      const [accepted,view]=await Promise.all([actual,next]);expect(await draining).toEqual([])
      expect(f.observed).toEqual([accepted]);expect(accepted.decisionActivityId).toBe(f.d)
      expect(view.applications[0]!.before).toMatchObject({measurement:{activityId:accepted.measurementActivityId,inputTokens:299},adoptionActivityId:accepted.adoptionActivityId})
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)).toBe((initial as bigint)+2n)
      expect(f.changes).toEqual([{kind:'before-adoption',activityId:accepted.adoptionActivityId,decisionActivityId:f.d,blockNumbers:[1,2]}])
      // Complete the real onCommitted read before a replay write; a short external SQL
      // snapshot is allowed to block COMMIT and is not a lock-free observation contract.
      const replay=f.store.adoptBefore(original),closing=f.store.close();expect(await replay).toEqual(accepted)
      expect(await closing).toEqual({release:'released',errors:[]});expect(f.changes).toHaveLength(1)
      const reopened=f.open();await reopened.ready
      expect(await reopened.adoptBefore(original)).toEqual(accepted)
      const all=await reopened.readPendingApplications({decisionActivityId:null}),addressed=await reopened.readPendingApplications({decisionActivityId:f.d})
      expect(all).toEqual(addressed);expect(Object.isFrozen(all.applications[0]!.before!.measurement)).toBe(true)
      const before=f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)
      await expect(reopened.adoptBefore({...original,source:{...original.source,context:{...original.source.context,inputTokens:300}}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await reopened.readIdentity()).sessionId).toBe('decision-source');expect(f.changes).toHaveLength(1)
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)).toBe(before)
    } finally {await ordered.close();await f.close()}
  })

  it('rejects malformed and pre-authorization inputs without writes, then adopts one real existing post-d context',async()=>{
    const f=await fixture()
    try {
      const before=f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)
      await expect(f.store.readPendingApplications({decisionActivityId:f.d,extra:true} as unknown as {decisionActivityId:typeof f.d})).rejects.toThrow('exact')
      await expect(f.store.adoptBefore({decisionActivityId:f.d,source:{kind:'existing',measurementActivityId:0}} as AdoptBefore)).rejects.toThrow('identity')
      await expect(f.store.adoptBefore({decisionActivityId:f.d,source:{kind:'existing',measurementActivityId:f.completed.source.task.context.activityId}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(f.store.readPendingApplications({decisionActivityId:activityId(999999)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)).toBe(before);expect(f.changes).toEqual([])
      const measured=await f.store.acceptPrecheck({context:f.input.source.context,history:f.input.source.history,blocks:[]}),count=f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)
      f.changes.length=0
      const adopted=await f.store.adoptBefore({decisionActivityId:f.d,source:{kind:'existing',measurementActivityId:measured.contextMeasurementActivityId}})
      expect(adopted.measurementActivityId).toBe(measured.contextMeasurementActivityId)
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)).toBe((count as bigint)+1n)
      expect(f.changes).toEqual([{kind:'before-adoption',activityId:adopted.adoptionActivityId,decisionActivityId:f.d,blockNumbers:[1,2]}])
      expect(await f.store.adoptBefore(f.input)).toEqual(adopted);expect(f.changes).toHaveLength(1)
    } finally {await f.close()}
  })

  it('keeps the original before after a partial SQL receipt counterpart and returns only the actual remaining pending targets',async()=>{
    const f=await fixture()
    try {
      const adopted=await f.store.adoptBefore(f.input),first=(await f.store.readPendingApplications({decisionActivityId:f.d})).applications[0]!.targets[0]!
      expect(await f.store.close()).toEqual({release:'released',errors:[]});partial(f,first)
      const store=f.open();await store.ready
      const initial=f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n),view=await store.readPendingApplications({decisionActivityId:f.d})
      expect(view.applications[0]!.targets.map(target=>target.choice.blockNumber)).toEqual([2])
      expect(view.applications[0]!.before).toMatchObject({measurement:{activityId:adopted.measurementActivityId},adoptionActivityId:adopted.adoptionActivityId})
      expect(await store.adoptBefore(f.input)).toEqual(adopted)
      await expect(store.adoptBefore({...f.input,source:{...f.input.source,context:{...f.input.source.context,inputTokens:298}}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM activities').get()!.n)).toBe(initial);expect(f.changes).toHaveLength(1)
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n)).toBe(1n)
      expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n)).toBe(0n)
    } finally {await f.close()}
  })

  it('propagates a broken promised pending source as fatal while retaining actual SQLite close proof',async()=>{
    const f=await fixture()
    try {
      expect(await f.store.close()).toEqual({release:'released',errors:[]})
      const damaged=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {damaged.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=? AND blockNumber=1').run(f.d)} finally {damaged.close()}
      const store=f.open();await store.ready
      await expect(store.readPendingApplications({decisionActivityId:null})).rejects.toMatchObject({name:'Error'})
      const proof=await store.closed;expect(proof.release).toBe('released');expect(proof.errors).toHaveLength(1)
      expect(f.changes).toEqual([])
    } finally {await f.close()}
  })

  it('holds the actual write transaction and guard through caller cancellation, queued read drain, native close and worker exit',async()=>{
    const source=await applicationsFixture(),completed=source.complete(),directory=await mkdtemp(join(tmpdir(),'shutter-before-paused-'))
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'decision-source');await backup(source.db,paths.databasePath)
      const input=source.reading(completed.d),entered=Promise.withResolvers<unknown>(),closed=Promise.withResolvers<unknown>(),exit=Promise.withResolvers<number|null>()
      for(const pending of [entered,closed,exit]) void pending.promise.catch(()=>undefined)
      const child=fork(fileURLToPath(new URL('./fixtures/before-boundary-child.mjs',import.meta.url)),[JSON.stringify({paths,input})],{execPath:process.execPath,execArgv:['--import',new URL('./fixtures/before-boundary-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
      let stderr='',released=false
      child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
      child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exit.reject(cause)})
      child.on('message',(message:{kind:string;message?:string})=>{
        if(message.kind==='entered') entered.resolve(message)
        if(message.kind==='closed') closed.resolve(message)
        if(message.kind==='failed') {const failure=new Error(message.message);entered.reject(failure);closed.reject(failure)}
      })
      child.on('exit',code=>{const failure=new Error(`Actual before child exited early (${code}): ${stderr}`);entered.reject(failure);closed.reject(failure);exit.resolve(code)})
      try {
        expect(await entered.promise).toEqual({kind:'entered',cancelled:true,settled:[false,false],closed:false,nativeClosed:0,workerExited:0})
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        const read=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true})
        try {
          expect(read.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(completed.d)).toEqual({beforeMeasurementActivityId:null,beforeAdoptionActivityId:null})
          expect(read.prepare("SELECT COUNT(*) n FROM activities WHERE kind='before-adoption'").get()!.n).toBe(0n)
          expect(read.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='context' AND basisActivityId>=? AND inputTokens=299").get(completed.d)!.n).toBe(0n)
        } finally {read.close()}
        child.send({kind:'release'});released=true
        const result=await closed.promise as {readonly before:BeforeAdoption}
        expect(result).toMatchObject({kind:'closed',settled:[true,true],release:'released',errors:[],nativeClosed:1,workerExited:1,notifications:1,targets:[1,2],inputTokens:299,observed:true})
        expect(result.before.decisionActivityId).toBe(completed.d);expect(result.before.measurementActivityId).toBeGreaterThan(completed.d)
        expect(result.before.adoptionActivityId).toBeGreaterThan(result.before.measurementActivityId)
        expect(await exit.promise).toBe(0)
        const guard=await tryAcquireTargetGuard(paths,true);if(guard===undefined) throw new Error('Stable before guard disappeared');await guard.release()
      } finally {if(child.connected&&!released) child.send({kind:'release'});await exit.promise}
    } finally {await source.close();await rm(directory,{recursive:true,force:true})}
  })
})
