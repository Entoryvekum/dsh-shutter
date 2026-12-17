import assert from 'node:assert/strict'
import { fstatSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installStorageOwner } from '../../../dist/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'
import { classifySessionFiles, discardRecoveryProduct, moveDatabaseToRecovery } from '../../../dist/storage/core/files.js'
import { waitForExecution } from '../../../dist/runtime/execution.js'

const input = JSON.parse(process.argv[2]), control = globalThis.__shutterFormalFiles
assert.ok(control)
const closing = Promise.withResolvers(), release = Promise.withResolvers(), collect = Promise.withResolvers(), finish = Promise.withResolvers()
let jobSettled = false, ownerSettled = false
process.on('message', message => {
  if (message.kind === 'close') closing.resolve()
  if (message.kind === 'release') release.resolve()
  if (message.kind === 'gc') collect.resolve()
  if (message.kind === 'finish') finish.resolve()
  if (message.kind === 'probe') process.send({ kind: 'probe', jobSettled, ownerSettled, events: [...control.events] })
})
async function host() {
  const entries = [
    ['llm', 'dsh-llm'], ['sessions', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'], ['prompt', 'dsh-system-prompt', { personaPrefix: '' }],
    ['tools', 'dsh-tools'], ['executor', 'dsh-tool-registry-native'], ['agents', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(input.logs, 'blocks') }], ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.logs, 'sessions'), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const path = join(input.logs, 'host.json'); await writeFile(path, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('shutter-files-formal-test', path)
}
async function retire() {
  const ctx = await host(), handle = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId) })
  await ctx.sessionPersistence.flush()
  const guard = await tryAcquireTargetGuard(input.paths, true); assert.ok(guard)
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: input.paths.canonicalRoot, persistenceIdentity: ctx.sessionPersistence.identity, guard })
  void owner.closed.then(() => { ownerSettled = true })
  control.paths = input.paths; control.mode = input.mode
  const operation = input.mode.startsWith('unlink') ? discardRecoveryProduct : moveDatabaseToRecovery
  let operationClosure
  const job = owner.runExclusiveFiles(held => {
    const resource = operation({ guard: held, meterSignature: 'files-io-meter' })
    void resource.closed.then(closure => { operationClosure = closure })
    return resource
  })
  void job.then(() => { jobSettled = true }, () => { jobSettled = true })
  const cancellation = new AbortController(), reason = new Error('caller stopped waiting on the file operation')
  const waiting = waitForExecution(job, cancellation.signal); cancellation.abort(reason)
  let callerCancelled = false
  try { await waiting } catch (cause) { callerCancelled = cause === reason }
  assert.ok(callerCancelled)
  let teardown
  if (input.mode.endsWith('gate')) {
    await control.entered.promise
    process.send({ kind: 'entered', callerCancelled, events: [...control.events] })
    await closing.promise
    const signal = owner.signal
    const notified = Promise.withResolvers()
    if (signal.aborted) notified.resolve(); else signal.addEventListener('abort', notified.resolve, { once: true })
    teardown = handle.dispose(); void teardown.catch(() => undefined)
    await notified.promise
    process.send({ kind: 'closing', aborted: signal.aborted })
    await release.promise; control.release.resolve()
  }
  let value, failure
  try { value = await job } catch (cause) { failure = cause }
  let retry
  if (!input.mode.endsWith('gate') && !input.mode.endsWith('close-error')) {
    assert.equal(failure, control.error)
    control.mode = 'none'
    const classified = await owner.runExclusiveFiles(held => classifySessionFiles({ guard: held, meterSignature: 'files-io-meter', access: 'recover-in-place' }))
    if (classified.kind !== 'target') throw new Error('Explicit retry lost the authoritative target')
    retry = await owner.runExclusiveFiles(held => classified.source.role === 'recovery'
      ? discardRecoveryProduct({ guard: held, meterSignature: 'files-io-meter' }) : moveDatabaseToRecovery({ guard: held, meterSignature: 'files-io-meter' }))
  }
  await (teardown ?? handle.dispose())
  const closed = await owner.closed
  assert.equal(ctx.agents.get(handle.agent.id), undefined)
  await ctx.fiber.dispose()
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  return { kind: 'retired', callerCancelled, ownerRelease: closed.release, dshDisposal: 'returned',
    error: failure instanceof Error ? failure.message : null, originalError: failure === control.error,
    resultRole: value?.role ?? null, retryRole: retry?.role ?? null, events: [...control.events], diagnostic,
    operationErrors: operationClosure?.errors.map(error => error instanceof Error ? error.message : String(error)),
    mainFd: control.mainFd, mainIdentity: control.mainIdentity }
}
try {
  const evidence = await retire()
  process.send(evidence)
  await collect.promise
  for (let index = 0; index < 8; index++) { globalThis.gc(); await setImmediate() }
  let fdStillHeld = false
  if (input.mode.endsWith('close-error')) {
    const fd = fstatSync(evidence.mainFd, { bigint: true })
    fdStillHeld = String(fd.dev) === evidence.mainIdentity.dev && String(fd.ino) === evidence.mainIdentity.ino
  }
  process.send({ kind: 'collected', gcRounds: 8, fdStillHeld, diagnostic: getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot }) })
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  control.release.resolve()
  // The real Owner alone releases a healthy guard. A failed fd/Owner is never manually released.
  process.disconnect()
}
