import { readFile } from 'node:fs/promises'
import { openTargetConstruction, prepareTargetConstruction } from '../../../dist/storage/target-construction.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'
const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalConstructionBoundary,release=Promise.withResolvers(),finish=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve();if(message.kind==='finish') finish.resolve()})
async function entered() {while(Atomics.load(state,0)===0) {const wait=Atomics.waitAsync(state,0,0);if(wait.async) await wait.value}}
const observations=()=>({committed:Atomics.load(state,4),nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),materialReleased:Atomics.load(state,5),closeAttempts:Atomics.load(state,6)})
let guard,resource,proved=false
try {
  const material=JSON.parse(await readFile(input.material,'utf8'))
  guard=await tryAcquireTargetGuard(input.paths,true);if(guard===undefined) throw new Error('Construction fixture lost its actual guard')
  if(input.mode==='fail-before-entered') throw new Error('Injected construction child failure before first message')
  const options={guard,meterSignature:'decision-meter'},prepared=prepareTargetConstruction(options,material)
  resource=openTargetConstruction(options,prepared)
  let settled=false,value,error;const actual=resource.result.then(result=>{settled=true;value=result},cause=>{settled=true;error=cause.message})
  if(input.mode==='close'||input.mode==='throw-close') await actual
  const closing=resource.close();let closed=false;void closing.then(()=>{closed=true})
  await entered()
  const controller=new AbortController(),waiter=waitForExecution(resource.result,controller.signal);controller.abort(new Error('construction waiter cancelled'))
  let cancelled=false;try {await waiter}catch(cause){cancelled=cause===controller.signal.reason}
  process.send({kind:'entered',settled,closed,cancelled,...observations()})
  await release.promise;Atomics.store(state,1,1);Atomics.notify(state,1)
  await actual;const closure=await closing
  proved=closure.release==='released';if(proved) {await guard.release();guard=undefined}
  process.send({kind:'closed',settled,value,error,release:closure.release,errors:closure.errors.map(error=>error.message),sameClose:resource.close()===closing,...observations()})
  // A missing native ACK keeps this exact guard until process exit, independently of
  // caller cancellation/result settlement. This is no substitute for Owner retention GC.
  await finish.promise
}catch(cause){
  process.exitCode=1;process.send({kind:'failed',message:cause?.stack??String(cause)})
  if(input.mode==='fail-before-entered') {
    // Failure was reported; real process/guard and pipes remain owned until finish.
    await finish.promise
    await new Promise((resolve,reject)=>process.stdout.write('boundary-stdout:'+('o'.repeat(256*1024))+':done\n',cause=>cause ? reject(cause) : resolve()))
    await new Promise((resolve,reject)=>process.stderr.write('boundary-stderr:'+('e'.repeat(256*1024))+':done\n',cause=>cause ? reject(cause) : resolve()))
  }
}
finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(resource!==undefined) proved=(await resource.close()).release==='released'
  if(guard!==undefined&&proved) await guard.release()
  process.disconnect()
}
