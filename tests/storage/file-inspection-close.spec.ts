import { fork } from 'node:child_process'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe,expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
type Snapshot={kind:string;message?:string;[key:string]:unknown}
describe('actual inspection native/fd close and thread proof',()=>{
  it.each(['native','fd','throw-native','throw-fd','exit'])('retains all obligations until real boundary finishes: %s',async mode=>{
    const directory=await mkdtemp(join(tmpdir(),'shutter-inspection-proof-')),paths=sessionPaths(await materializeStorageRoot(directory),'proof')
    const guard=(await tryAcquireTargetGuard(paths,false))!,store=SessionStore.initialize({guard,meterSignature:'inspection-close-meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3}]}}]})
    await store.ready;expect((await store.close()).release).toBe('released');await guard.release()
    const entered=Promise.withResolvers<Snapshot>(),closed=Promise.withResolvers<Snapshot>(),exited=Promise.withResolvers<number|null>()
    void entered.promise.catch(()=>undefined);void closed.promise.catch(()=>undefined)
    const child=fork(fileURLToPath(new URL('./fixtures/inspection-close-child.mjs',import.meta.url)),[JSON.stringify(paths),mode],{execPath:process.execPath,execArgv:['--import',new URL('./fixtures/inspection-close-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
    let stderr='';child.stderr!.on('data',chunk=>{stderr+=String(chunk)})
    child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exited.reject(cause)})
    child.on('message',(value:Snapshot)=>{if(value.kind==='entered') entered.resolve(value);if(value.kind==='closed') closed.resolve(value);if(value.kind==='failed') {const error=new Error(value.message);entered.reject(error);closed.reject(error)}})
    child.on('exit',code=>{const error=new Error('Inspection proof child exited: '+code+' '+stderr);entered.reject(error);closed.reject(error);exited.resolve(code)})
    try {
      expect(await entered.promise).toEqual({kind:'entered',settled:false,cancelled:true,writerBlocked:mode!=='fd'&&mode!=='throw-fd',fdHeld:true,nativeClosed:mode==='fd'||mode==='throw-fd' ? 1:0,fdClosed:0,workerExited:0})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      child.send('release')
      const closure=await closed.promise
      expect(closure).toMatchObject({release:mode==='native'||mode==='fd' ? 'released':'unproven',workerExited:1,nativeCalls:1,fdCalls:mode==='exit' ? 0:1})
      expect(closure.errors).toEqual(mode==='throw-native' ? ['Injected actual inspection DatabaseSync.close failure']:mode==='throw-fd' ? ['Injected actual inspection fd.close failure']:mode==='exit' ? ['File inspection release was not proven']:[])
      // A native/fd failure is not silently upgraded by the already observed thread exit.
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      child.send('finish');expect(await exited.promise).toBe(0)
      const next=(await tryAcquireTargetGuard(paths,true))!;await next.release()
    } finally {
      if(child.connected) {child.send('release');child.send('finish')}
      await exited.promise;await rm(directory,{recursive:true,force:true})
    }
  })
})
