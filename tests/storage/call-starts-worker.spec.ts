import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { activityBasis, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { BeginForegroundCall } from '../../src/storage/accounting/call-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('actual worker call-start acceptance',()=>{
  it('commits the source atomically after a caller stops waiting, notifies after commit, and reopens without replay',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-call-worker-'))
    const resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'call-source'),guard={paths,assertHeld(){}}
      const initial=SessionStore.initialize({guard,meterSignature:'call-meter'},{routes:[{provider:'provider',model:'model',price:{fixedCost:1,tiers:[
        {tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},
      ]}}],rawEvents:[{seq:0,type:'model/selection',time:1,data:{provider:'provider',model:'model'}}]})
      resources.push(initial)
      await initial.ready
      const fixed=await initial.captureContext({rawEnd:rawCut(1),blockNumbers:[]})
      // Actual first context/history/baseline acceptance is the prerequisite, with controlled
      // domain readings. Native and the production driver are exercised by their own tests.
      const precheck=await initial.acceptPrecheck({context:{dependsOnActivityId:fixed.dependsOnActivityId!,basisActivityId:fixed.basisActivityId,controlOverrides:null,inputTokens:150},
        history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:0,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(1),anchorOffset:0}},blocks:[]})
      const basis=precheck.contextMeasurementActivityId
      await initial.close()
      const changes:StoreCommit[]=[]
      const store=SessionStore.open({guard,meterSignature:'call-meter',onCommitted(change){
        const reader=new DatabaseSync(paths.databasePath,{readOnly:true})
        try {
          expect(reader.prepare('SELECT startActivityId FROM foreground_requests WHERE startActivityId=?').get(change.activityId)).toBeDefined()
          expect(reader.prepare('SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get())
            .toEqual({calls:1,openCalls:1,localIncompleteCalls:1,providerIncompleteCalls:1})
        } finally {reader.close()}
        changes.push(change)
      }})
      resources.push(store)
      const input:BeginForegroundCall={route:{provider:'provider',model:'model'},price:{fixedCost:1,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]},
        inputBasisActivityId:activityBasis(basis),generationOptions:{},inputOverride:null,actualInputTokens:150,
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},
        normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}}
      await expect(store.beginForegroundCall({...input,actualInputTokens:NaN})).rejects.toThrow('finite')
      await expect(store.beginForegroundCall({...input,generationOptions:{temperature:0}} as unknown as BeginForegroundCall)).rejects.toThrow('Unexpected or missing request-control fields')
      await expect(store.beginForegroundCall({...input,inputOverride:{controlOverrides:{set:{tools:[]},omit:[]}}})).rejects.toThrow('nonempty codec text')
      expect((await store.readIdentity()).sessionId).toBe(paths.sessionId)
      expect(changes).toEqual([])
      const actual=store.beginForegroundCall(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      caller.abort(new Error('caller stopped'))
      await expect(waiting).rejects.toThrow('caller stopped')
      const closing=store.close(),accepted=await actual
      expect(await closing).toEqual({release:'released',errors:[]})
      expect(changes).toEqual([{kind:'foreground-request-start',activityId:accepted.startActivityId}])
      const reopened=SessionStore.open({guard,meterSignature:'call-meter'})
      resources.push(reopened)
      try {
        await reopened.ready
        expect((await reopened.readIdentity()).enrollmentActivityId).not.toBeNull()
        const reader=new DatabaseSync(paths.databasePath,{readOnly:true})
        try {
          expect(reader.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(1)
          expect(reader.prepare('SELECT endActivityId,endPullObserved FROM foreground_requests').get()).toEqual({endActivityId:null,endPullObserved:null})
        } finally {reader.close()}
      } finally {await reopened.close()}
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })
})
