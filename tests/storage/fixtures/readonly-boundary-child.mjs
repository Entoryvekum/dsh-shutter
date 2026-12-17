import { SessionReadStore } from '../../../dist/storage/session-read-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),probe=globalThis.__shutterFormalReadonlyProbe
const read=globalThis.__shutterFormalReadBoundary,native=globalThis.__shutterFormalNativeCloseBoundary
if(probe===undefined) throw new Error('Readonly probe preload missing')
const release=Promise.withResolvers(),finish=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve();if(message.kind==='finish') finish.resolve()})
let guard,store,proven=false
async function changed(state,index) {
  while(Atomics.load(state,index)===0) {const wait=Atomics.waitAsync(state,index,0);if(wait.async) await wait.value}
}
async function main() {
  guard=await tryAcquireTargetGuard(input.paths,true)
  if(guard===undefined) throw new Error('Expected the already existing guard')
  if(native!==undefined) native.mode=input.mode==='throw-close' ? 'throw' : 'success'
  store=SessionReadStore.open({guard,meterSignature:'overview-meter'})
  await store.ready
  if(input.mode==='crash') {
    let failure
    try {await store.readOverview()} catch(cause) {failure=cause.message}
    const closure=await store.closed
    process.send({kind:'closed',failure,release:closure.release,errors:closure.errors.map(cause=>cause.message),readonly:Atomics.load(probe,0),workerExited:Atomics.load(probe,1)})
    // No DB-close acknowledgement: keep the real resource/guard strongly owned until this
    // formal process ends, rather than inferring native release from worker exit.
    await finish.promise;return
  }
  if(input.mode==='read') {
    const actual=store.readOverview(),queued=store.readIdentity();void actual.catch(()=>undefined);void queued.catch(()=>undefined)
    const settled=[false,false];void actual.then(()=>{settled[0]=true},()=>{settled[0]=true});void queued.then(()=>{settled[1]=true},()=>{settled[1]=true})
    await changed(read,0)
    const caller=new AbortController(),waiting=waitForExecution(actual,caller.signal)
    caller.abort(new Error('only readonly waiter stopped'));let cancelled=false
    try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
    let closed=false;const closing=store.close();void closing.then(()=>{closed=true})
    process.send({kind:'entered',settled,closed,cancelled,nativeClosed:Atomics.load(read,2),workerExited:Atomics.load(read,3),readonly:Atomics.load(probe,0)})
    await release.promise;Atomics.store(read,1,1);Atomics.notify(read,1)
    const overview=await actual,identity=await queued,closure=await closing
    proven=closure.release==='released';if(proven) {await guard.release();guard=undefined}
    process.send({kind:'closed',release:closure.release,errors:closure.errors.map(cause=>cause.message),nativeClosed:Atomics.load(read,2),workerExited:Atomics.load(read,3),
      readonly:Atomics.load(probe,0),mutationExec:Atomics.load(probe,2),settled,identity:identity.sessionId,overview:{sealed:overview.statistics.sealedBlocks,groups:overview.local.groups.length}})
    await finish.promise;return
  }
  let settled=false;const closing=store.close();void closing.then(()=>{settled=true})
  await changed(native.state,0)
  process.send({kind:'entered',settled,nativeCompleted:Atomics.load(native.state,2),workerExited:Atomics.load(native.state,3),readonly:Atomics.load(probe,0)})
  await release.promise;Atomics.store(native.state,1,1);Atomics.notify(native.state,1)
  const closure=await closing
  proven=closure.release==='released';if(proven) {await guard.release();guard=undefined}
  process.send({kind:'closed',release:closure.release,errors:closure.errors.map(cause=>cause.message),nativeCompleted:Atomics.load(native.state,2),workerExited:Atomics.load(native.state,3),readonly:Atomics.load(probe,0)})
  await finish.promise
}
try {await main()} catch(cause) {
  process.exitCode=1;process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  if(read!==undefined) {Atomics.store(read,1,1);Atomics.notify(read,1)}
  if(native!==undefined) {Atomics.store(native.state,1,1);Atomics.notify(native.state,1)}
  if(store!==undefined) {const closed=await store.close();if(closed.release==='released') proven=true}
  if(guard!==undefined&&proven) await guard.release()
  process.disconnect()
}
