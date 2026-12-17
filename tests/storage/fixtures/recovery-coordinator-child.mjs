import assert from 'node:assert/strict'
import { open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installStorageOwner, findStorageOwnerForAgent } from '../../../dist/storage/core/owner.js'
import { recoverOwnedSessionTarget } from '../../../dist/storage/reconstruction/session-target-recovery.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'
import { openSessionInitializationRead, initializeSessionStorage } from '../../../dist/storage/reconstruction/session-initialization.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input = JSON.parse(process.argv[2]), release = Promise.withResolvers(), collect = Promise.withResolvers(), finish = Promise.withResolvers()
const state = globalThis.__shutterRecoveryCoordinatorBoundary.state
process.on('message', message => {
  if (message.kind === 'release' || message.kind === 'finish') {
    release.resolve(); Atomics.store(state, 1, 1); Atomics.notify(state, 1)
  }
  if (message.kind === 'gc' || message.kind === 'finish') collect.resolve()
  if (message.kind === 'finish') finish.resolve()
})
async function host(name, root) {
  const entries = [
    ['llm', 'dsh-llm'], ['sessions', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
    ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'],
    ['executor', 'dsh-tool-registry-native'], ['agents', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(input.logs, `${name}-blocks`) }],
    ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root, compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const path = join(input.logs, `${name}-host.json`)
  await writeFile(path, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('shutter-recovery-coordinator-test', path)
}
function contains(error, expected) {
  return error === expected || error instanceof AggregateError && (error.cause === expected || error.errors.some(value => contains(value, expected)))
}

// After this function exits no local host/owner/guard/resource remains. The fixed
// process anchor alone must keep failed real resources alive across explicit GC.
async function retire() {
  const ctx = await host('first', input.persistenceRoot), metrics = { reads: 0, closes: 0, dataClosed: false }
  const session = await ctx.agents.resume({ resumeSessionId: SessionId(input.paths.sessionId) })
  const guard = await tryAcquireTargetGuard(input.paths, true); assert.ok(guard)
  const owner = installStorageOwner({ agent: session.agent, canonicalRoot: input.paths.canonicalRoot, persistenceIdentity: ctx.sessionPersistence.identity, guard })
  const A = new Error('Actual recovery public read A'), B = new Error('Actual recovery public read close B')
  let result, rejection
  const isPublic = input.mode.startsWith('public-')
  if (isPublic) {
    const actualOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
    ctx.sessionPersistence.open = async (...args) => {
      const reader = await actualOpen(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
      // An actual resource-bearing public handle for this controlled backend boundary.
      // This is not a claim about official JSONL private FD lifetime or OS close errors.
      const descriptor = await open(input.dataPath, 'r'); await tryLockExclusive(descriptor.fd)
      reader.read = async (...parameters) => {
        metrics.reads++; assert.equal(await descriptor.readFile('utf8'), 'actual recovery read resource')
        const value = await read(...parameters)
        if (input.mode === 'public-read-close') throw A
        return value
      }
      reader.close = async () => {
        metrics.closes++; await close()
        process.send({ kind: 'entered', ...metrics, publicRead: true })
        await release.promise
        throw B // The actual read-owned descriptor remains open and must stay strongly held.
      }
      // The real descriptor is an actual member of this handle's close obligation.
      Object.defineProperty(reader, 'recoveryReadResource', { value: descriptor })
      return reader
    }
  }
  const actual = recoverOwnedSessionTarget(owner, { meterSignature: 'decision-meter' })
  void actual.catch(() => undefined)
  if (!isPublic) {
    while (Atomics.load(state, 0) === 0) { const waiting = Atomics.waitAsync(state, 0, 0); if (waiting.async) await waiting.value }
    if (input.mode === 'waiter-commit') {
      const abort = new AbortController(), waiter = waitForExecution(actual, abort.signal)
      abort.abort(new Error('Only actual coordinator waiter stopped'))
      await assert.rejects(waiter, cause => cause === abort.signal.reason)
    }
    process.send({ kind: 'entered', publicRead: false, nativeClosed: Atomics.load(state, 2), workerExits: Atomics.load(state, 3), commits: Atomics.load(state, 6), waiterRejected: input.mode === 'waiter-commit' })
    await release.promise
  }
  try { result = await actual } catch (cause) { rejection = cause }
  if (input.mode === 'public-read-close') assert.equal(rejection, A)
  else if (input.mode === 'public-close') assert.equal(rejection, B)
  else if (input.mode === 'waiter-commit') { assert.equal(rejection, undefined); assert.equal(result.acceptedRawEnd, input.C) }
  else assert.ok(rejection instanceof Error)
  await session.dispose()
  const closure = await owner.closed
  const unresolved = !['waiter-commit', 'source-diagnostic'].includes(input.mode)
  assert.equal(closure.release, unresolved ? 'unproven' : 'released')
  if (isPublic) {
    assert.ok(closure.errors.some(value => contains(value, B)))
    if (input.mode === 'public-read-close') assert.ok(closure.errors.some(value => contains(value, A)))
    assert.equal(metrics.closes, 1)
  }
  assert.equal(ctx.agents.get(session.agent.id), undefined)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('sessionPersistence', false), undefined)
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  assert.equal(diagnostic.filter(item => item.source === 'file-operation').length, unresolved ? 1 : 0)
  return { kind: 'retired', unresolved, ownerRelease: closure.release, dshDisposal: 'returned', ...metrics,
    originalA: input.mode !== 'public-read-close' || rejection === A,
    originalB: input.mode !== 'public-close' || rejection === B,
    error: rejection?.message ?? null, diagnostic, acceptedRawEnd: result?.acceptedRawEnd ?? null,
    nativeClosed: Atomics.load(state, 2), workerExits: Atomics.load(state, 3), closeCalls: Atomics.load(state, 5) }
}
/** Same actual formal harness, but deliberately no Shutter paths/guard/Owner exist. */
async function retireInitializationRead() {
  const ctx = await host('first', input.persistenceRoot), session = await ctx.agents.create({ sessionId: SessionId(input.sessionId) })
  let owner
  if (input.mode === 'initialization-owner-close') {
    const registrationRawEnd = session.agent.session.seq
    session.agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0,
      inserted: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'actual held first input' }] })] })
    const material = await openSessionInitializationRead(session.agent).result, committed = []
    const attached = await initializeSessionStorage(session.agent, { storageRoot: input.paths.canonicalRoot, meterSignature: 'initialization-meter',
      registrationRawEnd, freshRoutes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }],
      onCommitted: value => committed.push(value) }, material, { rawEnd: session.agent.session.seq, read: material.read, tail: [] })
    assert.ok(attached); assert.notEqual((await attached.binding.ready).enrollmentActivityId, null)
    assert.equal((await attached.binding.drain()).release, 'released') // Exact old Binding retires outside the new read's file slot.
    owner = findStorageOwnerForAgent(session.agent); assert.ok(owner)
  }
  const actualOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
  const A = new Error('Actual pre-guard read A'), B = new Error('Actual pre-guard close B')
  let closes = 0
  ctx.sessionPersistence.open = async (...args) => {
    const reader = await actualOpen(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
    const descriptor = await open(input.dataPath, 'r'); await tryLockExclusive(descriptor.fd)
    reader.read = async (...parameters) => {
      assert.equal(await descriptor.readFile('utf8'), 'actual pre-guard read resource')
      const value = await read(...parameters)
      if (input.mode === 'initialization-read-close') throw A
      return value
    }
    reader.close = async () => {
      closes++; await close()
      process.send({ kind: 'entered', publicRead: true, closes })
      await release.promise; throw B
    }
    return reader
  }
  let resource
  const actual = owner === undefined ? (resource = openSessionInitializationRead(session.agent)).result : owner.runExclusiveFiles(() => (resource = openSessionInitializationRead(session.agent)))
  let rejected
  try { await actual } catch (cause) { rejected = cause }
  assert.equal(rejected, input.mode === 'initialization-read-close' ? A : B)
  const closed = await resource.closed
  assert.deepEqual(closed, { release: 'unproven', errors: [B] }); assert.equal(closes, 1)
  assert.throws(() => openSessionInitializationRead(session.agent), /unproven close/)
  const diagnostic = getStorageFaultRetention().read({ source: 'session-read', sessionId: input.sessionId })
  assert.equal(diagnostic.length, 1); assert.equal(Object.hasOwn(diagnostic[0], 'paths'), false)
  await session.dispose(); assert.equal(ctx.agents.get(session.agent.id), undefined)
  if (owner !== undefined) assert.equal((await owner.closed).release, 'unproven')
  await ctx.fiber.dispose(); assert.equal(ctx.get('sessionPersistence', false), undefined)
  return { kind: 'retired', ownerMissing: true, hostDisposed: true, noShutterPath: owner === undefined, originalA: input.mode !== 'initialization-read-close' || rejected === A,
    originalB: input.mode === 'initialization-read-close' || rejected === B, diagnostic, closes,
    ...(owner === undefined ? {} : { ownerRelease: (await owner.closed).release }) }
}

try {
  process.send(await (input.mode.startsWith('initialization-') ? retireInitializationRead() : retire()))
  await collect.promise
  for (let round = 0; round < 8; round++) { globalThis.gc(); await setImmediate() }
  const second = await host('second', join(input.logs, 'second-sessions'))
  try {
    assert.deepEqual(second.agents.list(), [])
    const module = await import(pathToFileURL(join(input.secondModule, 'dist/storage/core/fault-retention.js')).href)
    assert.notEqual(module.getStorageFaultRetention, getStorageFaultRetention)
    process.send({ kind: 'collected', gcRounds: 8, secondHostEmpty: true, diagnostic: module.getStorageFaultRetention().read(input.mode.startsWith('initialization-') ? { source: 'session-read', sessionId: input.sessionId } : { canonicalRoot: input.paths.canonicalRoot }) })
  } finally { await second.fiber.dispose() }
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  Atomics.store(state, 1, 1); Atomics.notify(state, 1)
  // Failed obligations are deliberately not released/retried. Registry/FDs/threads add
  // no keepalive; disconnecting the actual formal IPC permits natural process exit.
  process.disconnect()
}
