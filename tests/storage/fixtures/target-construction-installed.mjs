import assert from 'node:assert/strict'
import { mkdtemp,readFile,rm } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import workerThreads from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
const [host,material]=process.argv.slice(2),base=resolve(host,'node_modules/dsh-shutter/dist/storage')
// These modules and their actual sibling worker all reside in the unpacked npm artifact.
assert.equal(dirname(new URL('./worker.js',pathToFileURL(join(base,'target-construction.js'))).pathname),base)
const ActualWorker=workerThreads.Worker,workerURLs=[],messages=[]
workerThreads.Worker=class extends ActualWorker {
  constructor(url,options) {super(url,options);workerURLs.push(url.pathname);this.on('message',message=>messages.push(message.kind))}
}
syncBuiltinESMExports()
const {openTargetConstruction,prepareTargetConstruction}=await import(pathToFileURL(join(base,'target-construction.js')).href)
const {SessionReadStore}=await import(pathToFileURL(join(base,'session-read-store.js')).href)
const {openReconstructionSource}=await import(pathToFileURL(join(base,'reconstruction/reconstruction-source.js')).href)
const {tryAcquireTargetGuard}=await import(pathToFileURL(join(base,'core/target-guard.js')).href)
const {materializeStorageRoot,sessionPaths}=await import(pathToFileURL(join(base,'core/paths.js')).href)
const input=JSON.parse(await readFile(material,'utf8')),directory=await mkdtemp(join(host,'target-'))
let guard,construction,reader,source,report,primary,failed=false
try {
  const paths=sessionPaths(await materializeStorageRoot(directory),'packed-target-'+process.versions.node)
  guard=await tryAcquireTargetGuard(paths,false)
  const options={guard,meterSignature:input.boundary.source.meterSignature},prepared=prepareTargetConstruction(options,input)
  construction=openTargetConstruction(options,prepared)
  assert.equal('ready' in construction,false);assert.equal('readIdentity' in construction,false)
  const target=await construction.result
  assert.equal(target.rawEnd,input.boundary.C);assert.deepEqual(target.sourceBoundary,input.boundary)
  assert.equal(target.identity.parentSessionId,input.boundary.source.sessionId)
  assert.deepEqual(await construction.close(),{release:'released',errors:[]})
  reader=SessionReadStore.open({guard,meterSignature:input.boundary.source.meterSignature})
  assert.deepEqual(await reader.ready,target.identity)
  assert.equal((await reader.readRawRefs({fromSeq:0,toSeq:target.rawEnd})).length,target.rawEnd)
  assert.deepEqual(await reader.close(),{release:'released',errors:[]})
  source=openReconstructionSource({guard,meterSignature:input.boundary.source.meterSignature,role:'database'})
  assert.deepEqual(await source.ready,target.identity)
  assert.equal((await source.captureReconstructionSource({rawEnd:target.rawEnd})).S,target.basisActivityId)
  assert.equal((await source.readRawRefs({fromSeq:0,toSeq:target.rawEnd})).length,target.rawEnd)
  assert.deepEqual(await source.close(),{release:'released',errors:[]})
  assert.deepEqual(workerURLs,[join(base,'worker.js'),join(base,'worker.js'),join(base,'worker.js')]);assert.equal(messages[0],'constructed')
  assert.equal(messages.filter(kind=>kind==='database-closed').length,3)
  report={node:process.version,installedBase:base,workerURLs,rawEnd:target.rawEnd,basis:target.basisActivityId,release:'released',reopened:true,sourceRead:true}
}catch(cause) {failed=true;primary=cause}
finally {
  const closures=await Promise.allSettled([source,reader,construction].filter(Boolean).map(async resource=>resource.close())),diagnostics=[]
  let released=true
  for(const result of closures) {
    if(result.status==='rejected') {released=false;diagnostics.push(result.reason)}
    else {if(result.value.release!=='released') released=false;diagnostics.push(...result.value.errors)}
  }
  if(released) {
    try {if(guard) await guard.release();await rm(directory,{recursive:true,force:true})}
    catch(cause) {diagnostics.push(cause)}
  }else diagnostics.push(new Error('Installed probe retains unproven resources, guard and target until actual process exit'))
  // These top-level references keep the exact unproven resources/guard until this
  // one-shot process naturally exits. There is no timer, retry, new keepalive or release.
  if(failed) {if(diagnostics.length) console.error('Secondary installed probe cleanup diagnostics',diagnostics);throw primary}
  if(diagnostics.length) throw new AggregateError(diagnostics,'Installed probe cleanup failed')
}
process.stdout.write(JSON.stringify(report))
