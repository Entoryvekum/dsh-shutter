import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe,expect,it,vi } from 'vitest'
import { Worker } from 'node:worker_threads'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createBlockEnd,createBlockStart,readBlockTag } from '../../src/source/block-tag.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { CompleteSummary } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import { auditFixture } from '../preparation-record-fixture.js'
import { createStartupTestContext } from '../startup-context.js'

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

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {installStorageOwner,claimStorageBinding}=await import(new URL('../../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('actual summary worker / public DSH / Binding source chain',()=>{
  it('commits only complete results, fixes before IO, drains issued SQL after waiter cancellation and reopens identical facts',async()=>{
    const f=await createStartupTestContext(false)
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId('summary-worker')})
      await f.ctx.sessionPersistence.flush()
      const initial=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
      let prefix;try {prefix=await initial.read(0)} finally {await initial.close()}
      const root=await materializeStorageRoot(join(f.storageRoot,'summary-sql')),paths=sessionPaths(root,handle.agent.id)
      const guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Explicit summary target lost its guard')
      const owner=installStorageOwner({agent:handle.agent,canonicalRoot:root,persistenceIdentity:f.ctx.sessionPersistence.identity,guard})
      const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},changes:StoreCommit[]=[]
      const binding=claimStorageBinding(owner,held=>SessionStore.initialize({guard:held,meterSignature:'summary-meter',onCommitted(change){
        if(change.kind==='summary-batch-end') {
          const db=new DatabaseSync(paths.databasePath,{readOnly:true})
          try {
            expect(db.prepare('SELECT COUNT(*) n FROM summary_results WHERE completionActivityId=?').get(change.activityId)!.n).toBe(1)
            expect(db.prepare('SELECT summarizedBlocks FROM session_statistics').get()!.summarizedBlocks).toBe(1)
            expect(db.prepare('SELECT pendingMeasurements FROM preparation_volume').get()!.pendingMeasurements).toBe(0)
            expect(db.prepare('SELECT summaryActivityId FROM blocks WHERE number=1').get()!.summaryActivityId).toBe(change.activityId)
          } finally {db.close()}
        }
        changes.push(change)
      }},{rawEvents:prefix.events,routes:[{provider:'p',model:'m',price}]}))
      await binding.ready;await binding.prepareResources()
      const hash=Buffer.alloc(32,1).toString('base64url'),tag=createBlockStart(1,hash)
      const events=[handle.agent.session.append('user/message',tag,{surfaceOp:'append'}),
        handle.agent.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Real public source'}]}),{surfaceOp:'append'}),
        handle.agent.session.append('user/message',createBlockEnd(readBlockTag(tag)!),{surfaceOp:'append'})]
      for(const event of events) await binding.ordered.reserve(()=>event,fixed=>binding.store.acceptRaw({kind:'ordinary',event:fixed}))
      await f.ctx.sessionPersistence.flush()
      const sourcePin=binding.borrowInitializationSource()
      let durable
      try {
        durable=await sourcePin.run(async()=>{
          const source=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
          try {return await source.read(0)} finally {await source.close()}
        })
      } finally {await sourcePin.release()}
      expect(events.map(event=>durable.events[event.seq])).toEqual(events)
      const end=events.at(-1)!,sealed=await binding.store.sealBlock({blockNumber:blockNumber(1),endEvent:end,history:{tokens:5000,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(end.seq+1),anchorOffset:0}})
      const fixed=await binding.ordered.captureCurrent(()=>binding.store.captureContext({rawEnd:rawCut(end.seq+1),blockNumbers:[blockNumber(1)]}))
      await binding.store.acceptPrecheck({context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,inputTokens:100,controlOverrides:null},history:{measurementActivityId:sealed.foregroundHistoryMeasurementActivityId},blocks:[]})
      await binding.store.acceptSilence({referenceTaskStartActivityId:null,reason:'Controlled retry retains silence'})
      const fresh={kind:'fresh' as const,sourceEndActivityId:sealed.sealActivityId,basisActivityId:fixed.basisActivityId,instruction:{text:'Frozen instruction'},blockNumbers:[blockNumber(1)]}
      const actualBatch=binding.store.beginSummaryBatch(fresh)
      fresh.instruction.text='caller mutation after issue'
      const batch=await actualBatch;if(batch===null) throw new Error('Fresh actual summary unexpectedly reused results')
      expect((await binding.store.readPayloads({payloadIds:[batch.instructionPayloadId]}))[0]!.value).toEqual({text:'Frozen instruction'})
      const call=await binding.store.beginMaintenanceCall({taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'Frozen instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      // A deterministic actual response observation exercises the domain source. This is no
      // model-quality or production scheduling claim; the native/model bridges have separate tests.
      const response=await binding.store.finishMaintenanceCall({startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'Scripted actual output'}],replayMessage:null,retainedToolCalls:null}})
      const partial=await binding.store.recordSummaryValidation({callEndActivityId:response.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'partial',reason:'missing minimal'}]})
      const result={blockNumber:blockNumber(1),acceptedAtValidationActivityId:partial.validationActivityId,reduced:'Evidence😀',minimal:'Memory🧠',retentionLevel:0 as const,audit:auditFixture(1,hash,'Evidence😀','Memory🧠')}
      const rejected=changes.length
      await expect(binding.store.completeSummary({batchStartActivityId:batch.batchStartActivityId,results:[result]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(changes).toHaveLength(rejected);expect((await binding.store.readBlock({number:blockNumber(1)}))!.summary).toBeNull()
      await expect(binding.store.completeSummary({batchStartActivityId:batch.batchStartActivityId,results:[{...result,minimal:''}]})).rejects.toThrow('readable text')
      expect((await binding.store.readIdentity()).sessionId).toBe(handle.agent.id)
      const accepted=await binding.store.recordSummaryValidation({callEndActivityId:response.endActivityId,diagnostic:{repair:'actual'},targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
      const input:CompleteSummary={batchStartActivityId:batch.batchStartActivityId,results:[{...result,acceptedAtValidationActivityId:accepted.validationActivityId}]}
      const notifications=changes.length
      let posted=0
      expect(nativeSqlBoundary.active.size).toBe(1)
      const [worker]=nativeSqlBoundary.active.keys()
      const sends=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {
        for(const field of ['reduced','minimal'] as const) for(const scalar of ['\ud800','\udfff']) {
          const invalid={...input.results[0]!,[field]:scalar}
          invalid.audit=auditFixture(1,hash,invalid.reduced,invalid.minimal)
          await expect(binding.store.completeSummary({...input,results:[invalid]})).rejects.toThrow('well-formed Unicode')
        }
        expect(posted).toBe(0)
        expect(changes).toHaveLength(notifications)
      } finally {await sends.join();sends.restore()}
      expect((await binding.store.readBlock({number:blockNumber(1)}))!.summary).toBeNull()
      expect((await binding.store.readIdentity()).sessionId).toBe(handle.agent.id)
      const pending=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {expect(pending.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(batch.batchStartActivityId)!.endActivityId).toBeNull()} finally {pending.close()}
      // This controlled coordinator counterpart protects reservation vs actual issue. It adds
      // no production permit and does not claim the later runtime maintenance driver is wired.
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
      const blocker=binding.ordered.reserve(()=>undefined,async()=>{entered.resolve();await release.promise})
      await entered.promise
      let stopped=false,issued=0
      const cancelled=binding.run(()=>binding.ordered.reserve(()=>input,async fixed=>{
        if(stopped) return null
        issued++;return binding.store.completeSummary(fixed)
      }))
      stopped=true;release.resolve();await blocker;expect(await cancelled).toBeNull();expect(issued).toBe(0)
      expect((await binding.store.readBlock({number:blockNumber(1)}))!.summary).toBeNull()
      const issue=Promise.withResolvers<void>()
      const actual=binding.run(()=>binding.ordered.reserve(()=>input,fixed=>{issued++;const sql=binding.store.completeSummary(fixed);issue.resolve();return sql})),caller=new AbortController()
      await issue.promise
      const waiting=waitForExecution(actual,caller.signal);caller.abort(new Error('summary waiter stopped'))
      await expect(waiting).rejects.toThrow('summary waiter stopped')
      const closing=binding.drain(),completion=await actual
      expect(issued).toBe(1);expect(await closing).toEqual({release:'released',errors:[]})
      expect(changes.filter(change=>change.kind==='summary-batch-end')).toHaveLength(1)
      await handle.dispose();expect(await owner.closed).toEqual({release:'released',errors:[]})
      const next=await tryAcquireTargetGuard(paths,true);if(next===undefined) throw new Error('Stable summary guard disappeared')
      const reopenedChanges:StoreCommit[]=[],store=SessionStore.open({guard:next,meterSignature:'summary-meter',onCommitted:change=>reopenedChanges.push(change)})
      try {
        await store.ready;expect(await store.completeSummary(input)).toEqual(completion)
        expect(await store.beginSummaryBatch({kind:'retry',retryOfBatchStartActivityId:batch.batchStartActivityId})).toBeNull()
        expect(reopenedChanges).toEqual([])
        expect((await store.readMaintenanceMode()).mode).toBe('silenced')
        const current=await store.readBlock({number:blockNumber(1)})
        expect(current!.rating!.retentionLevel).toBe(0)
        const bodies=await store.readPayloads({payloadIds:[current!.summary!.reducedPayloadId,current!.summary!.minimalPayloadId]})
        expect(bodies.map(body=>body.value)).toEqual(['Evidence😀','Memory🧠'])
        const refs=await store.readSourceRefs({blockNumbers:[blockNumber(1)],rawEnd:rawCut(end.seq+1)})
        expect(refs.blocks[0]!.raw.map(ref=>ref.seq)).toEqual(events.map(event=>event.seq))
      } finally {expect((await store.close()).release).toBe('released');await next.release()}
    } finally {await f.dispose()}
  })
})
