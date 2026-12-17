import { fixtureDirectory } from './fixture-directory.js'
import type { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { Worker as NativeWorker } from 'node:worker_threads'
import { observeLoaderSqlWorkers } from './loader-sql-workers.js'
import { encodeSessionId } from '../src/storage/core/paths.js'
import type { NativeInstanceHook } from './storage/fixtures/real-resource-hooks.mjs'
import { maintenanceInput } from './maintenance-public-fixture.js'
import { createStartupTestContext } from './startup-context.js'

/** Observe the production module's real constructor; no Runtime lookup, alternate worker
 * path, test option, or shared prototype is involved. Each reference retires on true exit. */
it.each(['initial native import', 'cached Reader with a restored ESM live binding'])(
  'captures the actual Loader SQL worker: %s', async () => {
  const { hookInstanceMethod } = await import('./storage/fixtures/real-resource-hooks.mjs')
  let f: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
  const id = SessionId('loader-boundary')
  const logs = join(fixtureDirectory, 'loader-boundary')
  await mkdir(logs, { recursive: true })
  const root = await mkdtemp(join(logs, 'host-'))
  const config = { storageRoot: join(root, 'storage'), persistenceRoot: join(root, 'sessions') }
  await writeFile(join(root, 'config.json'), JSON.stringify({ node: process.version, config }, null, 2))
  const workers = new Set<Worker>(), hooks: NativeInstanceHook[] = []
  const commands: unknown[] = [], exits: Promise<number>[] = []
  let acquired = 0
  const scope = observeLoaderSqlWorkers((worker, args) => {
    if (f === undefined) return
    const data: unknown = args[1]?.workerData
    if (!(args[0] instanceof URL) || args[0].href !== new URL('../dist/storage/worker.js', import.meta.url).href
      || data === null || typeof data !== 'object' || !('role' in data) || data.role !== 'read-write'
      || !('paths' in data) || data.paths === null || typeof data.paths !== 'object'
      || !('databasePath' in data.paths)
      || data.paths.databasePath !== join(config.storageRoot, `s${encodeSessionId(id)}.sqlite`)) return
    workers.add(worker) // Register actual ownership before installing the finite instance hook.
    acquired++
    exits.push(new Promise(resolve => worker.once('exit', code => { workers.delete(worker); resolve(code) })))
    hooks.push(hookInstanceMethod(worker, 'postMessage', {
      before([command]) { commands.push(command) },
    }))
  })
  let primary: { cause: unknown } | undefined
  try {
    f = await createStartupTestContext(true, config)
    const handle = await f.ctx.agents.create({ sessionId: id, agentOptions: { provider: 'startup-test', model: 'fixed' } })
    handle.agent.followup(maintenanceInput('Real Loader module-boundary probe.'))
    await handle.agent.whenIdle()
    await f.settleForeground(handle.agent)
    expect(acquired).toBe(1)
    expect(workers.size).toBe(1)
    expect(commands).toContainEqual(expect.objectContaining({ kind: 'accept-precheck', input: expect.any(Object) }))
    expect((await f.ctx.shutter.readOverview(id)).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
  } catch (cause: unknown) { primary = { cause }; throw cause } finally {
    const failures: unknown[] = []
    try {
      await f?.dispose()
      expect(await Promise.all(exits)).toEqual(acquired === 0 ? [] : [0])
      expect(workers.size).toBe(0)
    } catch (cause: unknown) { failures.push(cause) }
    for (const hook of hooks) {
      try { await hook.join(); hook.restore() } catch (cause: unknown) { failures.push(cause) }
    }
    try { scope.restore(); expect(scope.boundary.Worker).toBe(NativeWorker) }
    catch (cause: unknown) { failures.push(cause) }
    if (failures.length !== 0) {
      if (primary !== undefined) failures.unshift(primary.cause)
      throw new AggregateError(failures, 'Loader boundary probe and actual cleanup failed', { cause: failures[0] })
    }
  }
})
