import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { AcceptPrecheck } from '../../src/storage/accounting/context-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('actual worker precheck measurement transaction',()=>{
  it('fixes input before IO, commits the baseline after waiter cancellation, reuses real facts on reopen and faults conflicting evidence',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-precheck-worker-')),resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'precheck-worker'),guard={paths,assertHeld(){}},changes:StoreCommit[]=[]
      const store=SessionStore.initialize({guard,meterSignature:'meter',onCommitted:change=>{
        if(change.kind==='local-measurement') {
          const read=new DatabaseSync(paths.databasePath,{readOnly:true})
          try {
            expect(read.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(change.activityId)!.baselineMeasurementActivityId).toBe(change.activityId)
            expect(read.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0)
          } finally {read.close()}
        }
        changes.push(change)
      }},{rawEvents:[{seq:0,type:'model/selection',time:1,data:{provider:'p',model:'m'}}],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:0,outputPrice:0}]}}]})
      resources.push(store);await store.ready
      const fixed=await store.captureContext({rawEnd:rawCut(1),blockNumbers:[]})
      const input:AcceptPrecheck={context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,controlOverrides:null,inputTokens:150},
        history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:0,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(1),anchorOffset:0}},blocks:[]}
      const original=structuredClone(input),actual=store.acceptPrecheck(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      ;(input.context as {inputTokens:number}).inputTokens=999
      caller.abort(new Error('precheck waiter cancelled'))
      await expect(waiting).rejects.toThrow('precheck waiter cancelled')
      const closing=store.close(),accepted=await actual
      expect(Object.isFrozen(accepted)).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]})
      expect(changes.map(change=>change.kind)).toEqual(['enrollment','local-measurement'])
      const replayed:StoreCommit[]=[],reopened=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>replayed.push(change)});resources.push(reopened);await reopened.ready
      expect(await reopened.acceptPrecheck(original)).toEqual(accepted)
      expect(replayed).toEqual([])
      await expect(reopened.acceptPrecheck({...original,context:{...original.context,dependsOnActivityId:activityId(9999)}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await reopened.readIdentity()).enrollmentActivityId).not.toBeNull()
      await expect(reopened.acceptPrecheck({...original,context:{...original.context,inputTokens:151}})).rejects.toMatchObject({name:'Error',message:'Same actual context source/control has conflicting complete measurement'})
      const closed=await reopened.closed
      expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(replayed).toEqual([])
      const read=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {
        expect(read.prepare('SELECT inputTokens FROM local_measurements').get()!.inputTokens).toBe(150)
        expect(read.prepare('SELECT COUNT(*) n FROM local_measurements').get()!.n).toBe(1)
        expect(read.prepare('SELECT COUNT(*) n FROM foreground_history_measurements').get()!.n).toBe(1)
      } finally {read.close()}
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })
})
