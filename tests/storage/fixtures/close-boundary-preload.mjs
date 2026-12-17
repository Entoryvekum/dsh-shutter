import workerThreads from 'node:worker_threads'
import { observeSqliteDatabases } from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { syncBuiltinESMExports } from 'node:module'
import { observeRealConstructor,hookInstanceMethod } from './real-resource-hooks.mjs'
// This isolated subprocess owns its actual constructor boundary. A throw before native
// close still produces unproven; no hook completion or Worker exit substitutes for ACK.
const key='__shutterFormalNativeCloseBoundary'
if(workerThreads.isMainThread) {
  const control={state:new Int32Array(new SharedArrayBuffer(5*Int32Array.BYTES_PER_ELEMENT)),mode:'success'},workers=new Set(),ActualWorker=workerThreads.Worker
  Object.defineProperty(globalThis,key,{value:control})
  workerThreads.setEnvironmentData(key,control)
  const observed=observeRealConstructor(ActualWorker,worker=>{
    workers.add(worker)
    worker.once('exit',()=>{workers.delete(worker);Atomics.store(control.state,3,1);Atomics.notify(control.state,3)})
  })
  workerThreads.Worker=observed;syncBuiltinESMExports()
  process.prependOnceListener('beforeExit',()=>{
    if(workers.size!==0||workerThreads.Worker!==observed) throw new Error('Native-close fixture still owns an actual Worker')
    workerThreads.Worker=ActualWorker;workerThreads.setEnvironmentData(key,undefined);syncBuiltinESMExports()
  })
} else {
  const control=workerThreads.getEnvironmentData(key)
  if(control===undefined) throw new Error('Native-close preload did not receive its actual instance gate')
  const state=control.state,hooks=[]
  let actual
  const restoreSqlite=observeSqliteDatabases(database=>{
    actual=database
    hooks.push(hookInstanceMethod(database,'close',{before(){
      Atomics.add(state,4,1);Atomics.store(state,0,1);Atomics.notify(state,0)
      while(Atomics.load(state,1)===0) Atomics.wait(state,1,0)
      if(control.mode==='throw'){Atomics.store(state,2,-1);throw new Error('Injected native DatabaseSync.close failure')}
    },after(){Atomics.store(state,2,2)}}))
  })
  // Restore only test descriptors/alias. beforeExit is neither native close nor Worker
  // exit proof; the parent still requires the actual resource ACK and exit independently.
  process.prependOnceListener('beforeExit',()=>{
    for(const hook of [...hooks].reverse()) hook.restore()
    restoreSqlite()
  })
}
