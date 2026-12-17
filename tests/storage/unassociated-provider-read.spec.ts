import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,readFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { describe,expect,it,vi } from 'vitest'
import { readActualForegroundResponse } from '../../src/call/foreground-response.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { prepareUnassociatedProviderEntry,readUnassociatedProviderEntry } from '../../src/storage/reads/unassociated-provider-read.js'
import type { ReadUnassociatedProviderEntry } from '../../src/storage/reads/unassociated-provider-read.js'
import { activityId } from '../../src/storage/primitives.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { overviewFixture } from './overview-fixture.js'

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
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained:unknown[]=[]
async function fixture(withUsage = true) {
  const f=await overviewFixture(),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
  const stream=new AssistantStreamAccumulator()
  if (withUsage) stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:50,cacheReadTokens:20,cacheWriteTokens:5,outputTokens:7}}})
  const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]}),raw=acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw
  return {f,event,raw}
}

describe('addressed unassociated provider observation',()=>{
  it('rolls raw, settlement and usage back together, then accepts the same event once', async () => {
    const f = await overviewFixture()
    try {
      const requestHeader=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}})
      f.ordinary(requestHeader)
      const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[]})
      const accept=()=>acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader})
      const snapshot=()=>['activities','raw_events','foreground_settlements','call_accounting_counts','quality_usage_totals','provider_measurements'].map(table=>f.db.prepare('SELECT * FROM '+table).all())
      const before=snapshot()
      f.db.exec("CREATE TEMP TRIGGER reject_usage BEFORE INSERT ON provider_measurements BEGIN SELECT RAISE(ABORT,'test usage failure'); END")
      expect(accept).toThrow('test usage failure')
      expect(snapshot()).toEqual(before)
      f.db.exec('DROP TRIGGER reject_usage')
      expect(accept().changed).toBe(true)
      const after=snapshot()
      expect(accept().changed).toBe(false)
      expect(snapshot()).toEqual(after)
      // Inject missing evidence. A replay must not recreate it under a new activity ID.
      f.db.prepare('DELETE FROM provider_measurements WHERE dependsOnActivityId=?').run(
        f.db.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(event.seq)!.activityId!)
      const damaged=snapshot()
      expect(accept).toThrow('lost its original provider observation')
      expect(snapshot()).toEqual(damaged)
    } finally {await f.close()}
  })

  it('keeps accepted-unknown and explicit zero observations distinct with permanent unknown price/tier',async()=>{
    const {f,event,raw}=await fixture(false)
    try {
      expect(readActualForegroundResponse(event,null).usage).toBeUndefined()
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(readUnassociatedProviderEntry(f.db,{endActivityId:raw.activityId}).provider?.quantities).toBeNull()
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      const first=acceptProviderCallEntry(f.db,{dependsOnActivityId:raw.activityId,quantities:null}).acceptance
      expect(readUnassociatedProviderEntry(f.db,{endActivityId:raw.activityId})).toEqual({raw,provider:{activityId:first.measurementActivityId,quantities:null}})
      expect(()=>acceptProviderCallEntry(f.db,{dependsOnActivityId:raw.activityId,quantities:{uncachedInput:50,cacheRead:20,cacheWrite:5,output:7}})).toThrow('Conflicting or damaged')
      expect(f.db.prepare('SELECT priceActivityId,tierOrdinal FROM provider_measurements WHERE activityId=?').get(first.measurementActivityId)).toEqual({priceActivityId:null,tierOrdinal:null})
      expect(f.db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0n)
      expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
      const header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
      const zero=new AssistantStreamAccumulator();zero.push({time:2,chunk:{type:'usage',usage:{inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0}}})
      const zeroRaw=acceptRaw(f.db,{kind:'unassociated-settlement',event:f.session.append('assistant/attempt',{turn:1,step:2,stream:[...zero.snapshot()]}),requestHeader:header}).acceptance.raw
      expect(readUnassociatedProviderEntry(f.db,{endActivityId:zeroRaw.activityId}).provider!.quantities).toEqual({uncachedInput:0,cacheRead:0,cacheWrite:0,output:0})
    } finally {await f.close()}
  })

  it('reads actual complete quantities using only addressed source/entry PKs, without raw or response bodies',async()=>{
    const {f,raw}=await fixture()
    try {
      const quantities={uncachedInput:50,cacheRead:20,cacheWrite:5,output:7},entry=acceptProviderCallEntry(f.db,{dependsOnActivityId:raw.activityId,quantities}).acceptance
      const prepare=f.db.prepare.bind(f.db),queries:string[]=[],spy=vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
      try {expect(readUnassociatedProviderEntry(f.db,{endActivityId:raw.activityId})).toEqual({raw,provider:{activityId:entry.measurementActivityId,quantities}})}finally {spy.mockRestore()}
      expect(queries.some(sql=>/payloadJson|generationOptionsJson|assembledResponseJson|streamOutcomeJson|replayMessageJson/.test(sql))).toBe(false)
      const query=queries.find(sql=>sql.includes('FROM provider_measurements AS measurement'))!
      expect(prepare('EXPLAIN QUERY PLAN '+query).all(raw.activityId).map(row=>String(row.detail)).join('\n')).toMatch(/SEARCH measurement USING INDEX .*\(dependsOnActivityId=\?\)/)
    } finally {await f.close()}
  })

  it.each(['raw-parent','entry-parent','partial-quantities','price','missing-settlement'] as const)('fails broken promised %s without modifying source facts',async damage=>{
    const {f,raw}=await fixture(false)
    try {
      const entry=acceptProviderCallEntry(f.db,{dependsOnActivityId:raw.activityId,quantities:null}).acceptance
      f.db.exec('PRAGMA foreign_keys=OFF;PRAGMA ignore_check_constraints=ON')
      if(damage==='raw-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(raw.activityId)
      if(damage==='entry-parent') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(entry.measurementActivityId)
      if(damage==='missing-settlement') f.db.prepare('DELETE FROM foreground_settlements WHERE eventActivityId=?').run(raw.activityId)
      if(damage==='partial-quantities'||damage==='price') {
        const row=f.db.prepare('SELECT * FROM provider_measurements WHERE activityId=?').get(entry.measurementActivityId)!
        f.db.prepare('DELETE FROM provider_measurements WHERE activityId=?').run(entry.measurementActivityId)
        const changes=damage==='price' ? {priceActivityId:2n} : {uncachedInput:0n}
        // Deliberately inject promised-source damage past the INSERT guard, then
        // restore the exact current DDL before exercising the addressed decoder.
        const guard=damage==='price' ? String(f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='provider_measurements_unassociated_price_insert'").get()!.sql) : null
        if(guard!==null) f.db.exec('DROP TRIGGER provider_measurements_unassociated_price_insert')
        f.db.prepare(`INSERT INTO provider_measurements(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.entries({...row,...changes}).map(([,value])=>value))
        if(guard!==null) f.db.exec(guard)
      }
      const before=f.db.prepare('SELECT * FROM provider_measurements').all()
      expect(()=>readUnassociatedProviderEntry(f.db,{endActivityId:raw.activityId})).toThrow(Error)
      expect(f.db.prepare('SELECT * FROM provider_measurements').all()).toEqual(before)
    } finally {await f.close()}
  })

  it('rejects malformed external addresses and distinguishes an existing linked end from R02',async()=>{
    const {f,raw}=await fixture()
    try {
      for(const bad of [null,{}, {endActivityId:0},{endActivityId:-0},{endActivityId:1,extra:1}]) expect(()=>prepareUnassociatedProviderEntry(bad as ReadUnassociatedProviderEntry)).toThrow(TypeError)
      expect(()=>readUnassociatedProviderEntry(f.db,{endActivityId:activityId(999999)})).toThrow('does not exist')
      const linked=await overviewFixture()
      try {
        const call=linked.fore(),end=linked.finish(call)
        expect(()=>readUnassociatedProviderEntry(linked.db,{endActivityId:end.endActivityId})).toThrow('actual linked call')
      } finally {await linked.close()}
      expect(readUnassociatedProviderEntry(f.db,{endActivityId:raw.activityId}).provider?.quantities).toEqual({uncachedInput:50,cacheRead:20,cacheWrite:5,output:7})
    } finally {await f.close()}
  })

  it('roundtrips the actual RW worker, fixes input before IO, and preserves accepted NULL across close/reopen with zero read notifications',async()=>{
    const {f,raw}=await fixture(false),directory=await mkdtemp(join(tmpdir(),'shutter-r02-provider-reader-')),paths=sessionPaths(await materializeStorageRoot(directory),'overview')
    await backup(f.db,paths.databasePath)
    const guard=(await tryAcquireTargetGuard(paths,false))!,resources:Store[]=[],changes:unknown[]=[]
    const open=()=>{const resource=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)});resources.push(resource);return resource}
    try {
      const store=open();await store.ready
      const input={endActivityId:raw.activityId},actual=store.readUnassociatedProviderEntry(input);input.endActivityId=activityId(999999)
      expect(await actual).toEqual({raw,provider:{activityId:expect.any(Number),quantities:null}});expect(changes).toEqual([])
      let posted=0
      expect(nativeSqlBoundary.active.size).toBe(1)
      const [worker]=nativeSqlBoundary.active.keys()
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {await expect(store.readUnassociatedProviderEntry({endActivityId:0 as never})).rejects.toThrow(TypeError);expect(posted).toBe(0)}finally {await post.join();post.restore()}
      await expect(store.readUnassociatedProviderEntry(input)).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect((await store.readIdentity()).sessionId).toBe('overview')
      const accepted=await store.acceptProviderCallEntry({dependsOnActivityId:raw.activityId,quantities:null}),bytes=await readFile(paths.databasePath),count=changes.length
      const expected={raw,provider:{activityId:accepted.measurementActivityId,quantities:null}}
      expect(await store.readUnassociatedProviderEntry({endActivityId:raw.activityId})).toEqual(expected)
      expect(await store.close()).toEqual({release:'released',errors:[]})
      const reopened=open();await reopened.ready;expect(await reopened.readUnassociatedProviderEntry({endActivityId:raw.activityId})).toEqual(expected)
      expect(Object.isFrozen((await reopened.readUnassociatedProviderEntry({endActivityId:raw.activityId})).provider)).toBe(true)
      expect(changes).toHaveLength(count);expect(await readFile(paths.databasePath)).toEqual(bytes)
      const corrupt=new DatabaseSync(paths.databasePath,{enableForeignKeyConstraints:false})
      try {corrupt.prepare('DELETE FROM activities WHERE activityId=?').run(accepted.measurementActivityId)}finally {corrupt.close()}
      const damagedBytes=await readFile(paths.databasePath)
      await expect(reopened.readUnassociatedProviderEntry({endActivityId:raw.activityId})).rejects.toThrow('actual unknown-priced observation')
      const closed=await reopened.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(await readFile(paths.databasePath)).toEqual(damagedBytes);expect(changes).toHaveLength(count)
    } finally {
      let released=true
      for(const resource of resources) if((await resource.close()).release!=='released') released=false
      if(released) {await guard.release();await rm(directory,{recursive:true,force:true})}else retained.push({guard,resources,directory})
      await f.close()
    }
  })
})
