import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalReadBoundary
if(state===undefined) throw new Error('Formal read boundary preload missing')
const release=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve()})
let guard,store
async function main() {
  guard=await tryAcquireTargetGuard(input.paths,false)
  if(guard===undefined) throw new Error('Formal target guard disappeared')
  const changes=[]
  store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)})
  await store.ready
  const overview=store.readOverview(),tasks=store.readSummaryTasks(input.selection),details=store.readCallDetails(input.details)
  for(const actual of [overview,tasks,details]) void actual.catch(()=>undefined)
  const settled=[false,false,false]
  ;[overview,tasks,details].forEach((actual,index)=>{void actual.then(()=>{settled[index]=true},()=>{settled[index]=true})})
  await Promise.race([(async()=>{
  while(Atomics.load(state,0)===0) {
    const wait=Atomics.waitAsync(state,0,0)
    if(wait.async) await wait.value
  }
  })(),overview.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  const caller=new AbortController(),waiting=waitForExecution(overview,caller.signal)
  caller.abort(new Error('read waiter stopped'))
  let cancelled=false
  try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
  const closing=store.close();let closed=false
  void closing.then(()=>{closed=true})
  process.send({kind:'entered',cancelled,settled,closed,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3)})
  await release.promise
  Atomics.store(state,1,1);Atomics.notify(state,1)
  const [view,page,detail]=await Promise.all([overview,tasks,details]),closure=await closing
  await guard.release();guard=undefined
  process.send({kind:'closed',settled,release:closure.release,errors:closure.errors.map(error=>error.message),
    nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),notifications:changes.length,
    overview:{sessionId:view.sessionId,sealedBlocks:view.statistics.sealedBlocks,summarizedBlocks:view.statistics.summarizedBlocks},
    taskStarts:page.items.map(item=>item.startActivityId),callStarts:detail.calls.map(call=>call.startActivityId)})
}
try {await main()} catch(cause) {
  process.exitCode=1
  process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(store!==undefined) {const closure=await store.close();if(closure.release==='released'&&guard!==undefined) {await guard.release();guard=undefined}}
  else if(guard!==undefined) await guard.release()
  process.disconnect()
}
