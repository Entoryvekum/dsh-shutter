import { fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp,readFile,readdir,stat,writeFile,rename,rm,lstat,readlink } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { describe,expect,it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { waitForExecution } from '../../src/runtime/execution.js'
import { createStartupTestContext } from '../startup-context.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import type { SessionFileAccess, SessionFileRole } from '../../src/storage/core/store-types.js'

const {openSessionFileInspection}=await import(new URL('../../dist/storage/file-inspection.js',import.meta.url).href) as typeof import('../../src/storage/file-inspection.js')
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

async function fixture() {
  const directory=await mkdtemp(join(tmpdir(),'shutter-inspection-')),paths=sessionPaths(await materializeStorageRoot(directory),'file-owner')
  const guard=await tryAcquireTargetGuard(paths,false)
  if(guard===undefined) throw new Error('Explicit guard acquisition failed')
  const open=(access:SessionFileAccess='read-only',role:SessionFileRole='database',meterSignature='meter')=>openSessionFileInspection({guard,role,access,meterSignature})
  const initialize=async()=>{
    const store=SessionStore.initialize({guard,meterSignature:'meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]})
    try {return await store.ready} finally {expect(await store.close()).toEqual({release:'released',errors:[]})}
  }
  const snapshot=async()=>Promise.all((await readdir(directory)).sort().map(async name=>({name,bytes:await readFile(join(directory,name)),mtime:(await stat(join(directory,name),{bigint:true})).mtimeNs})))
  return {directory,paths,guard,open,initialize,snapshot,async dispose(){await guard.release();await rm(directory,{recursive:true,force:true})}}
}
async function result(f:Awaited<ReturnType<typeof fixture>>,kind:string,access:SessionFileAccess='read-only',role:SessionFileRole='database') {
  const resource=f.open(access,role)
  try {expect(await resource.result).toMatchObject({kind})} finally {expect(await resource.close()).toEqual({release:'released',errors:[]})}
}
describe('role-limited real built-worker SQLite file inspection',()=>{
  it('rejects invalid role/access and forged path shape synchronously before file IO',async()=>{
    const f=await fixture()
    try {
      const before=await f.snapshot()
      expect(()=>f.open('read-only','bad' as SessionFileRole)).toThrow('role')
      expect(()=>f.open('bad' as SessionFileAccess)).toThrow('access')
      expect(()=>openSessionFileInspection({guard:{paths:{...f.paths,databasePath:join(f.directory,'other')},assertHeld(){}},role:'database',access:'read-only',meterSignature:'meter'})).toThrow('inconsistent target paths')
      expect(await f.snapshot()).toEqual(before)
    } finally {await f.dispose()}
  })
  it('uses the actual exclusive DSH Owner slot and kernel guard while a caller leaves its worker result',async()=>{
    const f=await createStartupTestContext(false)
    try {
      const handle=await f.ctx.agents.create({sessionId:SessionId('inspection-owner')});await f.ctx.sessionPersistence.flush()
      const root=await materializeStorageRoot(join(f.storageRoot,'inspection')),paths=sessionPaths(root,handle.agent.id),guard=(await tryAcquireTargetGuard(paths,false))!
      const store=SessionStore.initialize({guard,meterSignature:'meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]})
      await store.ready;expect((await store.close()).release).toBe('released')
      const {installStorageOwner,claimStorageBinding}=await import(new URL('../../dist/storage/core/owner.js',import.meta.url).href) as typeof import('../../src/storage/core/owner.js')
      const owner=installStorageOwner({agent:handle.agent,canonicalRoot:root,persistenceIdentity:f.ctx.sessionPersistence.identity,guard})
      const job=owner.runExclusiveFiles(held=>openSessionFileInspection({guard:held,role:'database',access:'read-only',meterSignature:'meter'}))
      const caller=new AbortController(),reason=new Error('caller left actual inspection'),waiting=waitForExecution(job,caller.signal)
      caller.abort(reason);await expect(waiting).rejects.toBe(reason)
      expect(()=>claimStorageBinding(owner,()=>{throw new Error('must not open')})).toThrow('files are occupied')
      expect(await job).toMatchObject({kind:'target'})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      const again=await owner.runExclusiveFiles(held=>openSessionFileInspection({guard:held,role:'database',access:'read-only',meterSignature:'meter'}))
      expect(again).toMatchObject({kind:'target'})
      await handle.dispose();expect(await owner.closed).toEqual({release:'released',errors:[]})
      const next=(await tryAcquireTargetGuard(paths,true))!;await next.release()
    } finally {await f.dispose()}
  })

  it('does not create missing files and rejects symlinks, dangling links and nonregular roles',async()=>{
    const f=await fixture()
    try {
      const absent=f.open();await expect(absent.result).rejects.toMatchObject({code:'ENOENT'});expect((await absent.close()).release).toBe('released')
      expect((await readdir(f.directory))).toEqual([basename(f.paths.guardPath)])
      await linkRejectedEntry(join(f.directory,'missing'),f.paths.databasePath)
      const dangling=f.open();await expect(dangling.result).rejects.toThrow('existing regular');expect((await dangling.close()).release).toBe('released')
      await rm(f.paths.databasePath)
      await linkRejectedEntry(f.directory,f.paths.databasePath)
      const directory=f.open();await expect(directory.result).rejects.toThrow('existing regular');expect((await directory.close()).release).toBe('released')
    } finally {await f.dispose()}
  })
  it.each(['database','recovery'] as const)('rejects dangling journal entries before DB acquisition for %s in both access modes',async role=>{
    const f=await fixture()
    try {
      await f.initialize()
      const path=role==='database' ? f.paths.databasePath : f.paths.recoveryPath
      if(role==='recovery') await rename(f.paths.databasePath,path)
      const missing=join(f.directory,'missing-journal-target')
      await linkRejectedEntry(missing,path+'-journal')
      const before={bytes:await readFile(path),modified:(await stat(path,{bigint:true})).mtimeNs,entries:(await readdir(f.directory)).sort()}
      // Snapshot the actual lstat/readlink entry separately; reading a dangling link is not
      // a legal source-body read and must not be needed to prove preservation.
      for(const access of ['read-only','recover-in-place'] as const) {
        const resource=f.open(access,role)
        await expect(resource.result).rejects.toThrow('Rollback journal must be absent or a regular file')
        const closed=await resource.close();expect(closed.release).toBe('released')
        expect(closed.errors).toHaveLength(1)
        expect((await lstat(path+'-journal')).isSymbolicLink()).toBe(true)
        expect(await readlink(path+'-journal')).toBe(missing)
        await expect(stat(missing)).rejects.toMatchObject({code:'ENOENT'})
      }
      expect({bytes:await readFile(path),modified:(await stat(path,{bigint:true})).mtimeNs,entries:(await readdir(f.directory)).sort()}).toEqual(before)
    } finally {await f.dispose()}
  })
  it('reads both authorized roles and all real empty forms without byte/mtime/companion changes',async()=>{
    const f=await fixture()
    try {
      await writeFile(f.paths.databasePath,'')
      let before=await f.snapshot();await result(f,'empty-sqlite');expect(await f.snapshot()).toEqual(before)
      const empty=new DatabaseSync(f.paths.databasePath);empty.exec('PRAGMA user_version=0');empty.close()
      before=await f.snapshot();await result(f,'empty-sqlite');expect(await f.snapshot()).toEqual(before)
      const current=new DatabaseSync(f.paths.databasePath);current.exec(SESSION_SCHEMA_SQL);current.close()
      before=await f.snapshot();await result(f,'current-empty');expect(await f.snapshot()).toEqual(before)
      await rename(f.paths.databasePath,f.paths.recoveryPath)
      before=await f.snapshot();await result(f,'current-empty','read-only','recovery');expect(await f.snapshot()).toEqual(before)
      const regularStore=SessionStore.open({guard:f.guard,meterSignature:'meter'})
      await expect(regularStore.ready).rejects.toThrow('Recovery source');expect((await regularStore.close()).release).toBe('released')
    } finally {await f.dispose()}
  })
  it('returns a complete initialization identity; result/close/reopen remain distinct actual owners',async()=>{
    const f=await fixture()
    try {
      const identity=await f.initialize(),before=await f.snapshot(),resource=f.open(),joined=resource.close()
      expect(joined).toBe(resource.closed);expect(resource.close()).toBe(joined)
      expect(await resource.result).toEqual({kind:'target',identity,basisActivityId:identity.enrollmentActivityId!+1,rawEnd:0})
      expect(await joined).toEqual({release:'released',errors:[]});expect(await f.snapshot()).toEqual(before)
      const reopened=SessionStore.open({guard:f.guard,meterSignature:'meter'})
      try {expect(await reopened.ready).toEqual(identity)} finally {expect((await reopened.close()).release).toBe('released')}
      const wrong=f.open('read-only','database','other')
      await expect(wrong.result).rejects.toThrow('signature');expect((await wrong.close()).release).toBe('released')
      expect(await f.snapshot()).toEqual(before)
    } finally {await f.dispose()}
  })
  it('rejects partial/foreign/current-resource-only shapes and WAL companions without repairing them',async()=>{
    const f=await fixture()
    try {
      const foreign=new DatabaseSync(f.paths.databasePath);foreign.exec('CREATE TABLE unrelated(value)');foreign.close()
      let before=await f.snapshot(),r=f.open();await expect(r.result).rejects.toThrow('schema');expect((await r.close()).release).toBe('released');expect(await f.snapshot()).toEqual(before)
      await rm(f.paths.databasePath)
      const partial=new DatabaseSync(f.paths.databasePath);partial.exec(SESSION_SCHEMA_SQL);partial.exec("INSERT INTO session_metadata VALUES ('file-owner','meter',NULL)");partial.close()
      before=await f.snapshot();r=f.open();await expect(r.result).rejects.toThrow('genuine complete enrollment');expect((await r.close()).release).toBe('released');expect(await f.snapshot()).toEqual(before)
      await writeFile(f.paths.databasePath+'-wal','retained foreign companion')
      before=await f.snapshot();r=f.open();await expect(r.result).rejects.toThrow('WAL/SHM');expect((await r.close()).release).toBe('released');expect(await f.snapshot()).toEqual(before)
    } finally {await f.dispose()}
  })
  it('does not confuse real lock contention or a genuine non-hot persistent journal with recovery',async()=>{
    const f=await fixture()
    try {
      await f.initialize()
      const holder=new DatabaseSync(f.paths.databasePath)
      holder.exec('BEGIN EXCLUSIVE')
      try {
        const resource=f.open()
        await expect(resource.result).rejects.toMatchObject({code:'ERR_SQLITE_ERROR',errcode:5})
        expect((await resource.close()).release).toBe('released')
      } finally {holder.exec('ROLLBACK');holder.close()}
      const writer=new DatabaseSync(f.paths.databasePath)
      writer.exec('PRAGMA journal_mode=PERSIST;BEGIN IMMEDIATE;PRAGMA user_version=37;COMMIT');writer.close()
      const before=await f.snapshot(),journal=before.find(file=>file.name.endsWith('-journal'))
      expect(journal).toBeDefined();expect(journal!.bytes.length).toBeGreaterThan(0)
      expect(journal!.bytes.subarray(0,8)).toEqual(Buffer.alloc(8))
      await result(f,'target');expect(await f.snapshot()).toEqual(before)
    } finally {await f.dispose()}
  })
  it('classifies a real crashed hot rollback by SQLite extended code, then recovers only the original writable path',async()=>{
    const f=await fixture()
    try {
      const identity=await f.initialize(),baseline=await readFile(f.paths.databasePath)
      const child=fork(fileURLToPath(new URL('./fixtures/hot-journal-child.mjs',import.meta.url)),[f.paths.databasePath],{execPath:process.execPath,execArgv:[],stdio:['ignore','pipe','pipe','ipc']})
      const ready=Promise.withResolvers<void>(),exited=Promise.withResolvers<number|null>();let stderr=''
      child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
      child.on('message',message=>{if(message==='journal-spilled') ready.resolve()})
      child.on('error',cause=>{ready.reject(cause);exited.reject(cause)})
      child.on('exit',code=>{ready.reject(new Error('Hot child exited before spill: '+stderr));exited.resolve(code)})
      try {await ready.promise;child.kill('SIGKILL');await exited.promise} finally {if(child.exitCode===null&&!child.killed) child.kill('SIGKILL')}
      expect(await readFile(f.paths.databasePath)).not.toEqual(baseline)
      const before=await f.snapshot()
      expect(before.some(file=>file.name.endsWith('-journal'))).toBe(true)
      // Direct real Node SQLite error fixes the meaning of 776; production never parses its text.
      const ro=new DatabaseSync(f.paths.databasePath,{readOnly:true})
      try {expect(()=>ro.prepare('SELECT name FROM sqlite_schema LIMIT 1').get()).toThrow(expect.objectContaining({code:'ERR_SQLITE_ERROR',errcode:776}))} finally {ro.close()}
      await result(f,'needs-recovery');expect(await f.snapshot()).toEqual(before)
      const recovering=f.open('recover-in-place')
      try {expect(await recovering.result).toMatchObject({kind:'target',identity})} finally {expect(await recovering.close()).toEqual({release:'released',errors:[]})}
      expect(await readFile(f.paths.databasePath)).toEqual(baseline)
      expect((await readdir(f.directory)).some(name=>name.endsWith('-journal'))).toBe(false)
      await result(f,'target')
    } finally {await f.dispose()}
  })
})
