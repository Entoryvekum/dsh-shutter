import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe,expect,it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { blockNumber } from '../../src/storage/primitives.js'
import { OrderedSession } from '../../src/storage/core/ordered-session.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import type { CaptureDecisionEconomics, CompleteDecision, DecisionChoice, DecisionEconomicSources } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const hash=(n:number)=>Buffer.alloc(32,n).toString('base64url')
/** Controlled already-measured IO witnesses test the SQL/worker contract, not actual Native
 * geometry or model quality. Actual task, call, end and decision use the public Store methods. */
function witnesses(source:DecisionEconomicSources,shared=0):CompleteDecision {
  const D=source.task.targets.filter(target=>target.choice.targetRepresentation!==target.interval.sample.sourceRepresentation),reference=source.tier.previewSource?.reference
  return {taskStartActivityId:source.task.taskStartActivityId,callEndActivityId:source.task.callEndActivityId,choices:source.task.targets.map(target=>target.choice),lowerTolerance:0.1,
    plan:{inputTokens:source.task.context.inputTokens,planTokens:50,rewritePosition:10,inputHash:hash(1),planHash:hash(2),
      coverage:D.map((target,index)=>({id:String(target.choice.blockNumber),ranges:[{start:20+index*50,end:40+index*50}],start:20+index*50,end:40+index*50}))},
    economics:{basisActivityId:source.basisActivityId,liveReferences:[],routes:source.cache.routes.map(route=>({routeId:route.routeId,comparisons:route.alternatives.map(alternative=>({source:alternative.source,
      referenceInputHash:alternative.source.kind==='call' ? hash(route.routeId+2):null,sharedPrefixTokens:alternative.source.kind==='none' ? 0:alternative.source.kind==='unassociated' ? null:shared}))})),
      preview:source.tier.previewSource===null ? null:reference?.kind==='no-prior' ? {status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}
        :reference?.kind==='unknown'||reference?.inputTokens===null ? {status:'unknown',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}
          :{status:'known',referenceInputHash:hash(9),referenceInputTokens:reference!.inputTokens,normalMissTokens:source.task.context.inputTokens-reference!.inputTokens!}}}
}
async function fixture() {
  const source=await decisionEconomicFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-final-decision-worker-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),'decision-source');await backup(source.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,changes:StoreCommit[]=[],stores:Store[]=[]
  const inspect=<T>(read:(db:DatabaseSync)=>T):T=>{const db=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true});try{return read(db)}finally{db.close()}}
  const open=()=>{
    const store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted(change){
      if(change.kind==='decision') inspect(db=>{
        expect(db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=(SELECT resultOfActivityId FROM activities WHERE activityId=?)').get(change.activityId)!.endActivityId).toBe(BigInt(change.activityId))
        expect(db.prepare('SELECT blockNumber FROM decision_choices WHERE decisionActivityId=? ORDER BY blockNumber').all(change.activityId).map(row=>Number(row.blockNumber))).toEqual(change.blockNumbers)
        expect(db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(change.activityId)).toEqual({beforeMeasurementActivityId:null,beforeAdoptionActivityId:null})
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
      })
      changes.push(change)
    }})
    stores.push(store);return store
  }
  const store=open();await store.ready
  async function task(options:{force?:boolean;route?:{provider:string;model:string}}={}) {
    const started=await store.beginDecisionTask({...source.input,force:options.force??false,schedulingRoute:options.route??source.input.schedulingRoute})
    const call=await store.beginMaintenanceCall({taskStartActivityId:started.taskStartActivityId,route:{provider:'maintenance',model:'engine'},price:source.price,generationOptions:{},baseCallStartActivityId:null,
      parts:[{payload:'fixed actual decision instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
    const end=await store.finishMaintenanceCall({startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'scripted complete choices'}],replayMessage:null,retainedToolCalls:null}})
    const choices:DecisionChoice[]=source.input.targets.map(target=>({blockNumber:target.blockNumber,hash:String(source.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash),targetRepresentation:'hidden',retentionLevel:null}))
    const capture:CaptureDecisionEconomics={taskStartActivityId:started.taskStartActivityId,callEndActivityId:end.endActivityId,choices,planInputTokens:50,liveReferences:[]}
    return {started,call,end,choices,capture}
  }
  return {source,paths,guard,store,changes,inspect,task,open,async close(){await Promise.all(stores.map(value=>value.close()));await guard.release();await source.close();await rm(directory,{recursive:true,force:true})}}
}

describe('actual asynchronous final decision and fixed economic command bridge',()=>{
  it('commits after waiter cancellation, observes the actual notification before addressed replay, and drains/reopens without duplicate facts',async()=>{
    const f=await fixture(),ordered=new OrderedSession()
    try {
      const task=await f.task();f.changes.length=0
      const execution=ordered.reserve(()=>structuredClone(task.capture),async input=>{
        const source=await f.store.captureDecisionEconomics(input)
        expect(Object.isFrozen(source.task.targets[0]!.interval.sample)).toBe(true)
        expect(f.changes).toEqual([])
        const fixed=witnesses(source),replay=structuredClone(fixed),first=f.store.completeDecision(fixed),caller=new AbortController(),waiting=waitForExecution(first,caller.signal)
        ;(fixed.choices as unknown as unknown[]).pop()
        ;(fixed.plan as {planTokens:number}).planTokens=300
        caller.abort(new Error('only completion waiter left'));await expect(waiting).rejects.toThrow('only completion waiter left')
        // onCommitted deliberately opens a separate read-only SQL connection. Its short
        // shared lock may legitimately make a concurrent replay COMMIT return SQLITE_BUSY.
        // Complete that real observation before issuing replay; Ordered/concurrency cases
        // below protect their own controlled ordering without assuming lock-free readers.
        const a=await first,again=f.store.completeDecision(replay),closing=f.store.close(),b=await again
        expect(a).toEqual(b);expect(a.authorizedBlockNumbers).toEqual([1,2]);expect(Object.isFrozen(a.authorizedBlockNumbers)).toBe(true)
        expect(a.planMeasurementActivityId!).toBeLessThan(a.decisionActivityId)
        expect(await closing).toEqual({release:'released',errors:[]})
        return {result:a,input:witnesses(source)}
      })
      const {result,input}=await execution;expect(await ordered.close()).toEqual([])
      expect(f.changes).toEqual([{kind:'decision',activityId:result.decisionActivityId,blockNumbers:[1,2]}])
      f.inspect(db=>{
        expect(db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(1n)
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(1n)
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(2n)
        expect(db.prepare('SELECT representation FROM blocks WHERE number<=2 ORDER BY number').all()).toEqual([{representation:'raw'},{representation:'raw'}])
        expect(db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(0n)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      })
      const reopened=f.open();await reopened.ready
      expect(await reopened.completeDecision(input)).toEqual(result)
      expect(f.changes.filter(change=>change.kind==='decision')).toHaveLength(1)
    } finally {await ordered.close();await f.close()}
  })

  it('fixes a pure capture before IO and drains it after caller cancellation and immediate close without publishing facts',async()=>{
    const f=await fixture()
    try {
      const task=await f.task();f.changes.length=0
      const input=structuredClone(task.capture),actual=f.store.captureDecisionEconomics(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(input.choices as unknown as unknown[]).pop()
      ;(input as {planInputTokens:number}).planInputTokens=299
      caller.abort(new Error('capture waiter left'));await expect(waiting).rejects.toBe(caller.signal.reason)
      const closing=f.store.close(),source=await actual
      expect(source.task.targets.map(target=>target.choice)).toEqual(task.choices)
      expect(source.tier.input.afterTokens).toBe(50)
      expect(Object.isFrozen(source.cache.routes[0]!.alternatives)).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]});expect(f.changes).toEqual([])
      await expect(f.store.captureDecisionEconomics(task.capture)).rejects.toThrow('closing')
      const reopened=f.open();await reopened.ready
      expect(await reopened.captureDecisionEconomics(task.capture)).toEqual(source)
      f.inspect(db=>expect(db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n))
    } finally {await f.close()}
  })

  it('rejects malformed and incomplete inputs without notifying/faulting, then accepts whole renewal without plan or economic capture',async()=>{
    const f=await fixture()
    try {
      const task=await f.task();f.changes.length=0
      for(const capture of [{...task.capture,choices:[]},{...task.capture,planInputTokens:-1},{...task.capture,liveReferences:[{startActivityId:task.call.startActivityId,participation:'invented'}]}]) await expect(f.store.captureDecisionEconomics(capture as CaptureDecisionEconomics)).rejects.toThrow()
      const input:CompleteDecision={taskStartActivityId:task.started.taskStartActivityId,callEndActivityId:task.end.endActivityId,choices:task.choices.map(choice=>({...choice,targetRepresentation:'raw',retentionLevel:choice.blockNumber===1 ? 1:4})),lowerTolerance:0.1,plan:null,economics:null}
      await expect(f.store.completeDecision({...input,choices:[input.choices[0]!]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(f.changes).toEqual([]);expect((await f.store.readIdentity()).sessionId).toBe('decision-source')
      const result=await f.store.completeDecision(input)
      expect(result).toMatchObject({planMeasurementActivityId:null,authorizedBlockNumbers:[]})
      expect(await f.store.completeDecision(input)).toEqual(result)
      expect(f.changes).toEqual([{kind:'decision',activityId:result.decisionActivityId,blockNumbers:[1,2]}])
      expect((await f.store.readBlock({number:blockNumber(1)}))!.rating).toMatchObject({activityId:result.decisionActivityId,retentionLevel:1})
      f.inspect(db=>{
        expect(db.prepare('SELECT Hkv,Kcache,HStatus,KStatus FROM decisions').get()).toEqual({Hkv:null,Kcache:null,HStatus:'not-applicable',KStatus:'not-applicable'})
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
        expect(db.prepare('SELECT compressibleTokens FROM session_statistics').get()!.compressibleTokens).toBe(0n)
      })
    } finally {await f.close()}
  })

  it('accepts mixed complete choices and economic refusal while renewing only the unchanged member',async()=>{
    const f=await fixture()
    try {
      const task=await f.task(),choices:DecisionChoice[]=task.choices.map(choice=>choice.blockNumber===1 ? {...choice,targetRepresentation:'raw',retentionLevel:2}:choice)
      const source=await f.store.captureDecisionEconomics({...task.capture,choices});f.changes.length=0
      const result=await f.store.completeDecision(witnesses(source,300))
      expect(result.authorizedBlockNumbers).toEqual([]);expect(result.planMeasurementActivityId).not.toBeNull()
      expect((await f.store.readBlock({number:blockNumber(1)}))!.candidateMeasurementActivityId).toBeNull()
      expect((await f.store.readBlock({number:blockNumber(2)}))!.candidateMeasurementActivityId).toBe(f.source.input.targets[1]!.measurementActivityId)
      expect(f.changes).toEqual([{kind:'decision',activityId:result.decisionActivityId,blockNumbers:[1,2]}])
      f.inspect(db=>expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0n))
    } finally {await f.close()}
  })

  it('preserves force unknown K/B as NULL, returning true authorization without performing an application',async()=>{
    const f=await fixture()
    try {
      const task=await f.task({force:true,route:{provider:'new',model:'never-priced'}}),source=await f.store.captureDecisionEconomics(task.capture)
      const result=await f.store.completeDecision(witnesses(source))
      expect(result.authorizedBlockNumbers).toEqual([1,2])
      f.inspect(db=>{
        expect(db.prepare('SELECT Kcache,KStatus,Bnow,BStatus FROM decisions').get()).toEqual({Kcache:null,KStatus:'unknown',Bnow:null,BStatus:'unknown'})
        expect(db.prepare('SELECT COUNT(*) n FROM authorized_applications').get()!.n).toBe(2n)
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
      })
    } finally {await f.close()}
  })

  it('rejects intervening accepted facts after a fixed capture instead of silently choosing a new b_E',async()=>{
    const f=await fixture()
    try {
      const task=await f.task(),source=await f.store.captureDecisionEconomics(task.capture),input=witnesses(source)
      await f.store.acceptProviderCallEntry({dependsOnActivityId:task.end.endActivityId,quantities:{uncachedInput:1,cacheRead:0,cacheWrite:0,output:1}})
      f.changes.length=0
      await expect(f.store.completeDecision(input)).rejects.toThrow('no longer the actual fixed tail')
      expect(f.changes).toEqual([]);expect((await f.store.readIdentity()).sessionId).toBe('decision-source')
      f.inspect(db=>{
        expect(db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(task.started.taskStartActivityId)!.endActivityId).toBeNull()
        expect(db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
      })
    } finally {await f.close()}
  })

  it('faults a broken promised original rating on completed replay instead of returning a healthy duplicate',async()=>{
    const f=await fixture()
    try {
      const task=await f.task(),source=await f.store.captureDecisionEconomics(task.capture),input=witnesses(source),result=await f.store.completeDecision(input)
      const damaged=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {damaged.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=?').run(source.task.targets[0]!.interval.sample.ratingActivityId!,1)} finally {damaged.close()}
      await expect(f.store.completeDecision(input)).rejects.toThrow('original rating')
      const closed=await f.store.closed
      expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(f.changes.filter(change=>change.kind==='decision')).toEqual([{kind:'decision',activityId:result.decisionActivityId,blockNumbers:[1,2]}])
      f.inspect(db=>{
        expect(db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(1n)
        expect(db.prepare('SELECT endActivityId FROM decision_tasks WHERE startActivityId=?').get(task.started.taskStartActivityId)!.endActivityId).toBe(BigInt(result.decisionActivityId))
      })
    } finally {await f.close()}
  })

  it('holds capture and complete in one actual Ordered action while later accounting waits, even when its caller cancels',async()=>{
    const f=await fixture(),ordered=new OrderedSession(),captured=Promise.withResolvers<DecisionEconomicSources>(),native=Promise.withResolvers<void>()
    try {
      const task=await f.task();f.changes.length=0
      const actual=ordered.reserve(()=>structuredClone(task.capture),async input=>{
        const source=await f.store.captureDecisionEconomics(input);captured.resolve(source)
        await native.promise
        return f.store.completeDecision(witnesses(source))
      })
      void actual.catch(captured.reject)
      const source=await captured.promise
      let laterStarted=false
      const later=ordered.reserve(()=>task.end.endActivityId,end=>{
        laterStarted=true;return f.store.acceptProviderCallEntry({dependsOnActivityId:end,quantities:{uncachedInput:1,cacheRead:0,cacheWrite:0,output:1}})
      })
      const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal);caller.abort(new Error('stop waiting for Native comparison'))
      await expect(waiting).rejects.toBe(caller.signal.reason);expect(laterStarted).toBe(false)
      const draining=ordered.close();native.resolve()
      const result=await actual,entry=await later
      expect(entry.measurementActivityId).toBeGreaterThan(result.decisionActivityId)
      expect(await draining).toEqual([])
      expect(await f.store.completeDecision(witnesses(source))).toEqual(result)
      expect(f.changes.map(change=>change.kind)).toEqual(['decision','provider-measurement'])
      expect(result.authorizedBlockNumbers).toEqual([1,2])
    } finally {native.resolve();await ordered.close();await f.close()}
  })
})
