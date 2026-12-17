import assert from 'node:assert/strict'
import { open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { installStorageOwner } from '../../../dist/storage/core/owner.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'

const input = JSON.parse(process.argv[2]), collect = Promise.withResolvers(), finish = Promise.withResolvers()
process.on('message', message => {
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
  const configuration = join(input.logs, `${name}-host.json`)
  await writeFile(configuration, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('shutter-file-owner-formal-test', configuration)
}

/** The only returned material is detached evidence. The function's root, guard, fd, resource,
 * factory, original Error and Owner locals are all gone before the explicit GC command. */
async function retireHost() {
  const ctx = await host('first'), handle = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId) })
  await ctx.sessionPersistence.flush()
  const guard = await tryAcquireTargetGuard(input.paths, false)
  assert.ok(guard)
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: input.paths.canonicalRoot,
    persistenceIdentity: ctx.sessionPersistence.identity, guard })
  const failure = new Error(input.mode === 'close-fault' ? 'Injected actual file fd close failure' : 'Released file cleanup diagnostic')
  const metrics = { closeCalls: 0, nativeClosed: false }
  let actualFile
  let rejection
  try {
    await owner.runExclusiveFiles(() => {
      const result = (async () => {
        actualFile = await open(join(input.logs, 'actual-owned-file'), 'wx')
        await tryLockExclusive(actualFile.fd)
        await actualFile.writeFile('actual resource held by the E file owner'); await actualFile.sync()
        if (input.mode === 'close-fault') {
          // Resource-boundary injection retains the real open fd. It does not claim that a native
          // close syscall ran and returned an OS error; no production hook or retry is introduced.
          actualFile.close = async () => { metrics.closeCalls++; throw failure }
        }
        return 'actual work finished'
      })()
      const exited = Promise.withResolvers()
      let closing
      return { result, closed: exited.promise,
        close() {
          closing ??= (async () => {
            await Promise.allSettled([result])
            try {
              if (input.mode !== 'close-fault') metrics.closeCalls++
              await actualFile.close(); metrics.nativeClosed = true
              exited.resolve({ release: 'released', errors: [failure] })
            } catch (cause) { exited.resolve({ release: 'unproven', errors: [cause] }) }
          })()
          return exited.promise
        } }
    })
  } catch (cause) { rejection = cause }
  assert.equal(rejection, failure)
  await handle.dispose()
  const closure = await owner.closed
  assert.equal(ctx.agents.get(handle.agent.id), undefined)
  assert.equal(handle.agent.ctx.isolate('shutterStorageOwner',
    Symbol.for(JSON.stringify(['dsh-shutter.storage-owner', input.paths.sessionId]))).get('shutterStorageOwner', false), undefined)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('agents', false), undefined)
  assert.equal(ctx.get('sessionPersistence', false), undefined)
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  const evidence = { kind: 'retired', mode: input.mode, ...metrics, originalRejection: rejection === failure,
    ownerRelease: closure.release, dshDisposal: 'returned', ownerMissing: true, hostDisposed: true, diagnostic }
  failure.message = 'Caller edited the original file failure after retention'
  return evidence
}

try {
  assert.ok(['close-fault', 'released-diagnostic'].includes(input.mode))
  process.send(await retireHost())
  await collect.promise
  for (let round = 0; round < 8; round++) { globalThis.gc(); await setImmediate() }
  const ctx = await host('second')
  try {
    assert.deepEqual(ctx.agents.list(), [])
    const second = await import(pathToFileURL(join(input.secondModule, 'core/fault-retention.js')).href)
    assert.notEqual(second.getStorageFaultRetention, getStorageFaultRetention)
    process.send({ kind: 'collected', gcRounds: 8, secondHostEmpty: true,
      diagnostic: second.getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot }) })
  } finally { await ctx.fiber.dispose() }
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  // Open files and the fixed process anchor add no keepalive. Only this actual IPC channel ends.
  process.disconnect()
}
