import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { registerHooks } from 'node:module'
import { observeResponseSnapshots } from './response-accumulator-alias.mjs'
import { readActualForegroundResponse } from '../../dist/call/foreground-response.js'
import { SESSION_SCHEMA_SQL } from '../../dist/storage/core/schema.js'
import { SessionStore } from '../../dist/storage/session-store.js'
import { materializeStorageRoot, sessionPaths } from '../../dist/storage/core/paths.js'
import { installStorageOwner, claimStorageBinding } from '../../dist/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../../dist/storage/core/target-guard.js'

const input = JSON.parse(process.argv[2]), accept = Promise.withResolvers(), finish = Promise.withResolvers()
process.on('message', value => { if (value.kind === 'accept') accept.resolve(); if (value.kind === 'finish') finish.resolve() })
async function collect() { for (let i = 0; i < 8; i++) { globalThis.gc(); await setImmediate() } }

let ctx,handle,owner,binding,source,restoreSnapshots,resolver
const fixtureFailures=[],sourceFailures=[],snapshots=[]
let sqlClosure,ownerClosure,injectedFailure
try {
  assert.equal(typeof globalThis.gc, 'function')
  const entries = [
    ['llm', 'dsh-llm'], ['session', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
    ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'],
    ['executor', 'dsh-tool-registry-native'], ['agent', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(input.logs, 'blocks') }], ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.logs, 'sessions'), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const config = join(input.logs, 'host.json')
  await writeFile(config, JSON.stringify(entries, null, 2))
  const alias=new URL('./response-accumulator-alias.mjs',import.meta.url).href
  const parents=new Set([new URL('../../dist/source/foreground-source-owner.js',import.meta.url).href,import.meta.resolve('@deepseek-ai/dsh-agent-loop')])
  let creatingSource=false,sourceResponse,loopResponse
  const snapshotOrigins=[]
  restoreSnapshots=observeResponseSnapshots(instance=>{
    const origin=instance===loopResponse?.deref()?'sdk-loop':instance===sourceResponse?.deref()?'source':undefined
    assert.ok(origin,'Snapshot must belong to an actual identified constructor')
    snapshotOrigins.push(origin);snapshots.push(new WeakRef(instance))
  },instance=>{
    if(creatingSource){assert.equal(sourceResponse,undefined);sourceResponse=new WeakRef(instance)}
    else {assert.equal(loopResponse,undefined);loopResponse=new WeakRef(instance)}
  })
  resolver=registerHooks({resolve(specifier,context,next){
    if(specifier==='@deepseek-ai/dsh-llm'&&parents.has(context.parentURL)) return {url:alias,shortCircuit:true}
    return next(specifier,context)
  }})
  const {ForegroundSourceOwner,ForegroundSourceSink}=await import('../../dist/source/foreground-source-owner.js')
  const { boot } = await import('@deepseek-ai/dsh-app-boot')
  ctx = await boot('source-memory-formal', config)
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
    }
    async *stream() {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'necessary current response '.repeat(4096) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['source-memory'], new Adapter())
  handle = await ctx.agents.create({ sessionId: SessionId('source-memory'), agentOptions: { provider: 'source-memory', model: 'fixed' } })
  const paths = sessionPaths(await materializeStorageRoot(join(input.logs, 'sql')), handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  const database = new DatabaseSync(paths.databasePath)
  try {
    database.exec(SESSION_SCHEMA_SQL)
    database.prepare('INSERT INTO session_metadata VALUES (?,?,NULL)').run(handle.agent.id, 'fixture-meter')
  } finally { database.close() }
  owner = installStorageOwner({ agent: handle.agent, canonicalRoot: paths.canonicalRoot,
    persistenceIdentity: ctx.sessionPersistence.identity, guard })
  binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
  await binding.prepareResources()
  const sink = new ForegroundSourceSink(handle.agent, binding, cause => { sourceFailures.push(cause) })
  const append = handle.agent.session.append.bind(handle.agent.session)
  handle.agent.session.append = (type, ...args) => {
    if (type === 'assistant/message' || type === 'assistant/attempt') throw new Error('Formal actual append rejection')
    return append(type, ...args)
  }
  let position, buffer, header, restoredCount = 0
  const accepting = Promise.withResolvers()
  ctx.on('session/event', (session, event) => {
    if (session !== handle.agent.session) return
    if (event.type === 'step/start') position = event.data
    if (event.type === 'request/header') header = event
  })
  ctx.on('llm/stream', (request, next) => {
    if (request.sessionId !== handle.agent.id) return next()
    creatingSource=true
    try {source = new ForegroundSourceOwner({ agent: handle.agent, binding, sink, request, position, next, commands: {
      hasToolCall: () => false,
      start: async () => ({ call: { startActivityId: 2, routeId: 1, originalPriceActivityId: 1 }, inputTokens: 11 }),
      settle: async () => {}, // Controlled Source retention probe; no independent bill producer.
      captureStartFailure: () => {
        assert.ok(header)
        return async cause => { throw cause } // This probe has no proven rollback and cannot invent unassociated acceptance.
      },
      finish: async value => {
        assert.equal(value.end.kind, 'abandoned')
        restoredCount = readActualForegroundResponse(null, value.end.terminal).chunks.length
        buffer = snapshots.at(-1)
        assert.equal(snapshots.length, 2) // SDK compact snapshot first, actual source snapshot second.
        assert.deepEqual(snapshotOrigins,['sdk-loop','source'])
        assert.notEqual(snapshots[0].deref(), buffer.deref())
        accepting.resolve()
        await accept.promise
        return { endActivityId: 3, raw: null }
      },
    } })} catch(cause){accepting.reject(cause);throw cause} finally {creatingSource=false}
    void source.actual.catch(cause=>accepting.reject(cause))
    return source.stream
  })
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'observe real abandon' }] }))
  await accepting.promise
  // The terminal snapshots have returned and Finish is waiting for acceptance. Drop
  // every instrumentation-owned strong instance/closure BEFORE the original GC oracle.
  restoreSnapshots();restoreSnapshots=undefined;resolver.deregister();resolver=undefined
  assert.equal(snapshots.length,2)
  await collect()
  assert.ok(buffer.deref())
  process.send({ kind: 'before-accept', alive: true, restoredCount, gcRounds: 8 })
  if(input.failAfterBeforeAccept===true){injectedFailure=new Error('Controlled source memory fixture failure after before-accept');throw injectedFailure}
  await accept.promise
  await source.actual
  assert.deepEqual(sourceFailures, [])
  await handle.agent.whenIdle()
  await collect()
  assert.equal(buffer.deref(), undefined)
  assert.equal(source.readReference().startActivityId, 2) // The live object/input remains deliberately reachable.
  process.send({ kind: 'after-accept', collected: true, restoredCount, sourceStillReferenced: true, gcRounds: 8 })
  await finish.promise
 } catch (cause) {fixtureFailures.push(cause)} finally {
  accept.resolve();finish.resolve()
  try {restoreSnapshots?.()} catch(cause){fixtureFailures.push(cause)}
  restoreSnapshots=undefined
  try {resolver?.deregister()} catch(cause){fixtureFailures.push(cause)}
  resolver=undefined
  if(source!==undefined) {try {await source.actual}catch(cause){if(!fixtureFailures.some(value=>Object.is(value,cause)))fixtureFailures.push(cause)}}
  if(binding!==undefined) {
    try {const proof=await binding.drain();sqlClosure=proof;if(proof.release!=='released')throw new Error('Memory fixture SQL release is unproven');fixtureFailures.push(...proof.errors.filter(cause=>!fixtureFailures.some(value=>Object.is(value,cause))))}
    catch(cause){fixtureFailures.push(cause)}
  }
  for(const actual of [handle===undefined?undefined:()=>handle.dispose(),ctx===undefined?undefined:()=>ctx.fiber.dispose()]) {
    if(actual!==undefined) {try {await actual()}catch(cause){fixtureFailures.push(cause)}}
  }
  if(owner!==undefined) {
    try {const proof=await owner.closed;ownerClosure=proof;if(proof.release!=='released')throw new Error('Memory fixture Owner release is unproven');fixtureFailures.push(...proof.errors.filter(cause=>!fixtureFailures.some(value=>Object.is(value,cause))))}
    catch(cause){fixtureFailures.push(cause)}
  }
  // After actual cleanup, preserve Source reports too, without duplicating the same
  // cause already retained by an assertion, source.actual, or a release proof.
  const failures=[...fixtureFailures]
  for(const cause of sourceFailures)if(!failures.some(value=>Object.is(value,cause)))failures.push(cause)
  if(input.failAfterBeforeAccept===true) {
    try {assert.ok(injectedFailure);assert.equal(failures.length,1);assert.equal(failures[0],injectedFailure)}catch(cause){failures.push(cause)}
  }
  if(failures.length) {
    const cause=failures.length===1?failures[0]:new AggregateError(failures,'Source memory assertion and actual cleanup failed',{cause:failures[0]})
    process.send?.({kind:'failed',message:cause instanceof Error?cause.stack:String(cause),
      causes:failures.map(value=>value instanceof Error?{name:value.name,message:value.message}:{type:typeof value,value:String(value)}),
      cleanup:{sql:sqlClosure===undefined?null:{release:sqlClosure.release,errors:sqlClosure.errors.map(value=>String(value))},
        owner:ownerClosure===undefined?null:{release:ownerClosure.release,errors:ownerClosure.errors.map(value=>String(value))}}})
    process.exitCode=1
  }
  process.disconnect?.()
}
