import type { Worker } from 'node:worker_threads'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect,it,vi } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { ownConstructionWire } from './fixtures/construction-process-ownership.js'
import type { NativeInstanceHook } from './fixtures/real-resource-hooks.mjs'

const boundary=vi.hoisted(()=>({observe:undefined as ((worker:Worker,args:Readonly<ConstructorParameters<typeof Worker>>)=>void)|undefined}))
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>boundary.observe?.(worker,args))}
})

/** The module replacement is this test file's isolated ESM boundary only. Production
 * still chooses its real built Worker/role; it receives no test option or alternate URL. */
it('observes a public Store acquisition at the actual module boundary without replacing native IO',async()=>{
  const {hookInstanceMethod}=await import('./fixtures/real-resource-hooks.mjs')
  const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
  const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
  const directory=await mkdtemp(join(tmpdir(),'shutter-native-module-boundary-')),paths=sessionPaths(await materializeStorageRoot(directory),'module-hook'),guard=(await tryAcquireTargetGuard(paths,false))!
  const workers:Worker[]=[],hooks:NativeInstanceHook[]=[],commands:unknown[]=[],argumentsSeen:(readonly unknown[])[]=[]
  boundary.observe=(worker,args)=>{
    workers.push(worker) // Register this actual resource before installing its per-instance hook.
    argumentsSeen.push(args)
    hooks.push(hookInstanceMethod(worker,'postMessage',{before([command]){commands.push(command)}}))
  }
  let store:ReturnType<typeof SessionStore.initialize>|undefined
  const failures:unknown[]=[]
  try {
    store=SessionStore.initialize({guard,meterSignature:'module-meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:1,missPrice:2,outputPrice:3}]}}]})
    const identity=await store.ready
    expect(identity.sessionId).toBe('module-hook');expect(workers).toHaveLength(1)
    expect(await store.readIdentity()).toEqual(identity)
    expect(argumentsSeen[0]![0]).toEqual(new URL('../../dist/storage/worker.js',import.meta.url))
    expect(argumentsSeen[0]![1]).toMatchObject({workerData:{role:'read-write',paths:{sessionId:'module-hook'}}})
    expect(commands).toHaveLength(1);expect(commands[0]).toMatchObject({kind:'read-identity',id:1})
  } catch(cause) {failures.push(cause)} finally {
    boundary.observe=undefined
    let released=false
    try {
      if(store!==undefined) {const proof=await store.close();released=proof.release==='released';expect(proof).toEqual({release:'released',errors:[]})}
      else {
        const proofs=await Promise.all(workers.map(worker=>ownConstructionWire(worker).close()))
        released=proofs.every(proof=>proof.released)
        expect(proofs.every(proof=>proof.released&&proof.code===0&&proof.errors.length===0)).toBe(true)
      }
      expect(workers.every(worker=>worker.threadId===-1)).toBe(true)
    } catch(cause) {failures.push(cause)}
    for(const hook of [...hooks].reverse()) {try {await hook.join();hook.restore()} catch(cause) {failures.push(cause)}}
    if(released) {try {await guard.release();await rm(directory,{recursive:true,force:true})} catch(cause) {failures.push(cause)}}
  }
  if(failures.length===1) throw failures[0]
  if(failures.length) throw new AggregateError(failures,'Module boundary assertion and cleanup failed',{cause:failures[0]})
})
