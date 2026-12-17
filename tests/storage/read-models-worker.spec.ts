import { backup,DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe,expect,it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { SummaryTaskSelection } from '../../src/storage/reads/summary-task-reads.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { overviewFixture } from './overview-fixture.js'
import { createFoundationFixture } from './fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('actual asynchronous overview/task/detail worker consumers',()=>{
  it('fixes addressed reads before IO, refreshes an old task after actual completion, and reopens the same source without read notifications',async()=>{
    const f=await overviewFixture(),original=f.summary(),directory=await mkdtemp(join(tmpdir(),'shutter-read-models-')),resources:Store[]=[]
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'overview')
      // Isolated formal fixture copy, not a production fork or second live writer. All later
      // state transitions below use only the real worker protected by its actual target guard.
      await backup(f.db,paths.databasePath)
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Explicit reader target lost its guard')
      const changes:StoreCommit[]=[],store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});resources.push(store);await store.ready
      // The client can have display-only closers beyond accepted SQL intake. This is a
      // requested view, not permission to install them as raw or change this SQL resource.
      const selection:SummaryTaskSelection={rawRange:{fromSeq:rawSeq(0),toSeq:rawCut(f.session.seq+3)},afterStartActivityId:null,limit:20,openTaskStartActivityIds:[original.task]}
      const actual=store.readSummaryTasks(selection),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(selection.rawRange as {toSeq:number}).toSeq=0
      ;(selection.openTaskStartActivityIds as unknown as ReturnType<typeof activityId>[]).push(activityId(99999))
      caller.abort(new Error('only task page waiter stopped'))
      await expect(waiting).rejects.toThrow('only task page waiter stopped')
      const first=await actual
      expect(first.items.map(item=>item.startActivityId)).toEqual([original.task]);expect(first.refreshed[0]!.endActivityId).toBeNull()
      expect(first.rawRange.toSeq).toBe(f.session.seq);expect(first.acceptedRawEnd).toBe(f.session.seq)
      expect(first.requestedRawRange.toSeq).toBe(f.session.seq+3);expect(Object.isFrozen(first.items[0]!.blockNumbers)).toBe(true)
      expect(Object.isFrozen(first.requestedRawRange)).toBe(true)
      const futureOnly=await store.readSummaryTasks({rawRange:{fromSeq:rawSeq(f.session.seq+1),toSeq:rawCut(f.session.seq+3)},afterStartActivityId:null,limit:1,openTaskStartActivityIds:[]})
      expect(futureOnly).toMatchObject({requestedRawRange:{fromSeq:f.session.seq+1,toSeq:f.session.seq+3},rawRange:{fromSeq:f.session.seq,toSeq:f.session.seq},acceptedRawEnd:f.session.seq,items:[],refreshed:[]})
      const view=await store.readOverview()
      expect(view.statistics).toMatchObject({sealedBlocks:1,summarizedBlocks:0})
      expect(view.local.total.status).toBe('unknown');expect(view.provider.total.status).toBe('unknown')
      expect(view.maintenance).toEqual({mode:'normal',instruction:null});expect(changes).toEqual([])
      const selected={kind:'call' as const,startActivityId:original.call.startActivityId},detailPromise=store.readCallDetails(selected)
      selected.startActivityId=activityId(99999)
      const detail=await detailPromise
      expect(detail.calls[0]).toMatchObject({startActivityId:original.call.startActivityId,purpose:'summary',pendingCalculations:['local','provider']})
      expect(detail.calls[0]!.response!.streamOutcome.error).toEqual({code:'PROVIDER',message:'model output rejected, actual usage still counts'})
      expect(Object.isFrozen(detail.calls[0]!.response!.streamOutcome)).toBe(true)
      await expect(store.readSummaryTasks({...selection,limit:0})).rejects.toThrow('limit')
      await expect(store.readCallDetails({kind:'call',startActivityId:activityId(99999)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await store.readIdentity()).sessionId).toBe('overview');expect(changes).toEqual([])
      const call=await store.beginMaintenanceCall({taskStartActivityId:original.task,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual complete repair input'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      const end=await store.finishMaintenanceCall({startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'repair result'}],replayMessage:null,retainedToolCalls:null}})
      const checked=await store.recordSummaryValidation({callEndActivityId:end.endActivityId,diagnostic:{actual:true},targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
      const hash=Buffer.alloc(32,1).toString('base64url'),completed=await store.completeSummary({batchStartActivityId:original.task,results:[{blockNumber:blockNumber(1),acceptedAtValidationActivityId:checked.validationActivityId,reduced:'reduced',minimal:'minimal',retentionLevel:0,audit:auditFixture(1,hash)}]})
      const stable:SummaryTaskSelection={rawRange:first.requestedRawRange,afterStartActivityId:first.nextCursor,limit:20,openTaskStartActivityIds:[original.task]},count=changes.length
      const refreshed=await store.readSummaryTasks(stable),completedDetail=await store.readCallDetails({kind:'summary-task',taskStartActivityId:original.task}),overview=await store.readOverview()
      expect(refreshed.items).toEqual([]);expect(refreshed.refreshed[0]!.endActivityId).toBe(completed.completionActivityId)
      expect(completedDetail.calls.map(item=>item.startActivityId)).toEqual([original.call.startActivityId,call.startActivityId])
      expect(completedDetail.summaryResults[0]).toMatchObject({reduced:'reduced',minimal:'minimal',retentionLevel:0})
      expect(overview.statistics.summarizedBlocks).toBe(1);expect(overview.volume.pendingMeasurements).toBe(0)
      expect(changes).toHaveLength(count)
      expect(await store.close()).toEqual({release:'released',errors:[]})
      const reopened=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:()=>{throw new Error('Pure read emitted a commit')}});resources.push(reopened);await reopened.ready
      expect(await reopened.readOverview()).toEqual(overview)
      expect(await reopened.readSummaryTasks(stable)).toEqual(refreshed)
      expect(await reopened.readCallDetails({kind:'summary-task',taskStartActivityId:original.task})).toEqual(completedDetail)
      await reopened.close()
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      const instruction=f.db.prepare('SELECT instructionPayloadId FROM summary_batches WHERE startActivityId=?').get(original.task)!.instructionPayloadId!
      try {corrupt.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(instruction)} finally {corrupt.close()}
      const damaged=SessionStore.open({guard,meterSignature:'overview-meter'});resources.push(damaged);await damaged.ready
      await expect(damaged.readCallDetails({kind:'summary-task',taskStartActivityId:original.task})).rejects.toThrow('fixed source or completion identity')
      const closure=await damaged.closed;expect(closure.release).toBe('released');expect(closure.errors).toHaveLength(1)
    } finally {await Promise.all(resources.map(store=>store.close()));if(guard!==undefined) await guard.release();await f.close();await rm(directory,{recursive:true,force:true})}
  })

  it('rejects all three managed read models on an unenrolled resource while preserving healthy resource reads',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-unmanaged-reads-'))
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>,store:Store|undefined
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'resource');createFoundationFixture(paths)
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Explicit resource lost guard')
      store=SessionStore.open({guard,meterSignature:'fixture-meter'});expect((await store.ready).enrollmentActivityId).toBeNull()
      await expect(store.readOverview()).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(store.readSummaryTasks({rawRange:{fromSeq:rawSeq(0),toSeq:rawCut(0)},afterStartActivityId:null,limit:1,openTaskStartActivityIds:[]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(store.readCallDetails({kind:'call',startActivityId:activityId(1)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await store.readIdentity()).enrollmentActivityId).toBeNull()
      expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await store?.close();if(guard!==undefined) await guard.release();await rm(directory,{recursive:true,force:true})}
  })

  it('holds real SQL/guard ownership until paused actual reads, cancelled waiters and worker close have drained',async()=>{
    const f=await overviewFixture(),original=f.summary(),directory=await mkdtemp(join(tmpdir(),'shutter-paused-reads-'))
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(f.db,paths.databasePath)
      const entered=Promise.withResolvers<unknown>(),closed=Promise.withResolvers<unknown>(),exit=Promise.withResolvers<number|null>()
      for(const pending of [entered,closed,exit]) void pending.promise.catch(()=>undefined)
      const child=fork(fileURLToPath(new URL('./fixtures/read-boundary-child.mjs',import.meta.url)),[JSON.stringify({paths,selection:{rawRange:{fromSeq:0,toSeq:f.session.seq},afterStartActivityId:null,limit:20,openTaskStartActivityIds:[]},details:{kind:'summary-task',taskStartActivityId:original.task}})],{execPath:process.execPath,execArgv:['--import',new URL('./fixtures/read-boundary-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
      let stderr='',released=false
      child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
      child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exit.reject(cause)})
      child.on('message',(message:{kind:string;message?:string})=>{
        if(message.kind==='entered') entered.resolve(message)
        if(message.kind==='closed') closed.resolve(message)
        if(message.kind==='failed') {const failure=new Error(message.message);entered.reject(failure);closed.reject(failure)}
      })
      child.on('exit',code=>{const failure=new Error(`Actual reader child exited before its snapshot (${code}): ${stderr}`);entered.reject(failure);closed.reject(failure);exit.resolve(code)})
      try {
        expect(await entered.promise).toEqual({kind:'entered',cancelled:true,settled:[false,false,false],closed:false,nativeClosed:0,workerExited:0})
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        child.send({kind:'release'});released=true
        expect(await closed.promise).toEqual({kind:'closed',settled:[true,true,true],release:'released',errors:[],nativeClosed:1,workerExited:1,notifications:0,overview:{sessionId:'overview',sealedBlocks:1,summarizedBlocks:0},taskStarts:[original.task],callStarts:[original.call.startActivityId]})
        expect(await exit.promise).toBe(0)
        const guard=await tryAcquireTargetGuard(paths,true);if(guard===undefined) throw new Error('Stable actual read guard disappeared');await guard.release()
      } finally {if(child.connected&&!released) child.send({kind:'release'});await exit.promise}
    } finally {await f.close();await rm(directory,{recursive:true,force:true})}
  })
})
