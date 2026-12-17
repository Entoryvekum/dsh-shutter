import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut } from '../../src/storage/primitives.js'
import type { BeginDecisionTask } from '../../src/storage/maintenance/maintenance-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { decisionTaskFixture } from './decision-task-fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('actual worker decision task / original sample / maintenance-source chain',()=>{
  it('commits one issued task after waiter cancellation and reopens real references before a new owner starts a fresh task/call',async()=>{
    const f=await decisionTaskFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-decision-worker-')),resources:Store[]=[]
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'decision-source');await backup(f.db,paths.databasePath)
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Explicit decision resource lost its real guard')
      const changes:StoreCommit[]=[],store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted(change){
        if(change.kind==='decision-task-start') {
          const read=new DatabaseSync(paths.databasePath,{readOnly:true})
          try {
            expect(read.prepare('SELECT COUNT(*) n FROM decision_task_targets WHERE taskStartActivityId=?').get(change.activityId)!.n).toBe(2)
            expect(read.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0)
          } finally {read.close()}
        }
        changes.push(change)
      }});resources.push(store);await store.ready
      await expect(store.beginDecisionTask({...f.input,targets:[]})).rejects.toThrow('nonempty')
      expect(changes).toEqual([])
      const input=structuredClone(f.input) as BeginDecisionTask,actual=store.beginDecisionTask(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(input.schedulingRoute as {provider:string}).provider='future caller mutation'
      ;(input.targets as unknown as unknown[]).pop()
      caller.abort(new Error('only decision start waiter cancelled'))
      await expect(waiting).rejects.toThrow('only decision start waiter cancelled')
      const closing=store.close(),first=await actual
      expect(first.targets).toEqual(f.input.targets);expect(Object.isFrozen(first.targets[0])).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]})
      expect(changes).toEqual([{kind:'decision-task-start',activityId:first.taskStartActivityId,blockNumbers:[1,2]}])
      const read=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        expect(read.prepare('SELECT COUNT(*) n FROM decision_tasks').get()!.n).toBe(1)
        expect(read.prepare('SELECT provider,model FROM routes WHERE routeId=?').get(first.schedulingRouteId)).toEqual({provider:'p',model:'m'})
      } finally {read.close()}
      const reopened=SessionStore.open({guard,meterSignature:'decision-meter'});resources.push(reopened);await reopened.ready
      // An unfinished historical task grants no restart permission. The new owner captures an
      // actual current ordinary I and creates a NEW task; old sample identities remain fixed.
      const current=await reopened.captureContext({rawEnd:rawCut(f.session.seq),blockNumbers:[]})
      const measured=await reopened.acceptPrecheck({context:{dependsOnActivityId:current.dependsOnActivityId!,basisActivityId:current.basisActivityId,inputTokens:300,controlOverrides:null},history:{measurementActivityId:first.foregroundHistoryMeasurementActivityId},blocks:[]})
      const second=await reopened.beginDecisionTask({...f.input,contextMeasurementActivityId:measured.contextMeasurementActivityId})
      expect(second.taskStartActivityId).toBeGreaterThan(first.taskStartActivityId);expect(second.targets).toEqual(first.targets)
      const call=await reopened.beginMaintenanceCall({taskStartActivityId:second.taskStartActivityId,route:{provider:'p',model:'m'},price:f.price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'actual fresh decision instruction'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      const end=await reopened.finishMaintenanceCall({startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[{type:'text',text:'scripted complete response, not yet accepted'}],replayMessage:null,retainedToolCalls:null}})
      const detail=await reopened.readCallDetails({kind:'call',startActivityId:call.startActivityId})
      expect(detail.calls[0]).toMatchObject({purpose:'decision',taskStartActivityId:second.taskStartActivityId,basisActivityId:current.basisActivityId,end:{activityId:end.endActivityId}})
      const sources=await reopened.captureCallReferences({route:{provider:'p',model:'m'},price:f.price,excludedUnpulledStartActivityIds:[]})
      expect(sources.inputs[0]).toMatchObject({purpose:'decision',taskStartActivityId:second.taskStartActivityId,basisActivityId:current.basisActivityId,rawEnd:f.session.seq})
      const overview=await reopened.readOverview()
      expect(overview.counts.find(count=>count.purpose==='decision')!.calls).toBe(1)
      const inspector=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {expect(inspector.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0);expect(inspector.prepare('PRAGMA foreign_key_check').all()).toEqual([])} finally {inspector.close()}
      expect(await reopened.close()).toEqual({release:'released',errors:[]})
    } finally {await Promise.all(resources.map(store=>store.close()));if(guard!==undefined) await guard.release();await f.close();await rm(directory,{recursive:true,force:true})}
  })
})
