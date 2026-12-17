import { backup,DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp,readFile,readdir,readlink,lstat,writeFile,rm,rename } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { describe,expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { SESSION_NEEDS_RECOVERY, SESSION_READ_NOT_INITIALIZED } from '../../src/storage/core/store-types.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { SessionPaths } from '../../src/storage/core/store-types.js'
import type { SessionReadStore as ReadStore } from '../../src/storage/session-read-store.js'
import type { StoreResponse } from "../../src/storage/core/command-protocol.js"
import { overviewFixture } from './overview-fixture.js'

const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

async function snapshot(directory:string) {
  return Promise.all((await readdir(directory)).sort().map(async name=>{
    const path=join(directory,name),stat=await lstat(path)
    return {name,bytes:stat.isFile() ? await readFile(path) : null,link:stat.isSymbolicLink() ? await readlink(path) : null,directory:stat.isDirectory()}
  }))
}
async function fixture(healthy=true) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-read-only-')),paths=sessionPaths(await materializeStorageRoot(directory),'overview')
  let prior:Awaited<ReturnType<typeof overviewFixture>>|undefined
  let details:ReturnType<Awaited<ReturnType<typeof overviewFixture>>['summary']>|undefined,rawEnd=rawCut(0)
  if(healthy) {
    prior=await overviewFixture();details=prior.summary();rawEnd=rawCut(prior.session.seq)
    // Formal independent copy only, not a production fork. Actual initialize/raw/seal/call
    // sources are complete; controlled token readings do not claim Native/DSH alignment.
    await backup(prior.db,paths.databasePath)
  }
  const initial=(await tryAcquireTargetGuard(paths,false))!;await initial.release()
  const guard=(await tryAcquireTargetGuard(paths,true))!
  const stores:ReadStore[]=[]
  const open=(meterSignature='overview-meter')=>{const store=SessionReadStore.open({guard,meterSignature});stores.push(store);return store}
  return {directory,paths,guard,details,rawEnd,open,async dispose(){await Promise.all(stores.map(store=>store.close()));await guard.release();await prior?.close();await rm(directory,{recursive:true,force:true})}}
}

/** Only test wire IO is exposed here. Production has no raw-command method, alternate URL
 * or access flag: the real built worker receives its fixed role at construction. */
async function directWorker(paths:SessionPaths,extra:Record<string,unknown>={}) {
  const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{paths,meterSignature:'overview-meter',role:'read-only',...extra}})
  const started=Promise.withResolvers<StoreResponse>(),closed=Promise.withResolvers<StoreResponse>(),exit=once(worker,'exit'),pending=new Map<number,ReturnType<typeof Promise.withResolvers<StoreResponse>>>()
  void started.promise.catch(()=>undefined);void closed.promise.catch(()=>undefined)
  worker.on('message',(response:StoreResponse)=>{
    if(response.kind==='ready'||response.kind==='open-failed') started.resolve(response)
    if(response.kind==='database-closed') closed.resolve(response)
    if(response.kind==='result'||response.kind==='failed') {const request=pending.get(response.id);pending.delete(response.id);request?.resolve(response)}
  })
  worker.on('error',cause=>{started.reject(cause);closed.reject(cause);for(const request of pending.values()) request.reject(cause)})
  return {started:started.promise,closed:closed.promise,exit,request(input:Record<string,unknown>&{id:number}){const deferred=Promise.withResolvers<StoreResponse>();pending.set(input.id,deferred);worker.postMessage(input);return deferred.promise},async close(){if(worker.threadId!==-1) worker.postMessage({kind:'close'});await exit}}
}

describe('existing-only real read-only session resources',()=>{
  it('exposes current product domain reads, freezes selections, preserves unknown/pending and leaves every file byte unchanged',async()=>{
    const f=await fixture()
    try {
      const before=await snapshot(f.directory),store=f.open(),identity=await store.ready,task=f.details!
      expect(identity.enrollmentActivityId).not.toBeNull()
      expect('acceptSilence' in store).toBe(false);expect('initialize' in store).toBe(false);expect('completeDecision' in store).toBe(false)
      expect('captureDecisionEconomics' in store).toBe(false);expect('captureContext' in store).toBe(false)
      expect('captureReconstructionSource' in store).toBe(false);expect('readReconstructionSourceBatch' in store).toBe(false)
      expect(await store.readIdentity()).toEqual(identity)
      expect(await store.readMaintenanceMode()).toEqual({mode:'normal',instruction:null})
      const overview=await store.readOverview()
      expect(overview.statistics).toMatchObject({sealedBlocks:1,summarizedBlocks:0})
      expect(overview.local.total.status).toBe('unknown');expect(overview.provider.total.status).toBe('unknown')
      expect((await store.readBlocks({afterNumber:null,limit:2})).blocks).toHaveLength(1)
      expect(await store.readBlock({number:blockNumber(1)})).toMatchObject({summary:null,sample:null})
      const refs=await store.readSourceRefs({rawEnd:f.rawEnd,blockNumbers:[blockNumber(1)]})
      expect(refs.blocks[0]!.receipt).toBeNull();expect(refs.blocks[0]!.raw).toHaveLength(3)
      expect(await store.readRawRefs({fromSeq:rawSeq(0),toSeq:f.rawEnd})).toHaveLength(f.rawEnd)
      const bySeq={seqs:[rawSeq(2),rawSeq(0)]},actual=store.readRawRefsBySeqs(bySeq)
      bySeq.seqs.reverse()
      expect((await actual).map(ref=>ref.seq)).toEqual([2,0])
      const selection={rawRange:{fromSeq:rawSeq(0),toSeq:f.rawEnd},afterStartActivityId:null,limit:5,openTaskStartActivityIds:[task.task]},page=store.readSummaryTasks(selection)
      expect((await store.readDecisionTasks({...selection,openTaskStartActivityIds:[]})).items).toEqual([])
      selection.rawRange.toSeq=rawCut(0);selection.openTaskStartActivityIds.push(activityId(99999))
      expect((await page).items.map(item=>item.startActivityId)).toEqual([task.task])
      const detail=await store.readCallDetails({kind:'call',startActivityId:task.call.startActivityId})
      expect(detail.calls[0]!.pendingCalculations).toEqual(['local','provider'])
      expect(detail.calls[0]!.response!.streamOutcome.error).toMatchObject({code:'PROVIDER'})
      const archive=await store.readArchiveSelection({rawEnd:f.rawEnd,selection:{kind:'fetch',number:blockNumber(1),detail:'raw'}})
      expect(archive).toMatchObject({kind:'fetch',block:{blockNumber:1,sources:{kind:'raw'}}})
      const instruction=f.details!.task,db=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      let payload:string
      try {payload=String(db.prepare('SELECT instructionPayloadId FROM summary_batches WHERE startActivityId=?').get(instruction)!.instructionPayloadId)} finally {db.close()}
      expect(await store.readPayloads({payloadIds:[payload]})).toEqual([{payloadId:payload,value:'summary instruction'}])
      await expect(store.readCallDetails({kind:'call',startActivityId:activityId(99999)})).rejects.toMatchObject({name:'DomainCommandRejected'})
      await expect(store.readSourceRefs({rawEnd:rawCut(f.rawEnd+1),blockNumbers:[]})).rejects.toMatchObject({name:'DomainCommandRejected'})
      expect(await store.readIdentity()).toEqual(identity)
      const queued=store.readOverview(),closed=store.close()
      expect(store.close()).toBe(closed);expect(closed).toBe(store.closed)
      expect(await queued).toEqual(overview);expect(await closed).toEqual({release:'released',errors:[]})
      await expect(store.readIdentity()).rejects.toThrow('closing')
      const reopened=f.open();expect(await reopened.ready).toEqual(identity);expect(await reopened.readOverview()).toEqual(overview)
      expect(await reopened.close()).toEqual({release:'released',errors:[]})
      expect(await snapshot(f.directory)).toEqual(before)
      await expect(tryAcquireTargetGuard(f.paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
    } finally {await f.dispose()}
  })

  it('refuses writer/execution/unknown wire commands before SQL and keeps a healthy read connection usable',async()=>{
    const f=await fixture(),before=await snapshot(f.directory),wire=await directWorker(f.paths)
    try {
      expect((await wire.started).kind).toBe('ready')
      let id=0
      for(const kind of ['accept-silence','accept-resume','accept-raw','adopt-before','accept-replacement','capture-context','capture-decision-economics','read-maintenance-task-preparation','read-pending-call-calculations','read-foreground-recovery-reference','read-unassociated-provider-entry','read-call-input-sources','capture-reconstruction-source','read-reconstruction-source-batch','unknown']) {
        expect(await wire.request({kind,id:++id})).toMatchObject({kind:'failed',fatal:false,error:{name:'DomainCommandRejected',message:'Read-only worker refuses this session command'}})
        expect(await wire.request({kind:'read-identity',id:++id,input:null})).toMatchObject({kind:'result',value:{sessionId:'overview'}})
      }
      await wire.close();expect(await wire.closed).toEqual({kind:'database-closed',proof:'closed'})
      expect(await snapshot(f.directory)).toEqual(before)
    } finally {await wire.close();await f.dispose()}
  })

  it('rejects an unspecified role and readonly initialization before creating a database',async()=>{
    const f=await fixture(false)
    try {
      const before=await snapshot(f.directory)
      for(const extra of [{role:undefined},{role:'future'},{initialization:{raw:[],routes:[]}}]) {
        const wire=await directWorker(f.paths,extra)
        try {expect(await wire.started).toMatchObject({kind:'open-failed',error:{name:'TypeError'}});expect(await wire.closed).toEqual({kind:'database-closed',proof:'not-acquired'})}
        finally {await wire.close()}
      }
      expect(await snapshot(f.directory)).toEqual(before)
      expect(()=>SessionReadStore.open({guard:f.guard,meterSignature:'overview-meter',onCommitted(){}} as never)).toThrow('only its held guard')
      expect(()=>SessionReadStore.open({guard:{paths:{...f.paths,canonicalRoot:'relative' as typeof f.paths.canonicalRoot},assertHeld(){}},meterSignature:'overview-meter'})).toThrow('canonical storage root')
      expect(await snapshot(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('does not create a missing database or interpret legal empty forms as initialized targets',async()=>{
    const f=await fixture(false)
    try {
      let before=await snapshot(f.directory),store=f.open()
      await expect(store.ready).rejects.toMatchObject({code:'ENOENT'});expect(await store.close()).toEqual({release:'released',errors:[]});expect(await snapshot(f.directory)).toEqual(before)
      await writeFile(f.paths.databasePath,'')
      for(const create of [()=>{},()=>{const db=new DatabaseSync(f.paths.databasePath);db.exec('PRAGMA user_version=0');db.close()},()=>{const db=new DatabaseSync(f.paths.databasePath);db.exec(SESSION_SCHEMA_SQL);db.close()}]) {
        create();before=await snapshot(f.directory);store=f.open()
        await expect(store.ready).rejects.toMatchObject({code:SESSION_READ_NOT_INITIALIZED});expect(await store.close()).toEqual({release:'released',errors:[]});expect(await snapshot(f.directory)).toEqual(before)
      }
    } finally {await f.dispose()}
  })

  it('preserves concrete schema, meter, root and nonregular-companion failures instead of repairing or downgrading them',async()=>{
    const f=await fixture()
    try {
      let before=await snapshot(f.directory),store=f.open('wrong-meter')
      await expect(store.ready).rejects.toThrow('signature');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
      await linkRejectedEntry(join(f.directory,'absent-journal'),f.paths.databasePath+'-journal')
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toThrow('Rollback journal');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
      await rm(f.paths.databasePath+'-journal');await writeFile(f.paths.databasePath+'-wal','')
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toThrow('WAL/SHM');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
      await rm(f.paths.databasePath+'-wal')
      const corrupt=new DatabaseSync(f.paths.databasePath)
      try {corrupt.exec('DROP INDEX blocks_archived')} finally {corrupt.close()}
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toThrow('schema');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('rejects alien main paths and broken initialization roots without following or repairing them',async()=>{
    const f=await fixture()
    try {
      const saved=join(f.directory,'saved-current-target');await rename(f.paths.databasePath,saved)
      await linkRejectedEntry(saved,f.paths.databasePath)
      let before=await snapshot(f.directory),store=f.open()
      await expect(store.ready).rejects.toThrow('regular database');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
      await rm(f.paths.databasePath);await rename(saved,f.paths.databasePath)
      const fault=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {fault.exec('DELETE FROM enrollments')} finally {fault.close()}
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toThrow('genuine complete enrollment');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
      await writeFile(f.paths.databasePath,'actual non-SQLite bytes must remain intact')
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toMatchObject({code:'ERR_SQLITE_ERROR',errcode:26});expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('fails a newly broken addressed source after ready, with actual cleanup and no content repair',async()=>{
    const f=await fixture()
    try {
      const store=f.open();await store.ready
      // Explicit protocol-external corruption, not a second legitimate writer under this
      // guard. The reader must expose a broken promised source rather than unknown/empty.
      const fault=new DatabaseSync(f.paths.databasePath,{enableForeignKeyConstraints:false})
      try {fault.exec('DELETE FROM request_payloads')} finally {fault.close()}
      const before=await snapshot(f.directory)
      await expect(store.readCallDetails({kind:'summary-task',taskStartActivityId:f.details!.task})).rejects.toThrow('fixed source or completion identity')
      const closed=await store.closed;expect(closed.release).toBe('released');expect(closed.errors).toHaveLength(1)
      await expect(store.readIdentity()).rejects.toBe(closed.errors[0]);expect(await snapshot(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('respects recovery authority before the nonauthoritative main file, even when no main file exists',async()=>{
    const f=await fixture()
    try {
      await rename(f.paths.databasePath,f.paths.recoveryPath)
      let before=await snapshot(f.directory),store=f.open()
      await expect(store.ready).rejects.toMatchObject({code:SESSION_NEEDS_RECOVERY});expect(await store.close()).toEqual({release:'released',errors:[]});expect(await snapshot(f.directory)).toEqual(before)
      await rm(f.paths.recoveryPath);await linkRejectedEntry(join(f.directory,'absent-recovery'),f.paths.recoveryPath)
      before=await snapshot(f.directory);store=f.open()
      await expect(store.ready).rejects.toThrow('not a regular file');expect((await store.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)
    } finally {await f.dispose()}
  })

  it('reports real BUSY unchanged and a real crashed hot journal as needs-recovery without touching either file',async()=>{
    const f=await fixture()
    try {
      const holder=new DatabaseSync(f.paths.databasePath);holder.exec('BEGIN EXCLUSIVE')
      const before=await snapshot(f.directory),busy=f.open()
      try {await expect(busy.ready).rejects.toMatchObject({code:'ERR_SQLITE_ERROR',errcode:5});expect((await busy.close()).release).toBe('released');expect(await snapshot(f.directory)).toEqual(before)}
      finally {holder.exec('ROLLBACK');holder.close()}
      const coldWriter=new DatabaseSync(f.paths.databasePath)
      try {coldWriter.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT')} finally {coldWriter.close()}
      const coldBefore=await snapshot(f.directory),cold=f.open()
      expect(coldBefore.some(file=>file.name.endsWith('-journal')&&file.bytes!==null&&file.bytes.length>0)).toBe(true)
      expect((await cold.ready).sessionId).toBe('overview');expect(await cold.close()).toEqual({release:'released',errors:[]});expect(await snapshot(f.directory)).toEqual(coldBefore)
      const child=fork(fileURLToPath(new URL('./fixtures/hot-journal-child.mjs',import.meta.url)),[f.paths.databasePath],{execPath:process.execPath,execArgv:[],stdio:['ignore','pipe','pipe','ipc']})
      const entered=Promise.withResolvers<void>(),exit=once(child,'exit');void entered.promise.catch(()=>undefined)
      child.on('message',message=>{if(message==='journal-spilled') entered.resolve()});child.on('error',entered.reject)
      child.on('exit',()=>entered.reject(new Error('Hot transaction exited before its controlled spill')))
      try {await entered.promise;child.kill('SIGKILL');await exit} finally {if(child.exitCode===null&&!child.killed) child.kill('SIGKILL')}
      const hotBefore=await snapshot(f.directory),store=f.open()
      await expect(store.ready).rejects.toMatchObject({code:SESSION_NEEDS_RECOVERY,cause:{code:'ERR_SQLITE_ERROR',errcode:776}})
      expect(await store.close()).toEqual({release:'released',errors:[]});expect(await snapshot(f.directory)).toEqual(hotBefore)
    } finally {await f.dispose()}
  })
})
