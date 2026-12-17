import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { CaptureContextInput } from '../../src/storage/accounting/context-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import { createFoundationFixture } from './fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('built worker asynchronous narrow readers',()=>{
  it('uses real enrollment for the empty cut, freezes input/DTOs, keeps rejected reads reusable and reopens after actual close',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-reads-worker-')),resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'reader-owner'),guard={paths,assertHeld(){}},changes:StoreCommit[]=[]
      const store=SessionStore.initialize({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)},{rawEvents:[],routes:[{provider:'provider',model:'model',price:{fixedCost:0,tiers:[
        {tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:0,outputPrice:0},
      ]}}]});resources.push(store)
      const selection:CaptureContextInput={rawEnd:rawCut(0),blockNumbers:[]}
      const actual=store.captureContext(selection),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(selection as {rawEnd:number}).rawEnd=99
      caller.abort(new Error('reader waiter cancelled'))
      await expect(waiting).rejects.toThrow('reader waiter cancelled')
      const identity=await store.ready,view=await actual
      expect(identity.enrollmentActivityId).not.toBeNull()
      expect(view).toMatchObject({rawEnd:0,dependsOnActivityId:null,firstManagedRawBoundary:0,blocks:[],openBlock:null,historyAnchor:null,historyWindow:[],
        quality:{current:null,baseline:null,firstExhaustion:null},
        statistics:{sealedBlocks:0,summarizedBlocks:0},volume:{pendingTokens:0,pendingMeasurements:0}})
      expect(Object.isFrozen(view)).toBe(true);expect(Object.isFrozen(view.blocks)).toBe(true)
      expect(view.basisActivityId).toBeGreaterThanOrEqual(identity.enrollmentActivityId!)
      const initialized=await store.readOverview()
      expect(initialized.enrollmentActivityId).toBe(identity.enrollmentActivityId)
      expect(initialized.prices).toHaveLength(1)
      expect(initialized.prices[0]!.activityId).toBeGreaterThan(identity.enrollmentActivityId!)
      expect(view.basisActivityId).toBe(initialized.prices[0]!.activityId) // Initial real price adoption follows enrollment in the same TX.
      await expect(store.captureContext({rawEnd:rawCut(1),blockNumbers:[]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(store.captureContext({rawEnd:rawCut(0),blockNumbers:[blockNumber(1),blockNumber(1)]})).rejects.toThrow('repeats')
      const emptyPage={basisActivityId:view.basisActivityId,foregroundHistory:null,blocks:[],nextAfterNumber:null}
      expect(await store.readBlocks({afterNumber:null,limit:2})).toEqual(emptyPage)
      expect(await store.readBlock({number:blockNumber(1)})).toBeUndefined()
      expect(await store.readBlock({hash:'A'.repeat(8)})).toBeUndefined()
      await expect(store.readBlock({hash:'bad'})).rejects.toThrow('hash selector')
      await expect(store.readBlock({number:blockNumber(1),hash:'A'.repeat(8)})).rejects.toThrow('exactly one')
      const refs=await store.readSourceRefs({rawEnd:rawCut(0),blockNumbers:[]})
      expect(refs).toEqual({basisActivityId:view.basisActivityId,rawEnd:0,blocks:[]})
      await expect(store.readSourceRefs({rawEnd:rawCut(1),blockNumbers:[]})).rejects.toThrow('has not been accepted')
      expect(await store.readIdentity()).toEqual(identity)
      expect(changes.map(change=>change.kind)).toEqual(['enrollment'])
      const pending=store.captureContext({rawEnd:rawCut(0),blockNumbers:[]}),closed=store.close()
      expect(await pending).toEqual(view)
      expect(await closed).toEqual({release:'released',errors:[]})
      const reopened=SessionStore.open({guard,meterSignature:'meter'});resources.push(reopened)
      expect(await reopened.ready).toEqual(identity)
      expect(await reopened.captureContext({rawEnd:rawCut(0),blockNumbers:[]})).toEqual(view)
      expect(await reopened.readBlocks({afterNumber:null,limit:1})).toEqual(emptyPage)
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })

  it('does not publish an uninitialized resource as a healthy empty business view',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-reads-resource-')),resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'unpublished-resource'),guard={paths,assertHeld(){}}
      createFoundationFixture(paths)
      const store=SessionStore.open({guard,meterSignature:'fixture-meter'});resources.push(store)
      expect((await store.ready).enrollmentActivityId).toBeNull()
      await expect(store.captureContext({rawEnd:rawCut(0),blockNumbers:[]})).rejects.toThrow('not managed')
      await expect(store.readBlocks({afterNumber:null,limit:1})).rejects.toThrow('not managed')
      await expect(store.readBlock({number:blockNumber(1)})).rejects.toThrow('not managed')
      await expect(store.readSourceRefs({rawEnd:rawCut(0),blockNumbers:[]})).rejects.toThrow('not managed')
      expect((await store.readIdentity()).enrollmentActivityId).toBeNull()
      expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })
})
