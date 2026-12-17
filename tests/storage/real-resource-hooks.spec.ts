import { DatabaseSync,StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,expect,it } from 'vitest'
import { hookInstanceMethod,observeRealConstructor } from './fixtures/real-resource-hooks.mjs'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import { initializeSession,prepareInitialization } from '../../src/storage/reconstruction/initialize.js'

/** Real built SQL Worker/native DB. These gates observe actual IO and are not a
 * fake backend, ACK source, exit proof or production resource acquisition option. */
async function workerFixture(observe:(worker:Worker,args:readonly unknown[])=>void) {
  const directory=await mkdtemp(join(tmpdir(),'shutter-real-instance-hooks-')),paths=sessionPaths(await materializeStorageRoot(directory),'hook-worker'),guard=(await tryAcquireTargetGuard(paths,false))!
  let actual:Worker|undefined
  try {
    const database=new DatabaseSync(paths.databasePath,{readBigInts:true,enableForeignKeyConstraints:true})
    try {initializeSession(database,paths,'fixture-meter',prepareInitialization({rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:1,missPrice:2,outputPrice:3}]}}]}))} finally {database.close()}
    const Actual=observeRealConstructor(Worker,(worker,args)=>{
      actual=worker // Real ownership is recorded before any observer/hook may fail.
      observe(worker,args)
    })
    const worker=new Actual(new URL('../../dist/storage/worker.js',import.meta.url),{workerData:{role:'read-write',paths,meterSignature:'fixture-meter'}})
    return {worker,paths,guard,directory,async remove(){await guard.release();await rm(directory,{recursive:true,force:true})}}
  } catch(cause) {
    if(actual!==undefined) {
      const owner=ownConstructionWire(actual),proof=await owner.close()
      if(!proof.released) throw new AggregateError([cause,...proof.errors],'Unproven native observer failure',{cause})
      expect(proof).toEqual({released:true,code:0,errors:[]})
    }
    await guard.release();await rm(directory,{recursive:true,force:true});throw cause
  }
}

describe('finite real native-instance test hooks',()=>{
  it('constructs real DB/statement objects, preserves each original receiver/result and restores only own descriptors',async()=>{
    const beforeDescriptor=Object.getOwnPropertyDescriptor(DatabaseSync.prototype,'prepare'),first:DatabaseSync[]=[],Observed=observeRealConstructor(DatabaseSync,db=>{first.push(db)})
    const one=new Observed(':memory:'),two=new DatabaseSync(':memory:'),events:string[]=[],hooks:ReturnType<typeof hookInstanceMethod>[]=[]
    try {
      expect(one).toBeInstanceOf(DatabaseSync);expect(first).toEqual([one]);expect(one.constructor).toBe(DatabaseSync)
      let statement:StatementSync|undefined
      hooks.push(hookInstanceMethod(one,'prepare',{before(args,db){expect(db).toBe(one);expect(args).toEqual(['SELECT 7 AS n']);events.push('prepare-before')},after(result){statement=result;events.push('prepare-after')}}))
      const actual=one.prepare('SELECT 7 AS n');expect(actual).toBe(statement);expect(actual).toBeInstanceOf(StatementSync)
      hooks.push(hookInstanceMethod(actual,'get',{before(){events.push('get-before')},after(row){expect(row).toEqual({n:7});events.push('get-after')}}))
      expect(actual.get()).toEqual({n:7});expect(two.prepare('SELECT 9 AS n').get()).toEqual({n:9})
      expect(events).toEqual(['prepare-before','prepare-after','get-before','get-after'])
      for(const hook of [...hooks].reverse()){await hook.join();hook.restore();hook.restore()}
      expect(Object.hasOwn(one,'prepare')).toBe(false);expect(Object.hasOwn(actual,'get')).toBe(false)
      expect(Object.getOwnPropertyDescriptor(DatabaseSync.prototype,'prepare')).toEqual(beforeDescriptor)
      expect(()=>hookInstanceMethod(DatabaseSync.prototype,'close',{})).toThrow('actual native resource')
    } finally {for(const hook of [...hooks].reverse()){await hook.join();hook.restore()}one.close();two.close()}
  })

  it('keeps the original observer failure and real registered ownership when an observer throws after acquisition',async()=>{
    let actual:DatabaseSync|undefined
    const primary=new Error('observer after actual acquire'),Observed=observeRealConstructor(DatabaseSync,db=>{actual=db;throw primary})
    let failure:unknown
    try {new Observed(':memory:')} catch(cause) {failure=cause}
    expect(failure).toBe(primary)
    expect(actual).toBeInstanceOf(DatabaseSync)
    actual!.close();expect(()=>actual!.prepare('SELECT 1')).toThrow()
  })

  it('holds one actual SQL send without command overtaking and fixes the material at original call time',async()=>{
    const release=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>(),seen:unknown[]=[],holders:ReturnType<typeof hookInstanceMethod>[]=[]
    let owner:ReturnType<typeof ownConstructionWire>|undefined
    const f=await workerFixture((worker,args)=>{
      expect(args[0]).toBeInstanceOf(URL);expect((args[1] as {workerData:{paths:{sessionId:string}}}).workerData.paths.sessionId).toBe('hook-worker')
      holders.push(hookInstanceMethod(worker,'postMessage',{workerMessages:{beforeSend(message){seen.push(message);if(message.kind==='read-blocks'){entered.resolve();return release.promise}}}}))
      owner=ownConstructionWire(worker)
    })
    try {
      expect(await owner!.next()).toMatchObject({kind:'ready'})
      const mutable={kind:'read-blocks',id:1,input:{afterNumber:null,limit:5}}
      f.worker.postMessage(mutable);await entered.promise;mutable.input.limit=0
      f.worker.postMessage({kind:'read-identity',id:2,input:null})
      expect(owner!.messages.filter(message=>message.kind==='result')).toEqual([])
      expect(()=>holders[0]!.restore()).toThrow('deferred work')
      release.resolve()
      expect(await owner!.next()).toMatchObject({kind:'result',id:1,value:{blocks:[],nextAfterNumber:null}});expect(await owner!.next()).toMatchObject({kind:'result',id:2,value:{sessionId:'hook-worker'}})
      expect((seen[0] as typeof mutable).input.limit).toBe(5)
      expect(await owner!.close()).toEqual({released:true,code:0,errors:[]})
      await holders[0]!.join();holders[0]!.restore();expect(Object.hasOwn(f.worker,'postMessage')).toBe(false);expect(Object.hasOwn(f.worker,'on')).toBe(false)
    } finally {
      release.resolve();const proof=await owner!.close()
      try {for(const hook of holders){await hook.join();hook.restore()}} finally {if(proof.released) await f.remove()}
      expect(proof).toEqual({released:true,code:0,errors:[]})
    }
  })

  it('holds an actual ACK at listener delivery, keeps native emit return/off identity, and preserves packet FIFO',async()=>{
    const release=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>(),packets:unknown[]=[],holders:ReturnType<typeof hookInstanceMethod>[]=[]
    let owner:ReturnType<typeof ownConstructionWire>|undefined,removedCalls=0
    const f=await workerFixture(worker=>{
      holders.push(hookInstanceMethod(worker,'postMessage',{workerMessages:{beforeMessage(packet){packets.push(packet);if((packet as {id?:number}).id===1){entered.resolve();return release.promise}}}}))
      const remove=()=>{removedCalls++};worker.on('message',remove);worker.off('message',remove)
      owner=ownConstructionWire(worker)
    })
    try {
      expect(await owner!.next()).toMatchObject({kind:'ready'})
      f.worker.postMessage({kind:'read-identity',id:1,input:null});await entered.promise
      expect(owner!.messages.filter(message=>message.kind==='result')).toEqual([])
      f.worker.postMessage({kind:'read-identity',id:2,input:null})
      expect(Object.hasOwn(f.worker,'emit')).toBe(false);expect(f.worker.emit).toBe(Worker.prototype.emit);expect(removedCalls).toBe(0)
      release.resolve();const first=await owner!.next(),second=await owner!.next()
      expect(first).toMatchObject({kind:'result',id:1});expect(second).toMatchObject({kind:'result',id:2})
      expect(first).toBe(packets.find(packet=>(packet as {id?:number}).id===1));expect(second).toBe(packets.find(packet=>(packet as {id?:number}).id===2))
      expect(await owner!.close()).toEqual({released:true,code:0,errors:[]});await holders[0]!.join();holders[0]!.restore()
    } finally {
      release.resolve();const proof=await owner!.close()
      try {for(const hook of holders){await hook.join();hook.restore()}} finally {if(proof.released) await f.remove()}
      expect(proof).toEqual({released:true,code:0,errors:[]})
    }
  })

  it('rejects transfer lists before send and reports a rejected gate without dropping the already accepted real command',async()=>{
    const failure=new Error('controlled gate error'),entered=Promise.withResolvers<void>(),reject=Promise.withResolvers<void>(),holders:ReturnType<typeof hookInstanceMethod>[]=[]
    let owner:ReturnType<typeof ownConstructionWire>|undefined
    const f=await workerFixture(worker=>{
      holders.push(hookInstanceMethod(worker,'postMessage',{workerMessages:{beforeSend(message){if(message.kind==='read-identity'){entered.resolve();return reject.promise}}}}));owner=ownConstructionWire(worker)
    })
    try {
      expect(await owner!.next()).toMatchObject({kind:'ready'})
      expect(()=>f.worker.postMessage({kind:'read-identity',id:99,input:null},[])).toThrow('transfer lists')
      f.worker.postMessage({kind:'read-identity',id:1,input:null});await entered.promise;reject.reject(failure)
      expect(await owner!.next()).toMatchObject({kind:'result',id:1});await expect(holders[0]!.join()).rejects.toBe(failure)
      expect(owner!.messages.some(packet=>packet.kind==='result'&&packet.id===99)).toBe(false)
    } finally {
      reject.resolve();const proof=await owner!.close()
      try {await holders[0]!.join()} catch(cause) {expect(cause).toBe(failure)} finally {holders[0]!.restore();if(proof.released) await f.remove()}
      expect(proof).toEqual({released:true,code:0,errors:[]})
    }
  })
})
