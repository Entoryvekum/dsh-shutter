import assert from 'node:assert/strict'
import { open as openFile, writeFile } from 'node:fs/promises'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { collectOfflineReconstructionSource } from '../../../dist/storage/reconstruction/offline-reconstruction-collector.js'
import { withOfflineSessionReader } from '../../../dist/storage/core/offline-session-read.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'

const input = JSON.parse(process.argv[2]), release = Promise.withResolvers(), collect = Promise.withResolvers(), finish = Promise.withResolvers()
const control = globalThis.__shutterOfflineSourceClose
assert.ok(control)
control.mode = input.mode === 'success-throw' ? 'throw' : input.mode
control.role = input.role === 'product' ? 'read-only' : 'reconstruction-source'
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
    ['json', 'dsh-storage-json', { root: join(input.logs, `${name}-kv`) }],
    ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: input.persistenceRoot, compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve(`@deepseek-ai/${name}`), ...(config === undefined ? {} : { config }) }))
  const path = join(input.logs, `${name}-host.json`)
  await writeFile(path, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('offline-source-formal-test', path)
}

// No operation, resource, guard, host or Error local escapes. The retained process fault
// registry is the only permitted responsibility root after actual root teardown and GC.
async function retire() {
  const ctx = await host('first'), A = new Error(`Actual public source ${input.mode === 'public-close' ? 'read' : 'open'} failure after SQL delivery`)
  assert.deepEqual(ctx.agents.list(), [])
  const B = new Error('Actual independent public handle close failure'), open = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
  if (input.mode === 'public-close') ctx.sessionPersistence.open = async (...args) => {
    const handle = await open(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
    const data = await openFile(input.dataPath, 'r')
    await tryLockExclusive(data.fd)
    handle.read = async (...parameters) => {
      assert.equal(await data.readFile('utf8'), 'actual offline read-owned file')
      await read(...parameters); throw A
    }
    // A controlled resource-bearing public boundary, not a failed OS syscall or a claim
    // that the official JSONL reader ordinarily owns this additional FD. Only the retained
    // actual handle/closure roots data; A and B themselves have no FD/resource edges.
    handle.close = async () => { await close(); void data.fd; throw B }
    return handle
  }
  else if (input.mode !== 'success-throw') ctx.sessionPersistence.open = async () => { throw A }
  const actual = input.role === 'product'
    ? withOfflineSessionReader(ctx, input.specification, reader => reader.readOverview())
    : collectOfflineReconstructionSource(ctx, input.specification, input.request)
  let settled = false
  void actual.then(() => { settled = true }, () => { settled = true })
  while (Atomics.load(control.state, 0) === 0) {
    const wait = Atomics.waitAsync(control.state, 0, 0)
    if (wait.async) await wait.value
  }
  process.send({ kind: 'entered', settled, nativeClosed: Atomics.load(control.state, 2), workerExited: Atomics.load(control.state, 3),
    workerCreated: Atomics.load(control.state, 4), closeCalls: Atomics.load(control.state, 5) })
  await release.promise
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  let rejected
  try { await actual } catch (cause) { rejected = cause }
  let errors
  if (input.mode === 'success-throw') {
    assert.ok(rejected instanceof Error)
    assert.equal(rejected instanceof AggregateError, false)
    assert.equal(rejected.message, 'Injected actual offline source DatabaseSync.close failure')
    errors = [{ name: rejected.name, message: rejected.message }]
  } else {
    assert.ok(rejected instanceof AggregateError)
    assert.equal(rejected.cause, A)
    assert.equal(rejected.errors[0], A)
    assert.equal(rejected.errors.length, 2)
    const secondary = rejected.errors[1]
    if (input.mode === 'public-close') assert.equal(secondary, B)
    else assert.match(secondary.message, input.mode === 'throw' ? /actual offline source DatabaseSync.close/ : /worker exited with code 1/)
    errors = rejected.errors.map(error => ({ name: error.name, message: error.message }))
  }
  await ctx.fiber.dispose()
  assert.equal(ctx.get('agents', false), undefined)
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.specification.storageRoot })
  assert.equal(diagnostic.length, input.mode === 'diagnostic' ? 0 : 1)
  process.send({ kind: 'retired', originalCause: true, errors, diagnostic, hostDisposed: true, noAgents: true,
    nativeClosed: Atomics.load(control.state, 2), workerExited: Atomics.load(control.state, 3), closeCalls: Atomics.load(control.state, 5) })
}

try {
  assert.ok(['throw', 'diagnostic', 'public-close', 'success-throw'].includes(input.mode))
  await retire()
  await collect.promise
  for (let index = 0; index < 8; index++) { globalThis.gc(); await setImmediate() }
  const ctx = await host('second')
  try {
    assert.deepEqual(ctx.agents.list(), [])
    const second = await import(pathToFileURL(join(input.secondModule, 'dist/storage/core/fault-retention.js')).href)
    assert.notEqual(second.getStorageFaultRetention, getStorageFaultRetention)
    process.send({ kind: 'collected', gcRounds: 8, secondHostEmpty: true, runtime: { version: process.version, execPath: process.execPath },
      diagnostic: second.getStorageFaultRetention().read({ canonicalRoot: input.specification.storageRoot }) })
  } finally { await ctx.fiber.dispose() }
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  // Deliberately no guard.release, clear, retry, timer or forced exit.
  process.disconnect()
}
