import { DatabaseSync } from 'node:sqlite'
import { setEnvironmentData } from 'node:worker_threads'
import { openSessionFileInspection } from '../../../dist/storage/file-inspection.js'
import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'

const input=JSON.parse(process.argv[2]),state=new Int32Array(new SharedArrayBuffer(5*Int32Array.BYTES_PER_ELEMENT))
setEnvironmentData('__shutterSqliteConstructorProof',{mode:input.mode,buffer:state.buffer})
let guard,store,holder,inspection
try {
  guard=await tryAcquireTargetGuard(input.paths,false)
  if(guard===undefined) throw new Error('Formal proof guard unavailable')
  store=SessionStore.initialize({guard,meterSignature:'native-boundary-meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:1,missPrice:2,outputPrice:3}]}}]})
  await store.ready
  if(Atomics.load(state,0)!==1||Atomics.load(state,4)!==1) throw new Error('Actual SQL Worker constructor boundary was not reached')
  let busy=null
  if(input.mode==='busy') {
    holder=new DatabaseSync(input.paths.databasePath,{readOnly:true})
    holder.exec('BEGIN');holder.prepare('SELECT * FROM session_statistics').get()
    try {await store.acceptSilence({reason:null,referenceTaskStartActivityId:null});throw new Error('Real native COMMIT unexpectedly bypassed its SHARED lock')}
    catch(cause) {if(cause.errcode!==5) throw cause;busy=cause.errcode}
    holder.exec('ROLLBACK');holder.close();holder=undefined
    if((await store.readMaintenanceMode()).mode!=='normal') throw new Error('Failed native COMMIT left a durable instruction')
  }
  const silence=await store.acceptSilence({reason:null,referenceTaskStartActivityId:null})
  if((await store.readMaintenanceMode()).instruction.activityId!==silence.activityId) throw new Error('Actual native instruction did not commit')
  let proof=await store.close()
  if(input.mode==='inspection') {
    inspection=openSessionFileInspection({guard,role:'database',meterSignature:'native-boundary-meter',access:'read-only'})
    if((await inspection.result).kind!=='target') throw new Error('Actual inspection did not read the complete target')
    proof=await inspection.close()
  }
  process.send({kind:'proof',busy,release:proof.release,errors:proof.errors.map(error=>error.message),acquired:Atomics.load(state,0),closeCalls:Atomics.load(state,1),nativeClosed:Atomics.load(state,2),commits:Atomics.load(state,3),nonTarget:Atomics.load(state,4)})
} catch(cause) {process.exitCode=1;process.send({kind:'failed',message:cause instanceof Error?cause.stack:String(cause)})}
finally {
  holder?.close()
  if(store!==undefined) {
    const proof=inspection===undefined ? await store.close() : await inspection.close()
    if(proof.release==='released') {await guard.release();guard=undefined}
  } else if(guard!==undefined) {await guard.release();guard=undefined}
  // Unproven retains this exact guard to process exit. No ACK is manufactured by the fixture.
  setEnvironmentData('__shutterSqliteConstructorProof',undefined)
  process.disconnect()
}
