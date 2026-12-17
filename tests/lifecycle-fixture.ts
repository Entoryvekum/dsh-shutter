import { fixtureDirectory } from './fixture-directory.js'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStartupTestContext } from './startup-context.js'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'

type LifecycleOptions = NonNullable<Parameters<typeof createStartupTestContext>[1]>

/** A real host occurrence with retained controlled configuration and JSONL/SQLite paths.
 * Reopening passes the previous actual options; no business state/reader/owner is mirrored. */
export async function lifecycleFixture(name: string, withShutter = true, options: LifecycleOptions = {}) {
  const directory = await mkdtemp(join(fixtureDirectory, `${name}-`))
  const configuration: LifecycleOptions = { ...options, storageRoot: options.storageRoot ?? join(directory, 'shutter'),
    persistenceRoot: options.persistenceRoot ?? join(directory, 'sessions'), ui: options.ui ?? true,
    rolloverPrices: options.rolloverPrices ?? { models: { fixed: { fixedCost: 3,
      tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 }] } } } }
  await writeFile(join(directory, 'configuration.json'), JSON.stringify({ node: process.version, execPath: process.execPath, withShutter, configuration }, null, 2))
  const f = await createStartupTestContext(withShutter, configuration)
  return { ...f, directory, options: configuration,
    async dispose(): Promise<void> {
      // Delegate actual scope/worker/Owner exit once through its original idempotent disposer.
      // Log failures cannot overwrite a resource failure or cause test data to be deleted.
      let failure: { readonly cause: unknown } | undefined
      try { await f.dispose() } catch (cause: unknown) { failure = { cause } }
      try {
        await writeFile(join(directory, 'observations.json'), JSON.stringify({ events: f.events,
          foreground: f.adapter.requests.map(({ signal: _signal, ...request }) => request),
          maintenance: f.adapter.maintenanceRequests.map(({ signal: _signal, ...request }) => request),
          ...(failure === undefined ? {} : { cleanupError: failure.cause instanceof Error ? failure.cause.stack : String(failure.cause) }) }, null, 2))
      } catch (cause: unknown) {
        if (failure !== undefined) throw new AggregateError([failure.cause, cause], 'Lifecycle resource exit and observation log failed', { cause: failure.cause })
        throw cause
      }
      if (failure !== undefined) throw failure.cause
    },
  }
}

/** Explicit test raw-immutability read, separate from product SQL/status and never deprecated
 * Session snapshots. Its actual maintenance scope owns the one successful public read/close. */
export async function lifecyclePrefix(f: Pick<Awaited<ReturnType<typeof lifecycleFixture>>, 'ctx'>, agent: Agent) {
  return agent.runMaintenance(async () => {
    if (!await f.ctx.sessions.flush(agent.session)) throw new Error('Lifecycle prefix has no real durability checkpoint')
    const handle = await f.ctx.sessionPersistence.open(agent.id, 'read')
    let failure: { readonly cause: unknown } | undefined
    try { return (await handle.read(0)).events }
    catch (cause: unknown) { failure = { cause }; throw cause }
    finally {
      try { await handle.close() } catch (cause: unknown) {
        if (failure !== undefined) throw new AggregateError([failure.cause, cause], 'Lifecycle raw read and close failed', { cause: failure.cause })
        throw cause
      }
    }
  })
}

/** Write one alternative external history through DSH in a fresh test directory.
 * No Shutter instance sees the history until the test reopens its original target. */
export async function writeSurvivingHistory(persistenceRoot: string, header: Agent['session']['header'], events: readonly SessionEvent[]) {
  const writer = await lifecycleFixture('surviving-original', false, { persistenceRoot })
  try {
    const handle = await writer.ctx.sessionPersistence.create(header)
    try {
      await handle.append(events)
      await handle.flush()
    } finally { await handle.close() }
  } finally { await writer.dispose() }
  return persistenceRoot
}
