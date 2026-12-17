import workerThreads from 'node:worker_threads'
import { observeSqliteDatabases } from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { syncBuiltinESMExports } from 'node:module'
import { observeRealConstructor,hookInstanceMethod } from './real-resource-hooks.mjs'
// Isolated formal constructor boundary only. Original URL/options/workerData stay intact;
// environmentData carries the fixture's SAB. No production capability or test flag exists.
const key='__shutterFormalReadBoundary'
if(workerThreads.isMainThread) {
  const state=new Int32Array(new SharedArrayBuffer(4*Int32Array.BYTES_PER_ELEMENT)),workers=new Set(),ActualWorker=workerThreads.Worker
  Object.defineProperty(globalThis,key,{value:state})
  workerThreads.setEnvironmentData(key,state.buffer)
  const observed=observeRealConstructor(ActualWorker,worker=>{
    workers.add(worker) // Register this actual native instance before any observation.
    worker.once('exit',()=>{workers.delete(worker);Atomics.store(state,3,1);Atomics.notify(state,3)})
  })
  workerThreads.Worker=observed;syncBuiltinESMExports()
  process.prependOnceListener('beforeExit',()=>{
    if(workers.size!==0||workerThreads.Worker!==observed) throw new Error('Formal Worker scope ended before its actual instances')
    workerThreads.Worker=ActualWorker;workerThreads.setEnvironmentData(key,undefined);syncBuiltinESMExports()
  })
} else {
  const buffer=workerThreads.getEnvironmentData(key)
  if(buffer===undefined) throw new Error('Actual SQL worker did not receive its formal instance gate')
  const state=new Int32Array(buffer),hooks=[]
  let actual
  const restoreSqlite=observeSqliteDatabases(database=>{
    actual=database // Production retains actual close ownership; this scope only observes it.
    hooks.push(hookInstanceMethod(database,'prepare',{after(statement,[sql]){
      if(sql==='SELECT sealedBlocks,summarizedBlocks,reducedBlocks,minimalBlocks,hiddenBlocks,completedCompressions,compressibleTokens,unpreparedWaitingTokens FROM session_statistics LIMIT 1') hooks.push(hookInstanceMethod(statement,'get',{before(){
          if(Atomics.compareExchange(state,0,0,1)===0) {
            Atomics.notify(state,0)
            while(Atomics.load(state,1)===0) Atomics.wait(state,1,0)
          }
      }}))
    }}))
    hooks.push(hookInstanceMethod(database,'close',{after(){Atomics.add(state,2,1)}}))
  })
  // Restore only test descriptors/alias. beforeExit is neither native close nor Worker
  // exit proof; the parent still requires the actual resource ACK and exit independently.
  process.prependOnceListener('beforeExit',()=>{
    for(const hook of [...hooks].reverse()) hook.restore()
    restoreSqlite()
  })
}
