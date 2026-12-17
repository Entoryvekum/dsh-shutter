import { DatabaseSync } from 'node:sqlite'
import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { OrderedSession } from '../../../dist/storage/core/ordered-session.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalReceiptBoundary
if(state===undefined) throw new Error('Formal receipt boundary preload missing')
const release=Promise.withResolvers(),releaseClose=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve();if(message.kind==='release-close') releaseClose.resolve()})
async function entered(index) {
  while(Atomics.load(state,index)===0) {
    const wait=Atomics.waitAsync(state,index,0)
    if(wait.async) await wait.value
  }
}
let guard,store
const ordered=new OrderedSession()
try {
  guard=await tryAcquireTargetGuard(input.paths,true)
  if(guard===undefined) throw new Error('Formal receipt guard disappeared')
  const changes=[];let observed=false
  store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted(change){
    if(change.kind!=='replacement-receipt') throw new Error('Receipt fabricated another change kind')
    const db=new DatabaseSync(input.paths.databasePath,{readOnly:true})
    try {
      const completion=db.prepare('SELECT afterMeasurementActivityId FROM compression_completions WHERE activityId=? AND decisionActivityId=?').get(change.activityId,change.decisionActivityId)
      const reading=db.prepare('SELECT inputTokens,dependsOnActivityId,basisActivityId,baselineMeasurementActivityId,controlOverridesJson FROM local_measurements WHERE activityId=?').get(change.afterMeasurementActivityId)
      if(completion?.afterMeasurementActivityId!==change.afterMeasurementActivityId||reading?.inputTokens!==80||reading.dependsOnActivityId!==change.activityId||reading.basisActivityId!==change.activityId||reading.baselineMeasurementActivityId!==change.afterMeasurementActivityId||reading.controlOverridesJson!==null) throw new Error('Receipt publication preceded the exact committed last after')
      if(db.prepare('SELECT 1 FROM pending_applications WHERE decisionActivityId=?').get(change.decisionActivityId)!==undefined) throw new Error('Final receipt left a pending target')
      observed=true
    } finally {db.close()}
    changes.push(change)
  }})
  await store.ready
  const actual=ordered.reserve(()=>input.command,fixed=>{
    const operation=store.acceptReplacement(fixed)
    fixed.after.inputTokens=999;fixed.event.time+=100
    return operation
  }),settled=[false,false]
  void actual.then(()=>{settled[0]=true},()=>{settled[0]=true})
  await Promise.race([entered(0),actual.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  const pending=store.readPendingApplications({decisionActivityId:input.command.decisionActivityId})
  void pending.then(()=>{settled[1]=true},()=>{settled[1]=true})
  const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
  caller.abort(new Error('receipt waiter stopped'))
  let cancelled=false
  try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
  const queueClosed=ordered.close(),closing=store.close();let closed=false
  void closing.then(()=>{closed=true})
  process.send({kind:'entered',cancelled,settled,closed,nativeClosed:Atomics.load(state,4),workerExited:Atomics.load(state,5)})
  await release.promise
  Atomics.store(state,1,1);Atomics.notify(state,1)
  const [accepted,view,queueErrors]=await Promise.all([actual,pending,queueClosed])
  await Promise.race([entered(2),closing.then(()=>{throw new Error('Actual close settled before entering its formal gate')})])
  process.send({kind:'committed',accepted,pending:view.applications.length,queueErrors:queueErrors.length,settled,closed,observed,notifications:changes.length,nativeClosed:Atomics.load(state,4),workerExited:Atomics.load(state,5)})
  await releaseClose.promise
  Atomics.store(state,3,1);Atomics.notify(state,3)
  const proof=await closing
  await guard.release();guard=undefined
  process.send({kind:'closed',release:proof.release,errors:proof.errors.map(cause=>cause.message),nativeClosed:Atomics.load(state,4),workerExited:Atomics.load(state,5),notifications:changes.length})
} catch(cause) {
  process.exitCode=1
  process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  Atomics.store(state,1,1);Atomics.notify(state,1);Atomics.store(state,3,1);Atomics.notify(state,3)
  await ordered.close()
  if(store!==undefined) {const closure=await store.close();if(closure.release==='released'&&guard!==undefined) {await guard.release();guard=undefined}}
  else if(guard!==undefined) await guard.release()
  process.disconnect()
}
