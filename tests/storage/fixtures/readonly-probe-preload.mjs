import workerThreads from 'node:worker_threads'
import { observeSqliteDatabases } from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { syncBuiltinESMExports } from 'node:module'
import { observeRealConstructor,hookInstanceMethod } from './real-resource-hooks.mjs'
import { writeFileSync } from 'node:fs'
// Isolated formal constructor boundary only. Original URL/options/workerData stay intact;
// environmentData carries the fixture's SAB. No production capability or test flag exists.
const key='__shutterFormalReadonlyProbe'
if(workerThreads.isMainThread) {
  const input=JSON.parse(process.argv[2])
  const state=new Int32Array(new SharedArrayBuffer(3*Int32Array.BYTES_PER_ELEMENT)),workers=new Set(),ActualWorker=workerThreads.Worker
  Object.defineProperty(globalThis,key,{value:state})
  workerThreads.setEnvironmentData(key,{buffer:state.buffer,mode:input.mode,log:input.trace})
  const observed=observeRealConstructor(ActualWorker,worker=>{
    workers.add(worker) // Register this actual native instance before any observation.
    worker.once('exit',()=>{workers.delete(worker);Atomics.store(state,1,1);Atomics.notify(state,1)})
  })
  workerThreads.Worker=observed;syncBuiltinESMExports()
  process.prependOnceListener('beforeExit',()=>{
    if(workers.size!==0||workerThreads.Worker!==observed) throw new Error('Formal Worker scope ended before its actual instances')
    workerThreads.Worker=ActualWorker;workerThreads.setEnvironmentData(key,undefined);syncBuiltinESMExports()
  })
} else {
  const control=workerThreads.getEnvironmentData(key)
  if(control===undefined) throw new Error('Readonly probe did not receive its formal instance control')
  const state=new Int32Array(control.buffer),hooks=[],trace=[]
  let phase='open',actual,originalPrepare
  const save=()=>writeFileSync(control.log,JSON.stringify({role:workerThreads.workerData.role,trace},null,2))
  const restoreSqlite=observeSqliteDatabases(database=>{
    actual=database;originalPrepare=database.prepare.bind(database)
    hooks.push(hookInstanceMethod(database,'exec',{before([sql]){
      trace.push({phase,sql,method:'exec'})
      if(/^\s*(PRAGMA|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)\b/i.test(sql)) Atomics.add(state,2,1)
    }}))
    hooks.push(hookInstanceMethod(database,'prepare',{before([sql]){
      trace.push({phase,sql,method:'prepare'})
      if(control.mode==='crash'&&phase==='read'&&sql.startsWith('SELECT sealedBlocks,summarizedBlocks,')){save();process.exit(37)}
    }}))
    hooks.push(hookInstanceMethod(database,'close',{before(){save()}}))
  })
  // This is the actual worker's own port, never its shared prototype or a synthetic ACK.
  const port=workerThreads.parentPort,descriptor=Object.getOwnPropertyDescriptor(port,'postMessage'),post=port.postMessage
  Object.defineProperty(port,'postMessage',{configurable:true,writable:true,value:function(message,...rest){
    if(message.kind==='ready') {
      try {originalPrepare('UPDATE session_statistics SET sealedBlocks=sealedBlocks').run();Atomics.store(state,0,-1)}
      catch(cause){Atomics.store(state,0,cause.errcode??-2)}
      phase='read';save()
    }
    return Reflect.apply(post,this,[message,...rest])
  }})
  process.prependOnceListener('beforeExit',()=>{if(descriptor===undefined)delete port.postMessage;else Object.defineProperty(port,'postMessage',descriptor)})
  // Restore only test descriptors/alias. beforeExit is neither native close nor Worker
  // exit proof; the parent still requires the actual resource ACK and exit independently.
  process.prependOnceListener('beforeExit',()=>{
    for(const hook of [...hooks].reverse()) hook.restore()
    restoreSqlite()
  })
}
