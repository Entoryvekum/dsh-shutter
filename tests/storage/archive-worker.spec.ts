import { backup,DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe,expect,it } from 'vitest'
import { createBlockStart } from '../../src/source/block-tag.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { ARCHIVE_HASH_AMBIGUOUS } from '../../src/storage/reads/archive-types.js'
import { activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'
import type { ArchiveIndexIdentity, ReadArchiveSelection } from '../../src/storage/reads/archive-types.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { archiveFixture } from './archive-fixture.js'
import { createFoundationFixture } from './fixture.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

describe('actual asynchronous archive worker and guard',()=>{
  it('fixes mutable selection before IO, emits no read facts/notifications, preserves explicit missingness and reopens the same view',async()=>{
    const f=await archiveFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-archive-worker-')),resources:Store[]=[]
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(f.db,paths.databasePath)
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Archive target lost guard')
      const changes:StoreCommit[]=[],store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});resources.push(store);await store.ready
      const before=f.db.prepare('SELECT COUNT(*) count,MAX(activityId) tail FROM activities').get()!
      const selection={rawEnd:f.cut(),selection:{kind:'search' as const,indexed:[] as ArchiveIndexIdentity[]}},actual=store.readArchiveSelection(selection)
      selection.rawEnd=rawCut(0);selection.selection.indexed.push({blockNumber:blockNumber(1),hash:'A'.repeat(43),sealActivityId:activityId(99999)})
      const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal);caller.abort(new Error('archive caller stopped'))
      await expect(waiting).rejects.toThrow('archive caller stopped')
      const first=await actual
      if(first.kind!=='search') throw new Error('Wrong selection')
      expect(first.rawEnd).toBe(f.cut());expect(first.blocks.map(block=>block.blockNumber)).toEqual([1,2,3])
      expect(await store.readArchiveSelection({rawEnd:null,selection:{kind:'search',indexed:[]}})).toEqual(first)
      expect(first.blocks[0]!.sources.kind).toBe('raw');expect(Object.isFrozen(first.blocks[0]!.sources)).toBe(true)
      const cached={rawEnd:f.cut(),selection:{kind:'search' as const,indexed:first.blocks.map(({blockNumber,hash,sealActivityId})=>({blockNumber,hash,sealActivityId}))}},cacheRead=store.readArchiveSelection(cached)
      cached.selection.indexed[0]!.hash='A'.repeat(43)
      const stableCache=await cacheRead
      expect(stableCache).toMatchObject({blocks:[{sources:{kind:'not-requested'}},{sources:{kind:'not-requested'}},{sources:{kind:'not-requested'}}]})
      await expect(store.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(1),detail:'raw',unexpected:true}} as ReadArchiveSelection)).rejects.toThrow('shape')
      await expect(store.readArchiveSelection({rawEnd:rawCut(0),selection:{kind:'search',indexed:[]}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await store.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(99),detail:'raw'}})).toMatchObject({block:null})
      expect(await store.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(5),detail:'minimal'}})).toMatchObject({block:{summary:null,sources:{kind:'not-requested'}}})
      const cold=store.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(3),detail:'minimal'}}),closing=store.close()
      expect(await cold).toMatchObject({block:{representation:'hidden',sources:{kind:'not-requested'},summary:{}}})
      expect(await closing).toEqual({release:'released',errors:[]});expect(changes).toEqual([])
      const check=new DatabaseSync(paths.databasePath,{readBigInts:true,readOnly:true})
      try {expect(check.prepare('SELECT COUNT(*) count,MAX(activityId) tail FROM activities').get()).toEqual(before)} finally {check.close()}
      const reopened=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:()=>{throw new Error('Pure archive read emitted commit')}});resources.push(reopened);await reopened.ready
      expect(await reopened.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'search',indexed:[]}})).toEqual(first)
      await reopened.close()
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM summary_results WHERE blockNumber=3').run()} finally {corrupt.close()}
      const damaged=SessionStore.open({guard,meterSignature:'overview-meter'});resources.push(damaged);await damaged.ready
      await expect(damaged.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(3),detail:'minimal'}})).rejects.toThrow('complete summary source')
      const proof=await damaged.closed;expect(proof.release).toBe('released');expect(proof.errors).toHaveLength(1)
    } finally {await Promise.all(resources.map(store=>store.close()));if(guard!==undefined) await guard.release();await f.close();await rm(directory,{recursive:true,force:true})}
  })

  it.each([false,true])('reports hash ambiguity only between sealed archives (second sealed=%s)',async(sealed)=>{
    const f=await archiveFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-archive-error-code-'))
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>,store:Store|undefined
    try {
      const hash=Buffer.alloc(32,1).toString('base64url'),other=hash.slice(0,8)+'A'.repeat(34)+'E'
      if (sealed) f.sealed(6, undefined, other)
      else f.ordinary(f.session.append('user/message',createBlockStart(6,other),{surfaceOp:'append'}))
      const paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(f.db,paths.databasePath)
      const before=f.db.prepare('SELECT COUNT(*) count,MAX(activityId) tail FROM activities').get()!
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Archive target lost guard')
      const changes:StoreCommit[]=[]
      store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});await store.ready
      const byHash = store.readArchiveSelection({
        rawEnd: f.cut(),
        selection: { kind: 'fetch', hash: hash.slice(0, 8), detail: 'raw' },
      })
      if (sealed) {
        const ambiguous = await byHash.then(
          () => undefined,
          (cause) => cause as Error & { readonly code?: unknown },
        )
        expect(ambiguous).toMatchObject({
          name: 'DomainCommandRejected',
          code: ARCHIVE_HASH_AMBIGUOUS,
        })
        expect(Object.getOwnPropertyDescriptor(ambiguous!, 'code')).toMatchObject({
          value: ARCHIVE_HASH_AMBIGUOUS,
          writable: false,
        })
      } else expect(await byHash).toMatchObject({ block: { blockNumber: 1, hash } })
      const cut=await store.readArchiveSelection({rawEnd:rawCut(0),selection:{kind:'fetch',hash:hash.slice(0,8),detail:'raw'}})
        .then(()=>undefined,cause=>cause as Error&{readonly code?:unknown})
      expect(cut?.name).toBe('DomainCommandRejected');expect(cut?.code).toBeUndefined()
      expect((await store.readIdentity()).sessionId).toBe('overview')
      expect(await store.readArchiveSelection({rawEnd:f.cut(),selection:{kind:'fetch',number:blockNumber(1),hash:hash.slice(0,8),detail:'minimal'}}))
        .toMatchObject({block:{blockNumber:1,sources:{kind:'not-requested'}}})
      expect(changes).toEqual([]);expect(await store.close()).toEqual({release:'released',errors:[]})
      const check=new DatabaseSync(paths.databasePath,{readBigInts:true,readOnly:true})
      try {expect(check.prepare('SELECT COUNT(*) count,MAX(activityId) tail FROM activities').get()).toEqual(before)} finally {check.close()}
    } finally {await store?.close();if(guard!==undefined) await guard.release();await f.close();await rm(directory,{recursive:true,force:true})}
  })

  it('keeps resource-only enrollment absence as a healthy managed-read rejection',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-archive-unmanaged-'))
    let guard:Awaited<ReturnType<typeof tryAcquireTargetGuard>>,store:Store|undefined
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'resource');createFoundationFixture(paths)
      guard=await tryAcquireTargetGuard(paths,false);if(guard===undefined) throw new Error('Resource lost guard')
      store=SessionStore.open({guard,meterSignature:'fixture-meter'});await store.ready
      await expect(store.readArchiveSelection({rawEnd:rawCut(0),selection:{kind:'search',indexed:[]}})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await store.readIdentity()).enrollmentActivityId).toBeNull();expect(await store.close()).toEqual({release:'released',errors:[]})
    } finally {await store?.close();if(guard!==undefined) await guard.release();await rm(directory,{recursive:true,force:true})}
  })

  it('drains paused real archive SQL and its cancelled waiter before actual worker/SQLite/guard release',async()=>{
    const f=await archiveFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-archive-paused-'))
    try {
      const paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(f.db,paths.databasePath)
      const entered=Promise.withResolvers<unknown>(),closed=Promise.withResolvers<unknown>(),exit=Promise.withResolvers<number|null>()
      for(const pending of [entered,closed,exit]) void pending.promise.catch(()=>undefined)
      const child=fork(fileURLToPath(new URL('./fixtures/archive-boundary-child.mjs',import.meta.url)),[JSON.stringify({paths,rawEnd:f.cut()})],{execPath:process.execPath,execArgv:['--import',new URL('./fixtures/archive-boundary-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
      let stderr='',released=false
      child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
      child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exit.reject(cause)})
      child.on('message',(message:{kind:string;message?:string})=>{
        if(message.kind==='entered') entered.resolve(message)
        if(message.kind==='closed') closed.resolve(message)
        if(message.kind==='failed') {const failure=new Error(message.message);entered.reject(failure);closed.reject(failure)}
      })
      child.on('exit',code=>{const failure=new Error(`Actual archive child exited before its result (${code}): ${stderr}`);entered.reject(failure);closed.reject(failure);exit.resolve(code)})
      try {
        expect(await entered.promise).toEqual({kind:'entered',cancelled:true,settled:[false,false],closed:false,nativeClosed:0,workerExited:0})
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        child.send({kind:'release'});released=true
        expect(await closed.promise).toEqual({kind:'closed',settled:[true,true],release:'released',errors:[],nativeClosed:1,workerExited:1,notifications:0,archived:[1,2,3],hidden:'hidden',sourceKind:'not-requested'})
        expect(await exit.promise).toBe(0)
        const guard=await tryAcquireTargetGuard(paths,true);if(guard===undefined) throw new Error('Stable archive target guard disappeared');await guard.release()
      } finally {if(child.connected&&!released) child.send({kind:'release'});await exit.promise}
    } finally {await f.close();await rm(directory,{recursive:true,force:true})}
  })
})
