import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { createFoundationFixture } from './fixture.js'
import { createForegroundInputOverride } from '../../src/call/request-message-overrides.js'
import { localRequestPartMessage } from '../../src/call/request-message.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')

describe('real worker cold payload ownership',()=>{
  it('fixes explicit addresses before IO, keeps actual reading after waiter cancellation, reopens, and faults present corrupted content',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-payload-worker-')),resources:Store[]=[]
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'payload-owner'),guard={paths,assertHeld(){}},changes:StoreCommit[]=[]
      const price={fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}
      const store=SessionStore.initialize({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)},{rawEvents:[{seq:0,type:'model/selection',time:1,data:{provider:'p',model:'m'}}],routes:[{provider:'p',model:'m',price}]});resources.push(store);await store.ready
      const fixed=await store.captureContext({rawEnd:rawCut(1),blockNumbers:[]})
      await store.acceptPrecheck({context:{basisActivityId:fixed.basisActivityId,dependsOnActivityId:fixed.dependsOnActivityId!,controlOverrides:null,inputTokens:100},history:{dependsOnActivityId:fixed.dependsOnActivityId!,reading:{tokens:0,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(1),anchorOffset:0}},blocks:[]})
      const value=createForegroundInputOverride([],[localRequestPartMessage('fixed local material')],null),id=canonicalJsonHash(value).hash
      // The real start writer installs this necessary input difference in its source transaction.
      // No model is issued and this fixture makes no completed task/enrollment-runtime claim.
      await store.beginForegroundCall({route:{provider:'p',model:'m'},price,inputBasisActivityId:fixed.basisActivityId,generationOptions:{},inputOverride:value,actualInputTokens:100,
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'},normalHot:{status:'no-prior',referenceInputHash:null,referenceInputTokens:null,normalMissTokens:null}})
      const notified=changes.length,input={payloadIds:[id]},actual=store.readPayloads(input),caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
      input.payloadIds[0]='e'.repeat(64);caller.abort(new Error('payload waiter cancelled'))
      await expect(waiting).rejects.toThrow('payload waiter cancelled')
      const closing=store.close(),result=await actual
      expect(result).toEqual([{payloadId:id,value}]);expect(Object.isFrozen(result)).toBe(true);expect(Object.isFrozen(result[0]!.value)).toBe(true)
      expect(await closing).toEqual({release:'released',errors:[]});expect(changes).toHaveLength(notified)
      const reopened=SessionStore.open({guard,meterSignature:'meter',onCommitted:change=>changes.push(change)});resources.push(reopened);await reopened.ready
      expect(await reopened.readPayloads({payloadIds:[id]})).toEqual(result)
      await expect(reopened.readPayloads({payloadIds:[id,id]})).rejects.toThrow('repeats')
      await expect(reopened.readPayloads({payloadIds:['e'.repeat(64)]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await reopened.readIdentity()).sessionId).toBe(paths.sessionId)
      expect(await reopened.close()).toEqual({release:'released',errors:[]})
      // Fault injection changes a body without changing current schema/addresses. Production
      // commands have no such update path, and this never creates a compatibility fixture.
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(id);corrupt.prepare('INSERT INTO request_payloads VALUES (?,?)').run(id,'null')} finally {corrupt.close()}
      const damaged=SessionStore.open({guard,meterSignature:'meter'});resources.push(damaged);await damaged.ready
      await expect(damaged.readPayloads({payloadIds:[id]})).rejects.toThrow('corrupt canonical content')
      const closed=await damaged.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(changes).toHaveLength(notified)
    } finally {await Promise.all(resources.map(store=>store.close()));await rm(directory,{recursive:true,force:true})}
  })

  it('does not turn an unpublished resource into an apparently healthy empty dictionary read',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-payload-resource-'))
    let store:Store|undefined
    try {
      const root=await materializeStorageRoot(directory),paths=sessionPaths(root,'unpublished-payload'),guard={paths,assertHeld(){}}
      createFoundationFixture(paths)
      store=SessionStore.open({guard,meterSignature:'fixture-meter'});await store.ready
      await expect(store.readPayloads({payloadIds:[]})).rejects.toThrow('not managed')
      expect((await store.readIdentity()).enrollmentActivityId).toBeNull()
      expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await store?.close();await rm(directory,{recursive:true,force:true})}
  })
})
