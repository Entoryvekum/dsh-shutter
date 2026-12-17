import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import { createStartupTestContext } from '../startup-context.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { installStorageOwner,claimStorageBinding } = await import(new URL('../../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('complete initialization through real DSH source and resource ownership',()=>{
  it('checkpoints the fixed public source, initializes in its Binding, and reopens only after actual owner close',async()=>{
    const f=await createStartupTestContext(false)
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId('complete-enrollment-core')})
      // A real pre-management control is part of the verified initial prefix, never a managed gap.
      handle.agent.session.append('model/selection',{provider:'fixed',model:'test-model'})
      await f.ctx.sessionPersistence.flush()
      const source=await f.ctx.sessionPersistence.open(handle.agent.id,'read')
      const prefix=await source.read(0)
      await source.close()
      const root=await materializeStorageRoot(join(f.storageRoot,'session-sql')),paths=sessionPaths(root,handle.agent.id)
      const guard=await tryAcquireTargetGuard(paths,false)
      if(guard===undefined) throw new Error('New explicit target guard disappeared')
      const owner=installStorageOwner({agent:handle.agent,canonicalRoot:root,persistenceIdentity:f.ctx.sessionPersistence.identity,guard})
      const binding=await handle.agent.runMaintenance(async()=>{
        const value=claimStorageBinding(owner,held=>SessionStore.initialize({guard:held,meterSignature:'real-initial-meter'},
          {rawEvents:prefix.events,routes:[{provider:'fixed',model:'test-model',price:{fixedCost:1,tiers:[
            {tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},
          ]}}]}))
        expect(owner.readRuntime()).toBeUndefined()
        expect((await value.ready).enrollmentActivityId).not.toBeNull()
        await value.prepareResources()
        return value
      })
      const identity=await binding.store.readIdentity(),pin=binding.borrowInitializationSource()
      const refs=await pin.run(()=>binding.store.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(prefix.events.length)}))
      await pin.release()
      expect(refs.map(ref=>ref.eventHash)).toEqual(prefix.events.map(event=>canonicalJsonHash(event).hash))
      expect(refs.every(ref=>ref.activityId<identity.enrollmentActivityId!)).toBe(true)
      // This initializer privately holds its actual source generation. Without the business feed/gate
      // there is still no public runtime, even though complete enrollment itself was genuinely committed.
      expect(owner.readRuntime()).toBeUndefined()
      expect(await binding.drain()).toEqual({release:'released',errors:[]})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      await handle.dispose()
      expect(await owner.closed).toEqual({release:'released',errors:[]})
      const next=await tryAcquireTargetGuard(paths,true)
      if(next===undefined) throw new Error('Existing stable guard disappeared')
      const reopened=SessionStore.open({guard:next,meterSignature:'real-initial-meter'})
      try {
        expect(await reopened.ready).toEqual(identity)
        expect(await reopened.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(prefix.events.length)})).toEqual(refs)
      } finally {expect((await reopened.close()).release).toBe('released');await next.release()}
    } finally {await f.dispose()}
  })
})
