import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { initializeSession, prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { SESSION_SCHEMA_SQL, validateSessionSchema } from '../../src/storage/core/schema.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { HeldTargetGuard, InitializeSession, StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const directories: string[] = [], resources: Store[] = []
afterEach(async()=>{
  for (const resource of resources.splice(0)) expect((await resource.close()).release).toBe('released')
  await Promise.all(directories.splice(0).map(path=>rm(path,{recursive:true,force:true})))
  vi.restoreAllMocks()
})
function input(): InitializeSession {
  return { routes:[{provider:'provider',model:'model',price:{fixedCost:0.1,tiers:[
    {tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.001,missPrice:0.002,outputPrice:0.003},
    {tierOrdinal:1,lowerBoundTokens:100,hitPrice:0.002,missPrice:0.004,outputPrice:0.006},
  ]}}],rawEvents:[{type:'model/selection',seq:0,time:123,data:{provider:'provider',model:'model'},producer:{'10':'ten','2':'two'}}] }
}
async function target() {
  const directory=await mkdtemp(join(tmpdir(),'shutter-initialize-')); directories.push(directory)
  const root=await materializeStorageRoot(directory), paths=sessionPaths(root,'new-session')
  const guard: HeldTargetGuard=Object.freeze({paths,assertHeld(){}})
  const options={guard,meterSignature:'meter'}
  function initialize(value=input(),onCommitted?: (change: StoreCommit)=>void) {
    const store=SessionStore.initialize({...options,...(onCommitted===undefined ? {} : {onCommitted})},value)
    resources.push(store); return store
  }
  function inspect<T>(read:(database:DatabaseSync)=>T):T {
    const db=new DatabaseSync(paths.databasePath,{readOnly:true})
    try {return read(db)} finally {db.close()}
  }
  return {directory,paths,guard,options,initialize,inspect}
}

describe('real worker complete-target enrollment transaction',()=>{
  it('refuses to install any business schema when SQLite has not enabled foreign keys',async()=>{
    const f=await target(), db=new DatabaseSync(f.paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:false})
    try {
      const exec=db.exec.bind(db)
      vi.spyOn(db,'exec').mockImplementation(sql=>exec(sql.replace('PRAGMA foreign_keys=ON;', '')))
      expect(()=>initializeSession(db,f.paths,'meter',prepareInitialization(input()))).toThrow('foreign keys')
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").all()).toEqual([])
    } finally {db.close()}
  })
  it.each(['absent','zero-byte','sqlite-empty','current-empty'] as const)('initializes %s non-destructively and reopens the same accepted facts',async state=>{
    const f=await target()
    if(state==='zero-byte') await writeFile(f.paths.databasePath,'')
    if(state==='sqlite-empty') {
      const db=new DatabaseSync(f.paths.databasePath)
      db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=0'); db.close()
    }
    if(state==='current-empty') {
      const db=new DatabaseSync(f.paths.databasePath); db.exec(SESSION_SCHEMA_SQL); db.close()
    }
    const committed: StoreCommit[]=[]
    const store=f.initialize(input(),change=>{
      // Post-commit observation uses a different real connection and sees the complete creation.
      f.inspect(db=>{
        validateSessionSchema(db)
        expect(db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n).toBe(1)
        expect(db.prepare('SELECT COUNT(*) n FROM price_tiers').get()!.n).toBe(2)
        expect(db.prepare('SELECT compressibleTokens,unpreparedWaitingTokens,compressibleTokenCalls,unpreparedTokenCalls FROM foreground_waiting_history ORDER BY tierOrdinal').all())
          .toEqual(Array(2).fill({compressibleTokens:0,unpreparedWaitingTokens:0,compressibleTokenCalls:0,unpreparedTokenCalls:0}))
        expect(db.prepare('SELECT * FROM preparation_volume').get()).toEqual({pendingTokens:0,pendingMeasurements:0})
        expect(db.prepare('SELECT sealedBlocks,unpreparedWaitingTokens FROM session_statistics').get()).toEqual({sealedBlocks:0,unpreparedWaitingTokens:0})
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      })
      committed.push(change)
    })
    expect(store.closed).toBeInstanceOf(Promise)
    const identity=await store.ready
    expect(identity).toMatchObject({sessionId:'new-session',meterSignature:'meter',parentSessionId:null})
    expect(identity.enrollmentActivityId).not.toBeNull()
    expect(committed).toEqual([{kind:'enrollment',activityId:identity.enrollmentActivityId}])
    const refs=await store.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(1)})
    expect(refs).toEqual([{activityId:1,seq:0,eventType:'model/selection',eventHash:canonicalJsonHash(input().rawEvents[0]).hash}])
    expect(refs[0]!.activityId).toBeLessThan(identity.enrollmentActivityId!)
    expect(await store.close()).toEqual({release:'released',errors:[]})
    const reopened=SessionStore.open(f.options); resources.push(reopened)
    expect(await reopened.ready).toEqual(identity)
    expect(await reopened.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(1)})).toEqual(refs)
    expect(f.inspect(db=>db.prepare('SELECT fixedCost,hitPrice,missPrice,outputPrice FROM price_adoptions JOIN price_tiers ON priceActivityId=activityId WHERE tierOrdinal=0').get()))
      .toEqual({fixedCost:0.1,hitPrice:0.001,missPrice:0.002,outputPrice:0.003})
  })

  it('does not initialize partial, unknown or any populated current schema, and retains the original file',async()=>{
    for(const state of ['partial','foreign','metadata','payload','complete']) {
      const f=await target(),db=new DatabaseSync(f.paths.databasePath,{readBigInts:true})
      if(state==='partial') db.exec('CREATE TABLE activities(activityId INTEGER PRIMARY KEY) STRICT')
      else if(state==='foreign') db.exec('CREATE TABLE other(value TEXT); INSERT INTO other VALUES (\'original\')')
      else {
        db.exec(SESSION_SCHEMA_SQL)
        if(state==='metadata') db.exec("INSERT INTO session_metadata VALUES ('other','meter',NULL)")
        if(state==='payload') db.prepare('INSERT INTO request_payloads VALUES (?,?)').run('a'.repeat(64),'{}')
        if(state==='complete') initializeSession(db,f.paths,'meter',prepareInitialization(input()))
      }
      db.close()
      const before=await readFile(f.paths.databasePath),store=f.initialize()
      await expect(store.ready).rejects.toThrow(state==='partial'||state==='foreign' ? 'foreign session schema' : 'business data')
      expect(await store.closed).toEqual({release:'released',errors:[]})
      expect(await readFile(f.paths.databasePath)).toEqual(before)
    }
  })

  it('refuses recovery authority and nonregular targets without creating or following another database',async()=>{
    const recovery=await target()
    await linkRejectedEntry(join(recovery.directory,'missing-source'),recovery.paths.recoveryPath)
    const recovering=recovery.initialize()
    await expect(recovering.ready).rejects.toThrow('Recovery source must be resolved')
    expect(await recovering.closed).toEqual({release:'released',errors:[]})
    expect(await readdir(recovery.directory)).toEqual([basename(recovery.paths.recoveryPath)])
    const link=await target()
    await linkRejectedEntry(join(link.directory,'absent-db'),link.paths.databasePath)
    const store=link.initialize()
    await expect(store.ready).rejects.toThrow('regular database')
    expect(await store.closed).toEqual({release:'released',errors:[]})
    expect(await readdir(link.directory)).toEqual([basename(link.paths.databasePath)])
  })

  it('validates and detaches the complete input before IO, including canonical full-envelope hashes',async()=>{
    const f=await target()
    expect(()=>f.initialize({...input(),rawEvents:[{seq:1,type:'model/selection',time:1,data:{}}]})).toThrow('continuous')
    const getter=vi.fn(()=>0)
    const event={seq:0,type:'model/selection',get time(){return getter()},data:{}}
    expect(()=>f.initialize({...input(),rawEvents:[event]})).toThrow('data properties')
    expect(getter).not.toHaveBeenCalled()
    const invalid=input(); (invalid.routes[0]!.price.tiers[0]! as {missPrice:number}).missPrice=NaN
    expect(()=>f.initialize(invalid)).toThrow('finite')
    expect(await readdir(f.directory)).toEqual([])
    const value=input(),before=canonicalJsonHash(value.rawEvents[0]).hash,store=f.initialize(value)
    ;(value.rawEvents[0] as {time:number}).time=999
    await store.ready
    expect((await store.readRawRefs({fromSeq:rawSeq(0),toSeq:rawCut(1)}))[0]!.eventHash).toBe(before)
  })

  it('rolls back schema, raw, prices and enrollment together after an actual SQLite boundary failure',async()=>{
    const f=await target(),db=new DatabaseSync(f.paths.databasePath,{readBigInts:true})
    try {
      db.exec('PRAGMA foreign_keys=ON')
      const prepare=db.prepare.bind(db),failure=new Error('second price row failed')
      const hook=vi.spyOn(db,'prepare').mockImplementation(sql=>{
        const statement=prepare(sql)
        if(sql==='INSERT INTO price_tiers VALUES (?,?,?,?,?,?)') {
          const run=statement.run.bind(statement)
          vi.spyOn(statement,'run').mockImplementation((...args: unknown[])=>{
            if(args[1]===1) throw failure
            return run(...args as Parameters<typeof run>)
          })
        }
        return statement
      })
      expect(()=>initializeSession(db,f.paths,'meter',prepareInitialization(input()))).toThrow(failure)
      hook.mockRestore()
      expect(db.isTransaction).toBe(false)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").all()).toEqual([])
      initializeSession(db,f.paths,'meter',prepareInitialization(input()))
      expect(db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n).toBe(1n)
    } finally {db.close()}
  })

  it('keeps an already committed full target when publication fails, and rejects duplicate initialization',async()=>{
    const f=await target(),failure=new Error('enrollment observer failed'),store=f.initialize(input(),()=>{throw failure})
    await expect(store.ready).rejects.toBe(failure)
    expect(await store.closed).toEqual({release:'released',errors:[failure]})
    expect(f.inspect(db=>db.prepare('SELECT COUNT(*) n FROM enrollments').get()!.n)).toBe(1)
    const same=f.initialize()
    await expect(same.ready).rejects.toThrow('business data')
    expect(await same.closed).toEqual({release:'released',errors:[]})
    const reopen=SessionStore.open(f.options); resources.push(reopen)
    expect((await reopen.ready).enrollmentActivityId).not.toBeNull()
  })
})
