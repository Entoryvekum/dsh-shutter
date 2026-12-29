import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ForegroundSourceSink } from '../../dist/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../../dist/source/session-source-intake.js'
import { materializeStorageRoot, sessionPaths } from '../../dist/storage/core/paths.js'
import { SessionStore } from '../../dist/storage/session-store.js'
import { installStorageOwner, claimStorageBinding } from '../../dist/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../../dist/storage/core/target-guard.js'

const { logs } = JSON.parse(process.argv[2]), finish = Promise.withResolvers()
process.on('message', value => { if (value.kind === 'finish') finish.resolve() })
async function collect() { for (let round = 0; round < 8; round++) { globalThis.gc(); await setImmediate() } }
let ctx, handle, owner, binding
try {
  assert.equal(typeof globalThis.gc, 'function')
  const entries = [
    ['llm', 'dsh-llm'], ['session', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
    ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'],
    ['executor', 'dsh-tool-registry-native'], ['agent', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(logs, 'blocks') }], ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(logs, 'sessions'), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const configuration = join(logs, 'host.json')
  await writeFile(configuration, JSON.stringify(entries, null, 2))
  const { boot } = await import('@deepseek-ai/dsh-app-boot')
  ctx = await boot('source-entry-memory', configuration)
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
    }
    async *stream() {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ordinary prior answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['entry-memory'], new Adapter())
  handle = await ctx.agents.create({ sessionId: SessionId('entry-memory'), agentOptions: { provider: 'entry-memory', model: 'fixed' } })
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'detached initial source '.repeat(8192) }] }))
  await handle.agent.whenIdle()
  assert.equal(await ctx.sessions.flush(handle.agent.session), true)
  const reader = await ctx.sessionPersistence.open(handle.agent.id, 'read')
  let publicRead
  try { publicRead = await reader.read(0, handle.agent.session.seq) } finally { await reader.close() }
  const paths = sessionPaths(await materializeStorageRoot(join(logs, 'sql')), handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  assert.ok(guard)
  owner = installStorageOwner({ agent: handle.agent, canonicalRoot: paths.canonicalRoot,
    persistenceIdentity: ctx.sessionPersistence.identity, guard })
  const failures = []
  const recordFailure = cause => { failures.push(cause) }
  const noSummary = async () => { throw new Error('No accepted summary in memory fixture') }
  const noReplacement = async () => { throw new Error('No replacement in memory fixture') }
  async function createConsumer() {
    // Public JSONL can lend a frozen memo. Explicitly detach once for this ownership test so
    // backend/live caches cannot retain the transferred user envelope being observed below.
    const read = { eventState: 'detached', events: structuredClone(publicRead.events) }, tail = []
    const entry = { rawEnd: handle.agent.session.seq, read, tail }
    const envelope = read.events.find(event => event.type === 'user/message')
    assert.ok(envelope)
    const weak = { entry: new WeakRef(entry), read: new WeakRef(read), prefix: new WeakRef(read.events),
      tail: new WeakRef(tail), user: new WeakRef(envelope) }
    binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: 'entry-memory-meter' }, {
      routes: [{ provider: 'entry-memory', model: 'fixed', price: { fixedCost: 0,
        tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 0, outputPrice: 0 }] } }], rawEvents: read.events,
    }))
    await binding.prepareResources()
    const sink = new ForegroundSourceSink(handle.agent, binding, recordFailure)
    const intake = new SessionSourceIntake({ agent: handle.agent, binding, sink, persistence: ctx.sessionPersistence, entry,
      loadSummary: noSummary, replacement: noReplacement, onFailure: recordFailure,
    })
    return { intake, weak }
  }
  const state = await createConsumer()
  await collect()
  const collected = Object.fromEntries(Object.entries(state.weak).map(([name, weak]) => [name, weak.deref() === undefined]))
  assert.deepEqual(collected, { entry: true, read: true, prefix: true, tail: true, user: true })
  const source = await state.intake.capture({ provider: 'entry-memory', model: 'fixed' }, [])
  assert.equal(source.rawPrefix.length, handle.agent.session.seq)
  assert.ok(source.rawPrefix.some(event => event.type === 'user/message' && event.data.content.some(part => part.type === 'text' && part.text.length > 100_000)))
  assert.equal((await binding.store.readIdentity()).sessionId, handle.agent.id)
  assert.deepEqual(failures, [])
  process.send({ kind: 'collected', collected, gcRounds: 8, subsequentRead: true, rawEnd: source.rawPrefix.length })
  await finish.promise
  await binding.drain(); await handle.dispose(); await owner.closed; await ctx.fiber.dispose()
  process.disconnect()
} catch (cause) {
  try { await binding?.drain(); await handle?.dispose(); await owner?.closed; await ctx?.fiber.dispose() }
  catch (cleanup) { cause = new AggregateError([cause, cleanup], 'Source entry memory test and cleanup failed', { cause }) }
  process.send?.({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
  process.exitCode = 1
  process.disconnect?.()
}
