import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('real worker raw source corruption boundary',()=>{
  it('fails the exact broken parent, closes the actual database, and does not repair or notify a replay',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-raw-corrupt-')),resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'broken-raw'),guard={paths,assertHeld(){}},event={seq:0,type:'model/selection',time:1,data:{provider:'p',model:'m'}}
      const initial=SessionStore.initialize({guard,meterSignature:'meter'},{rawEvents:[event],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:0,outputPrice:0}]}}]})
      resources.push(initial);await initial.ready;await initial.close()
      const fault=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {fault.exec('DELETE FROM activities WHERE activityId=(SELECT activityId FROM raw_events WHERE seq=0)')} finally {fault.close()}
      const changes:StoreCommit[]=[],store=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});resources.push(store);await store.ready
      const actual=store.acceptRaw({kind:'ordinary',event})
      await expect(actual).rejects.toMatchObject({name:'Error',message:'Accepted raw event has a missing or invalid parent activity'})
      const failure=await actual.catch((cause:unknown)=>cause) // Observe that same failed actual, never issue a second replay.
      const closed=await store.closed
      expect(closed.release).toBe('released')
      expect(closed.errors).toHaveLength(1)
      expect(closed.errors[0]).toBe(failure)
      expect((closed.errors[0] as Error).message).toContain('missing or invalid parent activity')
      expect(changes).toEqual([])
      await expect(store.readIdentity()).rejects.toBe(failure)
      expect(await store.close()).toBe(closed)
      const reopened=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});resources.push(reopened);await reopened.ready
      const replay=reopened.acceptRaw({kind:'ordinary',event})
      await expect(replay).rejects.toMatchObject({name:'Error',message:'Accepted raw event has a missing or invalid parent activity'})
      const replayFailure=await replay.catch((cause:unknown)=>cause),reclosed=await reopened.closed
      expect(replayFailure).not.toBe(failure) // A new actual worker reports its own original Error, not the old module's instance.
      expect(reclosed.release).toBe('released');expect(reclosed.errors).toHaveLength(1)
      expect(reclosed.errors[0]).toBe(replayFailure)
      await expect(reopened.readIdentity()).rejects.toBe(replayFailure)
      expect(await reopened.close()).toBe(reclosed)
      expect(changes).toEqual([])
      const read=new DatabaseSync(paths.databasePath,{readOnly:true})
      try {expect(read.prepare('SELECT 1 FROM activities WHERE activityId=(SELECT activityId FROM raw_events WHERE seq=0)').get()).toBeUndefined()} finally {read.close()}
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })
})
