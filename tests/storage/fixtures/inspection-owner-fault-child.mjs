import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installStorageOwner } from '../../../dist/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { openSessionFileInspection } from '../../../dist/storage/file-inspection.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'

const input = JSON.parse(process.argv[2]), release = Promise.withResolvers(), collect = Promise.withResolvers(), finish = Promise.withResolvers()
const control = globalThis.__shutterFormalInspectionClose
assert.ok(control)
control.mode = input.mode
process.on('message', message => {
  if (message.kind === 'release') release.resolve()
  if (message.kind === 'gc') collect.resolve()
  if (message.kind === 'finish') finish.resolve()
})

async function host(name) {
  const entries = [
    ['llm', 'dsh-llm'], ['sessions', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'],
    ['prompt', 'dsh-system-prompt', { personaPrefix: '' }], ['tools', 'dsh-tools'],
    ['executor', 'dsh-tool-registry-native'], ['agents', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(input.logs, `${name}-blocks`) }],
    ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.logs, `${name}-sessions`), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const path = join(input.logs, `${name}-host.json`)
  await writeFile(path, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('shutter-inspection-owner-formal-test', path)
}

// No Owner/Guard/resource/host locals escape this function. The process fault anchor is the
// sole permitted failed-resource responsibility root after retirement and explicit GC.
async function retire() {
  const ctx = await host('first'), handle = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId) })
  await ctx.sessionPersistence.flush()
  const guard = await tryAcquireTargetGuard(input.paths, true)
  assert.ok(guard)
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: input.paths.canonicalRoot, persistenceIdentity: ctx.sessionPersistence.identity, guard })
  const job = owner.runExclusiveFiles(held => openSessionFileInspection({ guard: held, role: 'database', access: 'read-only', meterSignature: 'inspection-owner-meter' }))
  void job.catch(() => undefined)
  while (Atomics.load(control.state, 0) === 0) { const waiting = Atomics.waitAsync(control.state, 0, 0); if (waiting.async) await waiting.value }
  process.send({ kind: 'entered', workerExited: Atomics.load(control.state, 4), nativeCalls: Atomics.load(control.state, 5) })
  await release.promise
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  let rejected
  try { await job } catch (cause) { rejected = cause }
  assert.ok(rejected instanceof Error)
  await handle.dispose()
  const closed = await owner.closed
  assert.equal(closed.release, 'unproven')
  assert.equal(ctx.agents.get(handle.agent.id), undefined)
  assert.equal(handle.agent.ctx.isolate('shutterStorageOwner', Symbol.for(JSON.stringify(['dsh-shutter.storage-owner', input.paths.sessionId]))).get('shutterStorageOwner', false), undefined)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('agents', false), undefined)
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  assert.equal(diagnostic.filter(item => item.source === 'file-operation').length, 1)
  return { kind: 'retired', ownerRelease: closed.release, dshDisposal: 'returned', ownerMissing: true, hostDisposed: true,
    error: rejected.message, diagnostic, workerExited: Atomics.load(control.state, 4), nativeClosed: Atomics.load(control.state, 2), fdClosed: Atomics.load(control.state, 3) }
}
try {
  assert.ok(['throw-native', 'exit'].includes(input.mode))
  process.send(await retire())
  await collect.promise
  for (let index = 0; index < 8; index++) { globalThis.gc(); await setImmediate() }
  const ctx = await host('second')
  try {
    assert.deepEqual(ctx.agents.list(), [])
    const second = await import(pathToFileURL(join(input.secondModule, 'core/fault-retention.js')).href)
    assert.notEqual(second.getStorageFaultRetention, getStorageFaultRetention)
    process.send({ kind: 'collected', gcRounds: 8, secondHostEmpty: true, diagnostic: second.getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot }) })
  } finally { await ctx.fiber.dispose() }
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  // There is deliberately no guard.release, resource retry, timer or forced process exit.
  process.disconnect()
}
