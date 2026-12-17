import { backup,DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { mkdtemp,readFile,readdir,rm,writeFile } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { prepareTargetReconstruction } from '../../src/storage/reconstruction/target-reconstruction-selection.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'
import type { FileResource } from '../../src/storage/core/file-resource.js'
import type { ConstructedTarget } from '../../src/storage/reconstruction/reconstruction-types.js'

const constructionBoundary = vi.hoisted(() => ({ acquisitions: 0, active: new Set<Worker>() }))
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  const { observeRealConstructor } = await import('./fixtures/real-resource-hooks.mjs')
  return { ...actual, Worker: observeRealConstructor(actual.Worker, worker => {
    constructionBoundary.active.add(worker); constructionBoundary.acquisitions++
    worker.once('exit', () => constructionBoundary.active.delete(worker))
  }) }
})
const {openTargetConstruction,prepareTargetConstruction}=await import(new URL('../../dist/storage/target-construction.js',import.meta.url).href) as typeof import('../../src/storage/target-construction.js')
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const {openReconstructionSource}=await import(new URL('../../dist/storage/reconstruction/reconstruction-source.js',import.meta.url).href) as typeof import('../../src/storage/reconstruction/reconstruction-source.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

// Only an unexpected unproven formal wire retains its exact guard until this Vitest
// worker really exits. Normal released resources leave no process history anchor.
const unprovenWires:unknown[]=[]
afterEach(()=>{expect(unprovenWires.length,'Unexpected unproven formal resources remain strongly held').toBe(0)})

async function fixture(mode:'child'|'same-session'='child') {
  // All SQL/model source facts use existing real domain writers; token observations are
  // controlled counterparts. This test proves the resource, not DSH creation/publication.
  const source=await targetConstructionFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-construction-resource-'))
  const paths=sessionPaths(await materializeStorageRoot(directory),mode==='child' ? 'resource-child' : source.paths.sessionId)
  const guard=(await tryAcquireTargetGuard(paths,false))!,resources:FileResource<ConstructedTarget>[]=[]
  let guardRetained=false
  function open(input=source.material(undefined,mode)) {const options={guard,meterSignature:'decision-meter'},prepared=prepareTargetConstruction(options,input);const resource=openTargetConstruction(options,prepared);resources.push(resource);return resource}
  return {source,directory,paths,guard,open,
    retainWire(owner:unknown){guardRetained=true;unprovenWires.push({guard,owner,directory})},
    async close(){
      const closures=await Promise.all(resources.map(resource=>resource.close()))
      if(closures.some(closure=>closure.release!=='released')) {guardRetained=true;unprovenWires.push({guard,resources,directory});console.error('Construction formal factory release unproven',closures)}
      if(!guardRetained) await guard.release();await source.close();if(!guardRetained) await rm(directory,{recursive:true,force:true})
    }}
}
async function bytes(directory:string) {return Object.fromEntries(await Promise.all((await readdir(directory)).sort().map(async name=>[name,(await readFile(join(directory,name))).toString('base64')])))}

async function wireScope(f:Awaited<ReturnType<typeof fixture>>,worker:Worker,run:(wire:ReturnType<typeof ownConstructionWire>)=>Promise<void>) {
  const wire=ownConstructionWire(worker);let failed=false,primary:unknown
  try {await run(wire)} catch(cause) {failed=true;primary=cause}
  finally {
    const cleanup=await wire.close()
    if(!cleanup.released) f.retainWire(wire)
    if(cleanup.errors.length!==0||!cleanup.released) console.error('Construction formal wire cleanup',cleanup)
    // A cleanup diagnosis is secondary to the original test/assertion error.
    if(!failed&&!cleanup.released) throw new Error('Construction wire release was not proven')
  }
  if(failed) throw primary
}

describe('finite actual target construction resource',()=>{
  it.each(['missing','zero','empty-sqlite','current-empty'] as const)('constructs the authorized %s state, returns only committed facts, and reopens through the actual product/source workers',async empty=>{
    const f=await fixture()
    try {
      const {d}=f.source.authorize();f.source.receipt(d);f.source.receipt(d)
      if(empty==='zero') await writeFile(f.paths.databasePath,'')
      if(empty==='empty-sqlite'||empty==='current-empty') {
        const db=new DatabaseSync(f.paths.databasePath);if(empty==='current-empty') db.exec(SESSION_SCHEMA_SQL);else db.exec('VACUUM');db.close()
      }
      const input=f.source.material(undefined,'child'),prepared=prepareTargetReconstruction(input),resource=f.open(input)
      expect('ready' in resource).toBe(false);expect('readIdentity' in resource).toBe(false);expect('readRecoveryAnchor' in resource).toBe(false)
      const result=await resource.result
      expect(result).toMatchObject({identity:{sessionId:f.paths.sessionId,parentSessionId:prepared.boundary.source.sessionId},rawEnd:prepared.boundary.C,sourceBoundary:prepared.boundary})
      expect(Object.isFrozen(result.sourceBoundary.source)).toBe(true)
      let closed=false;void resource.closed.then(()=>{closed=true});await Promise.resolve();expect(closed).toBe(false)
      const close=resource.close();expect(resource.close()).toBe(close);expect(await close).toEqual({release:'released',errors:[]})
      const reader=SessionReadStore.open({guard:f.guard,meterSignature:'decision-meter'});await reader.ready
      try {expect(await reader.readRawRefs({fromSeq:0 as never,toSeq:result.rawEnd})).toHaveLength(result.rawEnd);expect('readPendingApplications' in reader).toBe(false)}
      finally {await reader.close()}
      const store=SessionStore.open({guard:f.guard,meterSignature:'decision-meter'});expect(await store.ready).toEqual(result.identity);expect(await store.close()).toEqual({release:'released',errors:[]})
      const source=openReconstructionSource({guard:f.guard,meterSignature:'decision-meter',role:'database'});expect(await source.ready).toEqual(result.identity);expect((await source.captureReconstructionSource({rawEnd:result.rawEnd})).S).toBe(result.basisActivityId);await source.close()
      const accepted=await bytes(f.directory),again=f.open(input);await expect(again.result).rejects.toThrow('accepted business data');expect(await again.closed).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(accepted)
    } finally {await f.close()}
  })

  it('detaches complete input synchronously and rejects bad material/options before any worker or file IO',async()=>{
    const f=await fixture()
    try {
      const acquired=constructionBoundary.acquisitions
      const input=structuredClone(f.source.material(undefined,'child')),expected=prepareTargetReconstruction(input),resource=f.open(input)
      expect(constructionBoundary.acquisitions).toBe(acquired+1)
      ;(input.rawPrefix as unknown[]).length=0;(input.facts as unknown[]).length=0
      expect((await resource.result).sourceBoundary).toEqual(expected.boundary);await resource.close()
      const before=await bytes(f.directory)
      expect(()=>f.open({...input,facts:[]})).toThrow()
      expect(()=>prepareTargetConstruction({guard:f.guard,meterSignature:'wrong-meter'},f.source.material(undefined,'child'))).toThrow('meter signature')
      expect(()=>prepareTargetConstruction({guard:f.guard,meterSignature:'decision-meter',onCommitted:()=>undefined} as never,f.source.material(undefined,'child'))).toThrow(TypeError)
      expect(()=>f.open(f.source.material())).toThrow('identity')
      expect(constructionBoundary.acquisitions).toBe(acquired+1)
      expect(constructionBoundary.active.size).toBe(0)
      expect(await bytes(f.directory)).toEqual(before)
    } finally {await f.close()}
  })

  it.each(['foreign','partial','occupied','not-sqlite'] as const)('preserves a %s target and reports the original opening error separately from native release',async kind=>{
    const f=await fixture()
    try {
      if(kind==='not-sqlite') await writeFile(f.paths.databasePath,'foreign bytes')
      else {const db=new DatabaseSync(f.paths.databasePath);db.exec(kind==='foreign' ? 'CREATE TABLE alien(x)' : kind==='partial' ? 'CREATE TABLE activities(activityId)' : SESSION_SCHEMA_SQL);if(kind==='occupied') db.exec("INSERT INTO activities(kind) VALUES ('enrollment')");db.close()}
      const before=await bytes(f.directory),resource=f.open();await expect(resource.result).rejects.toThrow();expect(await resource.closed).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(before)
    } finally {await f.close()}
  })

  it('constructs only the formal empty same-session product while preserving recovery authority and all ordinary role gates',async()=>{
    const f=await fixture('same-session')
    try {
      const absent=f.open();await expect(absent.result).rejects.toThrow('authoritative regular recovery');expect(await absent.closed).toEqual({release:'released',errors:[]})
      expect((await readdir(f.directory)).some(name=>name.endsWith('.sqlite'))).toBe(false)
      await backup(f.source.db,f.paths.recoveryPath);const original=await readFile(f.paths.recoveryPath),resource=f.open(),result=await resource.result
      expect(result.identity.sessionId).toBe(f.paths.sessionId);await resource.close();expect(await readFile(f.paths.recoveryPath)).toEqual(original)
      for(const product of [SessionStore.open({guard:f.guard,meterSignature:'decision-meter'}),SessionReadStore.open({guard:f.guard,meterSignature:'decision-meter'}),openReconstructionSource({guard:f.guard,meterSignature:'decision-meter',role:'database'})]) {
        await expect(product.ready).rejects.toThrow('Recovery source');expect(await product.closed).toEqual({release:'released',errors:[]})
      }
      const recovery=openReconstructionSource({guard:f.guard,meterSignature:'decision-meter',role:'recovery'});expect(await recovery.ready).toEqual(result.sourceBoundary.source);await recovery.close()
    } finally {await f.close()}
  })

  it.each(['child','same-session'] as const)('rejects an observed recovery symlink before DB acquisition (%s)',async mode=>{
    const f=await fixture(mode)
    try {
      await linkRejectedEntry(join(f.directory,'absent-authority'),f.paths.recoveryPath)
      const resource=f.open();await expect(resource.result).rejects.toThrow(mode==='child' ? 'cannot bypass' : 'regular recovery');expect(await resource.closed).toEqual({release:'released',errors:[]});expect((await readdir(f.directory)).includes(basename(f.paths.databasePath))).toBe(false)
    } finally {await f.close()}
  })

  it.each(['-journal','-wal','-shm'] as const)('refuses missing-main companion %s without materializing the main or altering the companion',async suffix=>{
    const f=await fixture()
    try {
      await writeFile(f.paths.databasePath+suffix,'original companion');const before=await bytes(f.directory),resource=f.open()
      await expect(resource.result).rejects.toThrow(suffix==='-journal' ? 'orphan rollback' : 'WAL/SHM');expect(await resource.closed).toEqual({release:'released',errors:[]});expect(await bytes(f.directory)).toEqual(before)
    } finally {await f.close()}
  })

  it.each(['-journal','-wal','-shm','dangling-journal'] as const)('refuses orphan recovery companion %s before creating an otherwise empty child target',async suffix=>{
    const f=await fixture()
    try {
      const path=f.paths.recoveryPath+(suffix==='dangling-journal' ? '-journal' : suffix)
      if(suffix==='dangling-journal') await linkRejectedEntry(join(f.directory,'absent-journal-target'),path)
      else await writeFile(path,'original recovery companion')
      const names=await readdir(f.directory),resource=f.open()
      await expect(resource.result).rejects.toThrow(/orphan|WAL\/SHM|Rollback journal/)
      expect(await resource.closed).toEqual({release:'released',errors:[]});expect(await readdir(f.directory)).toEqual(names)
      if(suffix!=='dangling-journal') expect(await readFile(path,'utf8')).toBe('original recovery companion')
    } finally {await f.close()}
  })

  it('accepts only startup construction and close, and rejects construction materials on ordinary roles before DB acquisition',async()=>{
    const f=await fixture()
    try {
      const construction=prepareTargetReconstruction(f.source.material(undefined,'child'))
      const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role:'construct-target',paths:f.paths,meterSignature:'decision-meter',construction}})
      await wireScope(f,worker,async wire=>{
        expect(await wire.next()).toMatchObject({kind:'constructed',value:{rawEnd:construction.boundary.C}})
        for(const kind of ['read-identity','read-recovery-anchor','read-pending-call-calculations','read-foreground-recovery-reference','read-unassociated-provider-entry','read-call-input-sources','capture-reconstruction-source','accept-raw','construct-target','future-command']) {
          const reply=wire.next();worker.postMessage({id:1,kind});expect(await reply).toMatchObject({kind:'failed',fatal:false,error:{name:'DomainCommandRejected'}})
        }
        const closed=wire.next();worker.postMessage({kind:'close'});expect(await closed).toEqual({kind:'database-closed',proof:'closed'});expect(await wire.exit).toBe(0)
      })
      const before=await bytes(f.directory)
      for(const role of ['read-write','read-only','reconstruction-source']) {
        const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role,paths:f.paths,meterSignature:'decision-meter',fileRole:'database',construction}})
        await wireScope(f,worker,async wire=>{await wire.exit;expect(wire.messages).toMatchObject([{kind:'open-failed',error:{message:'Session role cannot construct a target'}},{kind:'database-closed',proof:'not-acquired'}])})
      }
      expect(await bytes(f.directory)).toEqual(before)
    } finally {await f.close()}
  })

  it('preserves an early wire error and original assertion while finally joining real close ACK and thread exit',async()=>{
    const f=await fixture(),primary=new Error('Original formal assertion'),notification=new Error('Controlled early wire notification')
    try {
      let actual:ReturnType<typeof ownConstructionWire>|undefined
      const worker=new Worker(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role:'construct-target',paths:f.paths,meterSignature:'decision-meter',construction:prepareTargetReconstruction(f.source.material(undefined,'child'))}})
      await expect(wireScope(f,worker,async wire=>{
        actual=wire;expect(await wire.next()).toMatchObject({kind:'constructed'})
        const waiting=wire.next()
        // Deliberate EventEmitter notification while the actual production thread remains
        // open. This is not a claimed native crash; the true ACK/exit must still be joined.
        worker.emit('error',notification);await expect(waiting).rejects.toBe(notification)
        throw primary
      })).rejects.toBe(primary)
      expect(await actual!.exit).toBe(0);expect(actual!.messages.at(-1)).toEqual({kind:'database-closed',proof:'closed'})
    } finally {await f.close()}
  })
})
