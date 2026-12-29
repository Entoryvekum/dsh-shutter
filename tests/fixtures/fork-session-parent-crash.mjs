import { nativeArtifacts } from './native-artifacts.mjs'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { observeSqlWorkers } from './loader-sql-worker.mjs'
import { hookInstanceMethod } from '../storage/fixtures/real-resource-hooks.mjs'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { readStorageRoot, sessionPaths } from '../../dist/storage/core/paths.js'
import { canonicalJsonHash } from '../../dist/storage/core/canonical-json.js'

const input = JSON.parse(process.argv[2]), permit = Promise.withResolvers(), entered = Promise.withResolvers()
process.on('message', message => { if (message.kind === 'release' || message.kind === 'finish') permit.resolve() })
const price = { fixedCost: 1_000_000, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 }] }
const entries = [
  ['llm', 'dsh-llm'], ['session', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
  ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'], ['executor', 'dsh-tool-registry-native'],
  ['agents', 'dsh-agent'], ['storage', 'dsh-storage'], ['json', 'dsh-storage-json', { root: join(input.root, 'storage') }],
  ['domain', 'dsh-storage-domain', { backend: 'json' }],
  ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.root, 'sessions'), compression: 'none' }],
  ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
].map(([id, name, config]) => ({ id, name: import.meta.resolve('@deepseek-ai/' + name), ...(config === undefined ? {} : { config }) }))
entries.push({ id: 'shutter', name: new URL('../../dist/index.js', import.meta.url).href, config: {
  ui: false, rolloverPrices: { models: { fixed: price } },
  search: nativeArtifacts.search,
  meter: nativeArtifacts.meter,
} }, { id: 'loop', name: import.meta.resolve('@deepseek-ai/dsh-agent-loop') })
const configuration = join(input.logs, 'parent-host.json')
await writeFile(configuration, JSON.stringify({ node: process.version, execPath: process.execPath, argv: process.argv, entries }, null, 2))
const bootPath = join(input.logs, 'parent-cordis.json'); await writeFile(bootPath, JSON.stringify(entries))
let ctx,handle,suspended,restoreWorkers,resolver,owner
let armed=false
const hooks=[],workers=new Set(),failures=[],workerProofs=[]
let ownerClosure,injectedFailure
try {
  const alias=new URL('./loader-sql-worker.mjs',import.meta.url).href
  const reader=new URL('../../dist/storage/session-reader.js',import.meta.url).href
  restoreWorkers=observeSqlWorkers((worker,[url,options])=>{
    if(String(url)!==new URL('../../dist/storage/worker.js',import.meta.url).href
      ||options?.workerData?.role!=='read-write'||options.workerData.paths.sessionId!==input.sourceId
      ||options.workerData.paths.canonicalRoot!==join(input.root,'storage')) return
    workers.add(worker) // Register the actual selected instance before installing its method gate.
    const proof={closed:null,exit:null};workerProofs.push(proof)
    worker.on('message',message=>{if(message.kind==='database-closed')proof.closed=message})
    worker.once('exit',code=>{workers.delete(worker);proof.exit=code})
    hooks.push(hookInstanceMethod(worker,'postMessage',{workerMessages:{beforeSend(message){
      if(!armed||suspended!==undefined||message.kind!=='seal-block') return
      // The fixed real command and every later command keep this Worker's FIFO order.
      suspended=(async()=>{
        assert.equal(message.input.blockNumber, 1)
        const end = message.input.endEvent, root = await readStorageRoot(join(input.root, 'storage'))
        assert.ok(root)
        const paths = sessionPaths(root, input.sourceId), reader = await ctx.sessionPersistence.open(input.sourceId, 'read')
        let body
        try { body = await reader.read(0) } finally { await reader.close() }
        assert.equal(body.events.length, end.seq + 1)
        assert.deepEqual(body.events.at(-1), end)
        assert.ok(checkpoints.some(point => point.sessionId === input.sourceId && point.rawEnd >= end.seq + 1))
        const database = new DatabaseSync(paths.databasePath, { readOnly: true })
        let block, raw, coverage
        try {
          block = database.prepare('SELECT * FROM blocks WHERE number=1').get()
          raw = database.prepare('SELECT * FROM raw_events WHERE seq=?').get(end.seq)
          coverage = database.prepare('SELECT COUNT(*) n,MIN(seq) first,MAX(seq) last FROM raw_events').get()
        } finally { database.close() }
        assert.equal(block.endTagSeq, end.seq); assert.equal(block.sealActivityId, null)
        assert.equal(raw.eventHash, canonicalJsonHash(end).hash)
        assert.equal(coverage.n, body.events.length); assert.equal(coverage.first, 0); assert.equal(coverage.last, end.seq)
        const selected = body.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
        assert.ok(selected)
        const proof = { kind: 'seal-held', sourceId: input.sourceId, paths, bodySeq: selected.seq, endSeq: end.seq,
          rawEnd: body.events.length, publicCloseFulfilled: true, checkpoints, block, raw, coverage,
          header: reader.header, events: body.events }
        await writeFile(join(input.logs, 'durable-unsealed-source.json'), JSON.stringify(proof, null, 2))
        if(input.failAfterDurableProof===true){injectedFailure=new Error('Controlled fork fixture failure after durable proof');throw injectedFailure}
        process.send({ ...proof, events: undefined })
        await permit.promise
      })()
      void suspended.catch(()=>undefined) // The main body and hook join retain the original A.
      entered.resolve()
      return suspended
    }}}))
  })
  resolver=registerHooks({resolve(specifier,context,next){
    if(specifier==='node:worker_threads'&&context.parentURL===reader) return {url:alias,shortCircuit:true}
    return next(specifier,context)
  }})
  ctx = await (await import('@deepseek-ai/dsh-app-boot')).boot('fork-missing-seal-parent', bootPath, undefined, ctx => {
    ctx.set('dshHomePath', (...parts) => parts[0] === 'shutter'
      ? join(input.root, 'storage', ...parts.slice(1)) : join(input.root, 'home', ...parts))
  })
  class ParentAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
    }
    async *stream() {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Actual durable parent response before its missing seal' } }
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['fork-public'], new ParentAdapter())
  const checkpoints = [], flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => {
    const cut = session.seq, result = await flush(session)
    if (result) checkpoints.push({ sessionId: session.id, rawEnd: cut })
    return result
  }
  handle = await ctx.agents.create({ sessionId: SessionId(input.sourceId), agentOptions: { provider: 'fork-public', model: 'fixed' } })
  const user = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  handle.agent.followup(user('ACTUAL OPEN ORIGINAL BEFORE THE MISSING SEAL '.repeat(1500)))
  await handle.agent.whenIdle()
  assert.equal((await ctx.shutter.readOverview(handle.agent.id)).statistics.sealedBlocks, 0)
  const {findStorageOwnerForAgent}=await import('../../dist/storage/core/owner.js')
  owner=findStorageOwnerForAgent(handle.agent);assert.ok(owner)
  armed=true
  assert.equal(workers.size,1) // The gate must observe this exact source's one live RW worker.
  handle.agent.followup(user('The second actual request reaches the first legal seal boundary'))
  const idle = handle.agent.whenIdle()
  await Promise.race([entered.promise, idle.then(() => { throw new Error('Actual parent request exited before issuing its seal command') })])
  await suspended
  await idle
} catch(cause) {failures.push(cause)} finally {
  // Intentional SIGKILL is the success operation under test. Normal/error cleanup
  // releases the exact send, then joins actual SDK/Owner/SQL before restoring test scope.
  armed=false
  let disposing
  if(handle!==undefined) {try {disposing=handle.dispose();void disposing.catch(()=>undefined)}catch(cause){failures.push(cause)}}
  permit.resolve()
  if(suspended!==undefined) {try {await suspended}catch(cause){if(!failures.some(value=>Object.is(value,cause)))failures.push(cause)}}
  for(const hook of hooks) {try {await hook.join()}catch(cause){if(!failures.some(value=>Object.is(value,cause)))failures.push(cause)}}
  const results=await Promise.allSettled([...(disposing===undefined?[]:[disposing]),...(ctx===undefined?[]:[ctx.fiber.dispose()])])
  for(const result of results)if(result.status==='rejected'&&!failures.some(value=>Object.is(value,result.reason)))failures.push(result.reason)
  if(owner!==undefined) {
    try {const proof=await owner.closed;ownerClosure=proof;if(proof.release!=='released')throw new Error('Crash fixture cleanup has no actual Owner release proof');failures.push(...proof.errors.filter(cause=>!failures.some(value=>Object.is(value,cause))))}
    catch(cause){failures.push(cause)}
  }
  for(const hook of [...hooks].reverse()) {try {hook.restore()}catch(cause){failures.push(cause)}}
  hooks.length=0
  try {restoreWorkers?.()}catch(cause){failures.push(cause)}
  restoreWorkers=undefined
  try {resolver?.deregister()}catch(cause){failures.push(cause)}
  resolver=undefined
  if(input.failAfterDurableProof===true) {
    try {
      assert.ok(injectedFailure);assert.equal(owner.signal.aborted,true)
      assert.equal(failures.length,2);assert.equal(failures[0],injectedFailure)
      assert.equal(failures[1].message,'Shutter Session occurrence is detaching')
      assert.equal(ownerClosure.errors.length,1);assert.equal(ownerClosure.errors[0],failures[1])
    } catch(cause){failures.push(cause)}
  }
  if(failures.length) {
    const cause=failures.length===1?failures[0]:new AggregateError(failures,'Fork parent assertion and actual cleanup failed',{cause:failures[0]})
    process.send({kind:'failed',message:cause instanceof Error?cause.stack:String(cause),
      causes:failures.map(value=>value instanceof Error?{name:value.name,message:value.message}:{type:typeof value,value:String(value)}),
      cleanup:{workers:workerProofs,owner:ownerClosure===undefined?null:{release:ownerClosure.release,errors:ownerClosure.errors.map(value=>String(value))}}});process.exitCode=1
  }
  process.disconnect()
}
