import { fixtureDirectory } from '../fixture-directory.js'
import { pathToFileURL } from 'node:url'
import { backup,DatabaseSync } from 'node:sqlite'
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { describe,expect,it,vi } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { activityId } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'
import { overviewFixture } from './overview-fixture.js'

import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Isolated test-module constructor boundary; every selected instance/IO remains native.
const nativeSqlWorkers=vi.hoisted(()=>new Set<import('node:worker_threads').Worker>())
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlWorkers.add(worker) // Register before installing any per-instance method hook.
    worker.once('exit',()=>nativeSqlWorkers.delete(worker))
  })}
})

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained:unknown[]=[] // Unexpected unproven fixture resources retain their exact guard, not released history.
async function fixture() {
  const source=await overviewFixture(),call=source.fore(),end=source.finish(call),directory=await mkdtemp(join(tmpdir(),'shutter-pending-call-worker-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),'overview');await backup(source.db,paths.databasePath)
  const guard=(await tryAcquireTargetGuard(paths,false))!,resources:Store[]=[],changes:StoreCommit[]=[],observations:unknown[]=[]
  let held=true
  const open=()=>{
    const store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>{
      changes.push(change)
      if(change.kind==='local-measurement'||change.kind==='provider-measurement') {
        // This actual post-COMMIT observation closes before the test issues another write.
        const db=new DatabaseSync(paths.databasePath,{readOnly:true,readBigInts:true})
        try {observations.push({kind:change.kind,pending:db.prepare('SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator').all(call.startActivityId),
          entry:db.prepare(`SELECT dependsOnActivityId FROM ${change.kind==='local-measurement' ? 'local_measurements' : 'provider_measurements'} WHERE activityId=?`).get(change.activityId)})}finally {db.close()}
      }
    }});resources.push(store);return store
  }
  return {source,call,end,directory,paths,guard,changes,observations,open,async release(){
    for(const resource of resources) {const proof=await resource.close();if(proof.release!=='released') {retained.push({resource,guard,directory});throw new Error('Pending fixture SQL release unproven')}}
    await guard.release();held=false
  },async close(){
    for(const resource of resources) {const proof=await resource.close();if(proof.release!=='released') {retained.push({resource,guard,directory});return}}
    if(held) await guard.release();await source.close();await rm(directory,{recursive:true,force:true})
  }}
}

describe('real RW pending calculation and original foreground reference read commands',()=>{
  it('detaches input, reads without facts/notifications, and observes each entry removing its own obligation atomically',async()=>{
    const f=await fixture()
    try {
      const store=f.open();await store.ready
      const bytes=await readFile(f.paths.databasePath),input={afterStartActivityId:null as ReturnType<typeof activityId>|null,limit:1},actual=store.readPendingCallCalculations(input)
      input.afterStartActivityId=activityId(99999);input.limit=1000
      const page=await actual,reference=await store.readForegroundRecoveryReference()
      expect(page.items).toMatchObject([{startActivityId:f.call.startActivityId,purpose:'foreground',calculators:['local','provider'],end:{activityId:f.end.endActivityId,kind:'committed'}}])
      expect(reference.latest).toMatchObject({startActivityId:f.call.startActivityId,end:{activityId:f.end.endActivityId,kind:'committed'}})
      expect(Object.isFrozen(page.items[0]!.calculators)).toBe(true);expect(f.changes).toEqual([]);expect(await readFile(f.paths.databasePath)).toEqual(bytes)
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try {await expect(store.readPendingCallCalculations({afterStartActivityId:null,limit:0})).rejects.toThrow(TypeError);expect(posted).toBe(0)}finally {await post.join();post.restore()}
      await store.acceptLocalCallEntry({dependsOnActivityId:f.end.endActivityId,inputTokens:100,reasoningTokens:null,visibleOutputTokens:null,cacheRead:0,cacheWrite:100})
      expect((await store.readPendingCallCalculations({afterStartActivityId:null,limit:1})).items[0]!.calculators).toEqual(['provider'])
      await store.acceptProviderCallEntry({dependsOnActivityId:f.end.endActivityId,quantities:null})
      expect((await store.readPendingCallCalculations({afterStartActivityId:null,limit:1})).items).toEqual([])
      expect(f.observations).toEqual([{kind:'local-measurement',pending:[{calculator:'provider'}],entry:{dependsOnActivityId:BigInt(f.end.endActivityId)}},{kind:'provider-measurement',pending:[],entry:{dependsOnActivityId:BigInt(f.end.endActivityId)}}])
      expect(await store.close()).toEqual({release:'released',errors:[]})
      const reopened=f.open();await reopened.ready
      expect((await reopened.readPendingCallCalculations({afterStartActivityId:null,limit:1})).items).toEqual([])
      expect((await reopened.readForegroundRecoveryReference()).latest).toEqual(reference.latest)
      expect(f.changes.map(change=>change.kind)).toEqual(['local-measurement','provider-measurement'])
    } finally {vi.restoreAllMocks();await f.close()}
  })

  it.each(['pending-parent','foreground-parent'] as const)('fails damaged promised sources with actual fatal close and keeps file bytes unchanged (%s)',async damage=>{
    const f=await fixture()
    try {
      const store=f.open();await store.ready
      const db=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {db.prepare('DELETE FROM activities WHERE activityId=?').run(damage==='pending-parent' ? f.end.endActivityId:f.call.startActivityId)}finally {db.close()}
      const bytes=await readFile(f.paths.databasePath)
      if(damage==='pending-parent') await expect(store.readPendingCallCalculations({afterStartActivityId:null,limit:1})).rejects.toThrow('actual end activity')
      else await expect(store.readForegroundRecoveryReference()).rejects.toThrow('original identity/input basis')
      const closed=await store.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      expect(f.changes).toEqual([]);expect(await readFile(f.paths.databasePath)).toEqual(bytes)
    } finally {await f.close()}
  })

  it('keeps cancelled waiting separate from issued read, queued reference, native close ACK and actual worker exit',async()=>{
    const f=await fixture(),logs=pathToFileURL(join(fixtureDirectory, `pending-call-boundary-${randomUUID()}`) + '/');await mkdir(logs,{recursive:true})
    let owner:ReturnType<typeof ownConstructionChild>|undefined,failed=false,primary:unknown
    const diagnostics:unknown[]=[]
    try {
      await f.release()
      const input={paths:f.paths};await writeFile(new URL('input.json',logs),JSON.stringify({node:process.version,input},null,2))
      const child=fork(new URL('./fixtures/pending-call-boundary-child.mjs',import.meta.url),[JSON.stringify(input)],{execArgv:['--import',new URL('./fixtures/pending-call-boundary-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
      owner=ownConstructionChild(child,createWriteStream(new URL('stdout.log',logs)),createWriteStream(new URL('stderr.log',logs)))
      expect(await owner.next()).toMatchObject({kind:'entered',cancelled:true,closed:false,settled:[false,false],nativeClosed:0,workerExited:0})
      await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      child.send({kind:'release'})
      expect(await owner.next()).toMatchObject({kind:'closed',release:'released',errors:[],settled:[true,true],notifications:0,nativeClosed:1,workerExited:1,
        page:{items:[{startActivityId:f.call.startActivityId,calculators:['local','provider']}]},reference:{latest:{startActivityId:f.call.startActivityId}}})
      const guard=(await tryAcquireTargetGuard(f.paths,true))!;await guard.release()
      // The one finally owner sends finish, joins actual close/stdio and checks its
      // result. Sending finish here as well could race a closed IPC pipe with EPIPE.
    } catch(cause) {failed=true;primary=cause}
    finally {
      if(owner!==undefined) {
        const cleanup=await owner.close()
        try {await writeFile(new URL('observations.json',logs),JSON.stringify({messages:owner.messages,cleanup},null,2))}catch(cause){diagnostics.push(cause)}
        try {
          expect(cleanup).toMatchObject({actual:{code:0,signal:null},exit:{code:0,signal:null},spawned:true,errors:[]})
          expect(await owner.closed).toEqual({code:0,signal:null});expect(await owner.exit).toEqual({code:0,signal:null})
        }catch(cause){diagnostics.push(cause)}
      }
      try {await f.close()}catch(cause){diagnostics.push(cause)}
    }
    if(failed) {if(diagnostics.length) throw new AggregateError([primary,...diagnostics],'Pending read assertion and actual cleanup failed',{cause:primary});throw primary}
    if(diagnostics.length) throw new AggregateError(diagnostics,'Pending read actual cleanup failed')
  })
})
