import { openReconstructionSource } from '../../../dist/storage/reconstruction/reconstruction-source.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalSourceBoundary,probe=globalThis.__shutterFormalReadonlyProbe
if(state===undefined||probe===undefined) throw new Error('Formal source boundary probes are missing')
const closeControl=globalThis.__shutterFormalNativeCloseBoundary,release=Promise.withResolvers(),finish=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve();if(message.kind==='finish') finish.resolve()})
async function entered(gate,index) {
  while(Atomics.load(gate,index)===0) {const wait=Atomics.waitAsync(gate,index,0);if(wait.async) await wait.value}
}
let guard,source,proved=false
try {
  guard=await tryAcquireTargetGuard(input.paths,true)
  if(guard===undefined) throw new Error('Formal source guard disappeared')
  // The preload copies this fixture environmentData at construction. Production
  // workerData and its fixed role remain unchanged. Mutating the main-thread control after open cannot change it.
  if(closeControl!==undefined) closeControl.mode=input.mode==='throw-close' ? 'throw' : 'success'
  source=openReconstructionSource({guard,role:input.role,meterSignature:input.meterSignature});await source.ready
  const boundary=input.mode==='raw-refs' ? undefined : await source.captureReconstructionSource({rawEnd:input.rawEnd})
  if(input.mode==='read'||input.mode==='raw-refs') {
    const actual=input.mode==='raw-refs' ? source.readRawRefs({fromSeq:0,toSeq:input.rawEnd}) : source.readReconstructionSourceBatch({kind:'prefix',boundary,afterActivityId:0,limit:1})
    const queued=input.mode==='raw-refs' ? source.readRawRefs({fromSeq:0,toSeq:0}) : source.readReconstructionSourceBatch({kind:'initialization-root',boundary}),settled=[false,false]
    ;[actual,queued].forEach((work,index)=>{void work.then(()=>{settled[index]=true},()=>{settled[index]=true})})
    await Promise.race([entered(state,0),actual.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
    const caller=new AbortController(),waiter=waitForExecution(actual,caller.signal);caller.abort(new Error('source waiter stopped'))
    let cancelled=false;try {await waiter} catch(cause) {cancelled=cause===caller.signal.reason}
    const closing=source.close();let closed=false;void closing.then(()=>{closed=true})
    process.send({kind:'entered',settled,cancelled,closed,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),readonly:Atomics.load(probe,0)})
    await release.promise;Atomics.store(state,1,1);Atomics.notify(state,1)
    const [page,root]=await Promise.all([actual,queued]),closure=await closing
    proved=closure.release==='released';if(proved) {await guard.release();guard=undefined}
    process.send({kind:'closed',release:closure.release,errors:closure.errors.map(cause=>cause.message),settled,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),readonly:Atomics.load(probe,0),mutationExec:Atomics.load(probe,2),
      ...(input.mode==='raw-refs' ? {count:page.length,empty:root.length} : {count:page.facts.length,root:root.root.enrollment.activityId})})
  } else {
    let workError
    if(input.mode==='crash') {
      try {await source.readReconstructionSourceBatch({kind:'prefix',boundary,afterActivityId:0,limit:1})} catch(cause) {workError=cause.message}
    }
    const closing=source.close();let closed=false;void closing.then(()=>{closed=true})
    if(input.mode!=='crash') {
      await Promise.race([entered(closeControl.state,0),closing.then(()=>{throw new Error('Actual close settled before entering its formal gate')})])
      process.send({kind:'entered',closed,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),readonly:Atomics.load(probe,0)})
      await release.promise;Atomics.store(closeControl.state,1,1);Atomics.notify(closeControl.state,1)
    }
    const closure=await closing
    proved=closure.release==='released';if(proved) {await guard.release();guard=undefined}
    process.send({kind:'closed',release:closure.release,errors:closure.errors.map(cause=>cause.message),nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),readonly:Atomics.load(probe,0),mutationExec:Atomics.load(probe,2),workError})
  }
  // Unproven keeps the exact guard strong and owned until this process naturally exits.
  // This fixture does not substitute for the separate Owner fault-retention/GC matrix.
  await finish.promise
} catch(cause) {
  process.exitCode=1;process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(closeControl!==undefined) {Atomics.store(closeControl.state,1,1);Atomics.notify(closeControl.state,1)}
  if(source!==undefined) {const closure=await source.close();proved=closure.release==='released'}
  if(guard!==undefined&&proved) await guard.release()
  process.disconnect()
}
