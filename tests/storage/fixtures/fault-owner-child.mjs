import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { installStorageOwner, claimStorageBinding } from '../../../dist/storage/core/owner.js'
import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'

const input = JSON.parse(process.argv[2])
const gcCommand = Promise.withResolvers(), finish = Promise.withResolvers()
process.on('message', message => {
  if (message.kind === 'gc') gcCommand.resolve()
  if (message.kind === 'finish') finish.resolve()
})
const control = globalThis.__shutterFormalNativeCloseBoundary

/** Two actual Loader roots; no Shutter business plugin, model adapter or network is installed. */
async function host(name) {
  const entries = [
    ['llm', 'dsh-llm'], ['sessions', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
    ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'],
    ['tool-executor', 'dsh-tool-registry-native'], ['agents', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['storage-json', 'dsh-storage-json', { root: join(input.logs, `${name}-blocks`) }],
    ['storage-domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.logs, `${name}-sessions`), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }],
    ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`),
    ...(config === undefined ? {} : { config }) }))
  const configuration = join(input.logs, `${name}-host.json`)
  await writeFile(configuration, JSON.stringify(entries, null, 2))
  const { boot } = await import('@deepseek-ai/dsh-app-boot')
  return boot('shutter-fault-owner-formal-test', configuration)
}

/** A real handle whose native close completes, but whose public acknowledgement then fails. */
function failingClose(handle, failure, state) {
  const close = async () => {
    state.dshCloseCalls++
    await handle.close()
    state.dshNativeCloseCompleted = true
    throw failure
  }
  return { id: handle.id, header: handle.header, inheritedEventCount: handle.inheritedEventCount, access: handle.access,
    read: handle.read.bind(handle), append: handle.append.bind(handle), flush: handle.flush.bind(handle),
    close, [Symbol.asyncDispose]: close }
}
function includesCause(value, target, seen = new Set()) {
  if (value === target) return true
  if (value === null || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  return includesCause(value.cause, target, seen) || (Array.isArray(value.errors) && value.errors.some(error => includesCause(error, target, seen)))
}

/** Nothing returned here can retain the Owner, guard, original Error, app root or cleanup Promise. */
async function retireOriginalHost() {
  const ctx = await host('first'), state = { dshCloseCalls: 0, dshNativeCloseCompleted: false }
  const failure = new Error(input.scenario === 'dsh-close' ? 'Injected DSH SessionHandle.close acknowledgement failure' : 'Injected actual Store cleanup rejection')
  if (input.scenario === 'dsh-close') {
    const create = ctx.sessionPersistence.create.bind(ctx.sessionPersistence)
    ctx.sessionPersistence.create = async (...args) => failingClose(await create(...args), failure, state)
  }
  const handle = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId) })
  handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'actual persisted fault resource input' }] }), { surfaceOp: 'append' })
  await ctx.sessionPersistence.flush()
  const guard = await tryAcquireTargetGuard(input.paths, false)
  assert.ok(guard)
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: input.paths.canonicalRoot,
    persistenceIdentity: ctx.sessionPersistence.identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'fixture-meter' }))
  await binding.prepareResources()
  assert.equal((await binding.ready).enrollmentActivityId, null)
  await binding.store.acceptSilence({ referenceTaskStartActivityId: null, reason: 'real worker transaction before close failure' })
  if (input.scenario === 'native-close') {
    assert.ok(control)
    control.mode = 'throw'
    // The real worker already captured mode at construction; the parent configured throw before this function.
    Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  }
  if (input.scenario === 'drain-reject') {
    const close = binding.store.close.bind(binding.store)
    binding.store.close = async () => { await close(); throw failure }
  }
  if (input.scenario === 'released-diagnostic') binding.addCleanup(() => { throw new Error('Released resource cleanup diagnostic') })
  const ownerResult = owner.closed.then(closure => ({ closure }), cause => ({ cause }))
  let bindingResult
  if (input.scenario === 'released-diagnostic') bindingResult = await binding.drain()
  let disposalCause
  try { await handle.dispose() } catch (cause) { disposalCause = cause }
  const result = await ownerResult
  const sql = await binding.store.closed
  const ownerMissing = handle.agent.ctx.isolate('shutterStorageOwner',
    Symbol.for(JSON.stringify(['dsh-shutter.storage-owner', input.paths.sessionId]))).get('shutterStorageOwner', false) === undefined
  assert.equal(ctx.agents.get(handle.agent.id), undefined)
  assert.equal(ctx.sessions.get(handle.agent.id), undefined)
  assert.equal(ownerMissing, true)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('agents', false), undefined)
  assert.equal(ctx.get('sessionPersistence', false), undefined)
  assert.equal(ctx.get('agentLoop', false), undefined)
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  const summary = { dshDisposal: disposalCause === undefined ? 'returned' : 'rejected', sqlRelease: sql.release,
    ownerRelease: 'closure' in result ? result.closure.release : 'rejected',
    originalRejection: 'cause' in result ? result.cause === failure : includesCause(disposalCause, failure),
    diagnostic, ...(bindingResult === undefined ? {} : { bindingResult: { release: bindingResult.release,
      errors: bindingResult.errors.map(error => error instanceof Error ? error.stack : String(error)) } }),
    resourceErrors: sql.errors.map(error => error instanceof Error ? error.stack : String(error)),
    ownerMissing, hostDisposed: true, ...state,
    ...(control === undefined ? {} : { nativeCompleted: Atomics.load(control.state, 2),
      workerExited: Atomics.load(control.state, 3), nativeCloseCalls: Atomics.load(control.state, 4) }) }
  // These mutations must not change the first diagnostic, even after another module reads it following GC.
  failure.message = 'Caller edited error after retention'
  return summary
}

async function collectAndReadFromNewHost() {
  assert.equal(typeof globalThis.gc, 'function')
  for (let round = 0; round < 8; round++) { globalThis.gc(); await setImmediate() }
  const ctx = await host('second')
  try {
    assert.deepEqual(ctx.agents.list(), [])
    const second = await import(pathToFileURL(join(input.secondModule, 'core/fault-retention.js')).href)
    assert.notEqual(second.getStorageFaultRetention, getStorageFaultRetention)
    const retained = second.getStorageFaultRetention()
    assert.equal(Object.getOwnPropertyDescriptor(process, Symbol.for('dsh-shutter.storage-fault-retention')).value, retained)
    return { diagnostic: retained.read({ canonicalRoot: input.paths.canonicalRoot }), gcRounds: 8, secondHostEmpty: true }
  } finally { await ctx.fiber.dispose() }
}

try {
  assert.ok(['native-close', 'dsh-close', 'drain-reject', 'released-diagnostic'].includes(input.scenario))
  if (control !== undefined) control.mode = input.scenario === 'native-close' ? 'throw' : 'success'
  process.send({ kind: 'retired', ...await retireOriginalHost() })
  await gcCommand.promise
  process.send({ kind: 'collected', ...await collectAndReadFromNewHost() })
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  if (control !== undefined) { Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1) }
  // Strong process properties and held files do not add keepalive. No process.exit, timer, clear or retry.
  process.disconnect()
}
