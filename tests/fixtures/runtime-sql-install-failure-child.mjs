import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const native = createRequire(import.meta.url)
const finish = Promise.withResolvers()
process.on('message', message => { if (message?.kind === 'finish') finish.resolve() })
const server = await createServer({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  appType: 'custom', logLevel: 'error', server: { watch: null, hmr: false },
})
let partialHook
try {
  // Reuse the installed Vite SSR mechanism used by the existing isolated exit fixture.
  // It loads test tools only; no production loader/option/resource hook is added.
  const { RuntimeSqlWorkerFixture } = await server.ssrLoadModule('/tests/runtime-sql-worker-fixture.ts')
  const { hookInstanceMethod } = await server.ssrLoadModule('/tests/storage/fixtures/real-resource-hooks.mjs')
  const { materializeStorageRoot, sessionPaths } = native(fileURLToPath(new URL('../../dist/storage/core/paths.js', import.meta.url)))
  const { tryAcquireTargetGuard } = native(fileURLToPath(new URL('../../dist/storage/core/target-guard.js', import.meta.url)))
  const paths = sessionPaths(await materializeStorageRoot(process.argv[2]), 'observer-A-and-close-B')
  const guard = await tryAcquireTargetGuard(paths, false)
  assert.ok(guard)
  const A = new Error('Actual observer installation A'), B = new Error('Actual failed-observer close send B')
  const exit = Promise.withResolvers()
  let acquired, acknowledged = false
  const sql = new RuntimeSqlWorkerFixture(paths.canonicalRoot, [paths.sessionId], worker => {
    acquired = worker
    worker.once('exit', exit.resolve)
    worker.on('message', packet => { if (packet.kind === 'database-closed') acknowledged = true })
    partialHook = hookInstanceMethod(worker, 'postMessage', {
      before([command]) { if (command?.kind === 'close') throw B },
    })
    throw A
  })
  // Import after the native resolver was installed; do not silently rely on a transformed
  // Vitest module graph when the official Loader uses Node's independent ESM registry.
  const { SessionStore } = native(fileURLToPath(new URL('../../dist/storage/session-store.js', import.meta.url)))
  let thrown
  try {
    SessionStore.initialize({ guard, meterSignature: 'observer-exit-fault' }, { rawEvents: [],
      routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 1 },
      ] } }],
    })
  } catch (cause) { thrown = cause }
  assert.equal(thrown, A)
  const failure = await sql.close().then(() => { throw new Error('Observer A/B disappeared') }, cause => cause)
  assert.ok(failure instanceof AggregateError)
  assert.ok(failure.errors.includes(A)); assert.ok(failure.errors.includes(B))
  const workerExit = await exit.promise
  assert.ok(Number.isInteger(workerExit))
  assert.equal(acquired.threadId, -1)
  assert.equal(acknowledged, false)
  assert.ok(failure.errors.some(cause => cause.message.includes('did not prove actual SQL Worker release')))
  guard.assertHeld()
  await assert.rejects(tryAcquireTargetGuard(paths, true), { name: 'TargetGuardBusyError' })
  await partialHook.join(); partialHook.restore(); partialHook = undefined
  await new Promise((resolve, reject) => process.send({ kind: 'retained', paths,
    originalA: thrown === A, aggregateA: failure.errors.includes(A), aggregateB: failure.errors.includes(B),
    acknowledged, workerExit, unproven: true,
  }, cause => cause ? reject(cause) : resolve()))
  // Deliberately keep this test's guard. Termination without native close ACK is not a
  // release proof. Only the child's actual natural process exit gives the parent handoff.
  await finish.promise
} catch (cause) {
  process.exitCode = 1
  console.error(cause)
  if (process.connected) process.send({ kind: 'failed', message: cause?.stack ?? String(cause) })
} finally {
  if (partialHook !== undefined) { await partialHook.join(); partialHook.restore() }
  await server.close()
  if (process.connected) process.disconnect()
}
