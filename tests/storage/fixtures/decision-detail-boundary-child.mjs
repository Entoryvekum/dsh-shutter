import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterDecisionDetailBoundary,release=Promise.withResolvers(),finish=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve();if(message.kind==='finish') finish.resolve()})
let guard,store,proved=false
try {
  guard=await tryAcquireTargetGuard(input.paths,false);if(guard===undefined) throw new Error('Formal decision details target disappeared')
  const changes=[];store=SessionStore.open({guard,meterSignature:'decision-meter',onCommitted:change=>changes.push(change)});await store.ready
  const selector={kind:'decision-task',taskStartActivityId:input.task},actual=store.readCallDetails(selector),queued=store.readIdentity(),settled=[false,false]
  selector.taskStartActivityId=999999
  ;[actual,queued].forEach((work,index)=>{void work.then(()=>{settled[index]=true},()=>{settled[index]=true})})
  await Promise.race([(async()=>{
  while(Atomics.load(state,0)===0) {const wait=Atomics.waitAsync(state,0,0);if(wait.async) await wait.value}
  })(),actual.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal);caller.abort(new Error('Only detail waiter stopped'))
  let cancelled=false;try {await waiting}catch(cause){cancelled=cause===caller.signal.reason}
  const closing=store.close();let closed=false;void closing.then(()=>{closed=true})
  process.send({kind:'entered',cancelled,closed,settled,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3)})
  await release.promise;Atomics.store(state,1,1);Atomics.notify(state,1)
  const [detail,identity]=await Promise.all([actual,queued]),closure=await closing
  proved=closure.release==='released';if(proved) {await guard.release();guard=undefined}
  process.send({kind:'closed',release:closure.release,errors:closure.errors.map(cause=>cause.message),settled,notifications:changes.length,
    nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),task:detail.task.source.startActivityId,decision:detail.decision.activityId,
    frozen:Object.isFrozen(detail.decision.choices),sessionId:identity.sessionId})
  await finish.promise
} catch(cause) {process.exitCode=1;process.send({kind:'failed',message:cause?.stack??String(cause)})}
finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(store!==undefined) proved=(await store.close()).release==='released'
  if(guard!==undefined&&proved) await guard.release()
  process.disconnect()
}
