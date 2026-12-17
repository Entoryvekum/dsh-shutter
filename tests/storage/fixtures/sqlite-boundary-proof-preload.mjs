import workerThreads from 'node:worker_threads'
import { DatabaseSync as NativeDatabase } from 'node:sqlite'
import { observeSqliteDatabases } from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { hookInstanceMethod } from './real-resource-hooks.mjs'

// The caller owns its real Store/Guard. This scope observes only each actual DB/statement.
if(!workerThreads.isMainThread) {
  const control=workerThreads.getEnvironmentData('__shutterSqliteConstructorProof')
  if(control===undefined) throw new Error('Formal native-constructor proof control absent')
  const state=new Int32Array(control.buffer),hooks=[]
  let actual
  const restoreSqlite=observeSqliteDatabases(database=>{
    actual=database
    Atomics.add(state,0,1)
    if(!(database instanceof NativeDatabase)||database.constructor!==NativeDatabase) throw new Error('Observer did not return the actual native instance')
    hooks.push(hookInstanceMethod(database,'exec',{before([sql]){if(sql==='COMMIT') Atomics.add(state,3,1)}}))
    hooks.push(hookInstanceMethod(database,'close',{before(){
      Atomics.add(state,1,1)
      if(control.mode==='throw-close') throw new Error('Formal actual native close entry fault')
    },after(){Atomics.add(state,2,1)}}))
  })
  const {probeNativeSqlite}=await import('./sqlite-nontarget-probe.mjs'),prior=Atomics.load(state,0)
  if(!probeNativeSqlite()||Atomics.load(state,0)!==prior) throw new Error('Non-target native import was intercepted')
  Atomics.store(state,4,1)
  process.prependOnceListener('beforeExit',()=>{
    for(const hook of [...hooks].reverse()) hook.restore()
    restoreSqlite()
  })
}
