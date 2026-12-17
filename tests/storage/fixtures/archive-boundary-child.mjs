import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input=JSON.parse(process.argv[2]),state=globalThis.__shutterFormalArchiveBoundary
if(state===undefined) throw new Error('Formal archive boundary preload missing')
const release=Promise.withResolvers()
process.on('message',message=>{if(message.kind==='release') release.resolve()})
let guard,store
try {
  guard=await tryAcquireTargetGuard(input.paths,false)
  if(guard===undefined) throw new Error('Formal target guard disappeared')
  const changes=[]
  store=SessionStore.open({guard,meterSignature:'overview-meter',onCommitted:change=>changes.push(change)})
  await store.ready
  const first=store.readArchiveSelection({rawEnd:input.rawEnd,selection:{kind:'search',indexed:[]}})
  const second=store.readArchiveSelection({rawEnd:input.rawEnd,selection:{kind:'fetch',number:3,detail:'minimal'}})
  const settled=[false,false]
  ;[first,second].forEach((actual,index)=>{void actual.then(()=>{settled[index]=true},()=>{settled[index]=true})})
  await Promise.race([(async()=>{
  while(Atomics.load(state,0)===0) {
    const wait=Atomics.waitAsync(state,0,0)
    if(wait.async) await wait.value
  }
  })(),first.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  const caller=new AbortController(),waiting=waitForExecution(first,caller.signal)
  caller.abort(new Error('archive waiter stopped'))
  let cancelled=false
  try {await waiting} catch(cause) {cancelled=cause===caller.signal.reason}
  const closing=store.close();let closed=false
  void closing.then(()=>{closed=true})
  process.send({kind:'entered',cancelled,settled,closed,nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3)})
  await release.promise
  Atomics.store(state,1,1);Atomics.notify(state,1)
  const [search,fetch]=await Promise.all([first,second]),closure=await closing
  await guard.release();guard=undefined
  process.send({kind:'closed',settled,release:closure.release,errors:closure.errors.map(error=>error.message),nativeClosed:Atomics.load(state,2),workerExited:Atomics.load(state,3),notifications:changes.length,
    archived:search.blocks.map(block=>block.blockNumber),hidden:fetch.block.representation,sourceKind:fetch.block.sources.kind})
} catch(cause) {
  process.exitCode=1
  process.send({kind:'failed',message:cause instanceof Error ? cause.stack : String(cause)})
} finally {
  Atomics.store(state,1,1);Atomics.notify(state,1)
  if(store!==undefined) {const closure=await store.close();if(closure.release==='released'&&guard!==undefined) {await guard.release();guard=undefined}}
  else if(guard!==undefined) await guard.release()
  process.disconnect()
}
