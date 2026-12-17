import { DatabaseSync } from 'node:sqlite'
import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalBeforeBoundary,d=input.input.decisionActivityId
if(state===undefined) throw new Error('Formal before boundary preload missing')
const release=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve()})
let guard,store
try {
  guard=await tryAcquireTargetGuard(input.paths,false)
  if(guard===undefined) throw new Error('Formal target guard disappeared')
  const changes=[];let observed=false
  store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted(change){
    if(change.kind==='before-adoption') {
      const db=new DatabaseSync(input.paths.databasePath,{readOnly:true})
      try {
        const actual=db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?').get(d)
        if(actual.beforeAdoptionActivityId!==change.activityId||actual.beforeMeasurementActivityId<=d||actual.beforeAdoptionActivityId<=actual.beforeMeasurementActivityId) throw new Error('Notification preceded actual before facts')
        if(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get().n!==0) throw new Error('Before adoption fabricated receipt')
        observed=true
      } finally {db.close()}
    }
    changes.push(change)
  }})
  await store.ready
  const actual=store.adoptBefore(input.input),pending=store.readPendingApplications({decisionActivityId:d}),settled=[false,false]
  ;[actual,pending].forEach((work,index)=>{void work.then(()=>{settled[index]=true},()=>{settled[index]=true})})
  input.input.source.context.inputTokens=999;input.input.decisionActivityId=999999
  await Promise.race([(async()=>{
  while(Atomics.load(state,0)===0) {
    const wait=Atomics.waitAsync(state,0,0)
    if(wait.async) await wait.value
  }
  })(),actual.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
  caller.abort(new Error('before waiter stopped'))
  let cancelled=false
  try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
  const closing=store.close();let closed=false
  void closing.then(()=>{closed=true})
  process.send({kind:'entered',cancelled,settled,closed,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3)})
  await release.promise
  Atomics.store(state,1,1);Atomics.notify(state,1)
  const [before,view]=await Promise.all([actual,pending]),closure=await closing
  await guard.release();guard=undefined
  process.send({kind:'closed',settled,release:closure.release,errors:closure.errors.map(error=>error.message),nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),notifications:changes.length,
    before,targets:view.applications[0].targets.map(target=>target.choice.blockNumber),inputTokens:view.applications[0].before.measurement.inputTokens,observed})
} catch(cause) {
  process.exitCode=1
  process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(store!==undefined) {const closure=await store.close();if(closure.release==='released'&&guard!==undefined) {await guard.release();guard=undefined}}
  else if(guard!==undefined) await guard.release()
  process.disconnect()
}
