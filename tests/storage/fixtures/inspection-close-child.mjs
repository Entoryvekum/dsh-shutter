import { DatabaseSync } from 'node:sqlite'
import { fstatSync } from 'node:fs'
import { openSessionFileInspection } from '../../../dist/storage/file-inspection.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'
const control=globalThis.__shutterFormalInspectionClose,paths=JSON.parse(process.argv[2]),release=Promise.withResolvers(),finish=Promise.withResolvers()
if(control===undefined) throw new Error('Missing isolated close preload')
control.mode=process.argv[3]
process.on('message',message=>{if(message==='release') release.resolve();if(message==='finish') finish.resolve()})
let guard
try {
  guard=await tryAcquireTargetGuard(paths,true)
  const resource=openSessionFileInspection({guard,role:'database',access:'read-only',meterSignature:'inspection-close-meter'})
  await resource.result
  let settled=false;void resource.closed.then(()=>{settled=true})
  const caller=new AbortController(),waiting=waitForExecution(resource.close(),caller.signal);caller.abort(new Error('only caller left'))
  let cancelled=false;try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
  while(Atomics.load(control.state,0)===0) {const wait=Atomics.waitAsync(control.state,0,0);if(wait.async) await wait.value}
  const writer=new DatabaseSync(paths.databasePath);let writerBlocked=false
  try {writer.exec('BEGIN EXCLUSIVE;ROLLBACK')} catch(cause) {if(cause.errcode!==5) throw cause;writerBlocked=true} finally {writer.close()}
  process.send({kind:'entered',settled,cancelled,writerBlocked,fdHeld:fstatSync(Atomics.load(control.state,6)).isFile(),nativeClosed:Atomics.load(control.state,2),fdClosed:Atomics.load(control.state,3),workerExited:Atomics.load(control.state,4)})
  await release.promise;Atomics.store(control.state,1,1);Atomics.notify(control.state,1)
  const closed=await resource.closed
  process.send({kind:'closed',release:closed.release,errors:closed.errors.map(error=>error.message),nativeClosed:Atomics.load(control.state,2),fdClosed:Atomics.load(control.state,3),workerExited:Atomics.load(control.state,4),nativeCalls:Atomics.load(control.state,5),fdCalls:Atomics.load(control.state,7)})
  await finish.promise
} catch(cause) {process.send({kind:'failed',message:cause.stack});process.exitCode=1}
finally {Atomics.store(control.state,1,1);Atomics.notify(control.state,1);if(guard!==undefined) await guard.release();process.disconnect()}
