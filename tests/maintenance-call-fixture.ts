import { prefixInput } from './prefix-input-fixture.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createStartupTestContext } from './startup-context.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { MaintenanceCallSender } from '../src/maintenance/maintenance-call.js'
import { ForegroundSourceSink } from '../src/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../src/source/session-source-intake.js'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { rawCut, blockNumber } from '../src/storage/primitives.js'
import { assembleFixedOriginalHistoryInput } from '../src/source/session-source-assembly.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import type { StoreCommit } from '../src/storage/core/store-types.js'

const { SessionStore } = await import(new URL('../dist/storage/session-store.js', import.meta.url).href) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = await import(new URL('../dist/storage/core/owner.js', import.meta.url).href) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../src/storage/core/target-guard.js')
const meterOptions = nativeArtifacts.meter

/** Real public Session/Source, Guard/Binding and worker task/end/entries. Model adapter output
 * is scripted; the initial unmanaged SDK step is setup, not production enrollment acceptance. */
export async function maintenanceCallFixture(fixtureDirectory: string) {
  const logs = join(fixtureDirectory, 'maintenance-call'); await mkdir(logs, { recursive: true })
  const directory = await mkdtemp(join(logs, 'run-'))
  const host = await createStartupTestContext(false, { storageRoot: join(directory, 'storage'), persistenceRoot: join(directory, 'sessions') })
  const meter = new ContextMeter(meterOptions), handle = await host.ctx.agents.create({ sessionId: SessionId('maintenance-call') })
  handle.agent.model.select({ provider: 'startup-test', model: 'fixed' })
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Initial actual SDK header before management' }] }))
  await handle.agent.whenIdle(); await host.ctx.sessions.flush(handle.agent.session)
  const initial = await host.ctx.sessionPersistence.open(handle.agent.id, 'read')
  let entry; try { entry = await initial.read(0) } finally { await initial.close() }
  const firstManaged = rawCut(entry.events.length)
  const paths = sessionPaths(await materializeStorageRoot(join(directory, 'blocks')), handle.agent.id)
  const guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit maintenance source lost its guard')
  const owner = installStorageOwner({ agent: handle.agent, canonicalRoot: paths.canonicalRoot, persistenceIdentity: host.ctx.sessionPersistence.identity, guard })
  const price = { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] }
  const commits: StoreCommit[] = [], failures: unknown[] = []
  let committed: ((change: StoreCommit) => void) | undefined
  const binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: 'maintenance-actual',
    onCommitted(change) { commits.push(change); committed?.(change) } }, { rawEvents: entry.events, routes: [{ provider: 'startup-test', model: 'fixed', price }] }))
  await binding.prepareResources()
  const sink = new ForegroundSourceSink(handle.agent, binding, cause => { failures.push(cause) })
  const intake = new SessionSourceIntake({ agent: handle.agent, binding, sink, persistence: host.ctx.sessionPersistence,
    entry: { rawEnd: firstManaged, read: entry, tail: [] }, onFailure(cause) { failures.push(cause) },
    loadSummary: async () => { throw new Error('Fresh source has no requested summary') },
    replacement: async () => { throw new Error('Maintenance call does not perform replacement') } })
  const controls = { provider: 'startup-test', model: 'fixed', purpose: 'compaction' as const }
  const start = createBlockStart(1, Buffer.alloc(32, 1).toString('base64url'))
  handle.agent.session.append('user/message', start, { surfaceOp: 'append' })
  handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original source to summarize' }] }), { surfaceOp: 'append' })
  const end = handle.agent.session.append('user/message', createBlockEnd(readBlockTag(start)!), { surfaceOp: 'append' })
  await host.ctx.sessions.flush(handle.agent.session)
  const source = await intake.capture(controls, []), history = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(source), meter)
  const reading = await history; await history.actual
  const seal = await binding.ordered.captureCurrent(() => binding.store.sealBlock({ blockNumber: blockNumber(1), endEvent: end, history: reading }))
  const batch = await binding.ordered.captureCurrent(async () => {
    const current = await binding.store.captureContext({ rawEnd: rawCut(handle.agent.session.seq), blockNumbers: [] })
    return binding.store.beginSummaryBatch({ kind: 'fresh', sourceEndActivityId: seal.sealActivityId, basisActivityId: current.basisActivityId,
      instruction: 'Complete the one actual summary task', blockNumbers: [blockNumber(1)] })
  })
  if (batch === null) throw new Error('Fresh actual source has no summary task')
  const task = await binding.store.readMaintenanceTaskPreparation({ taskStartActivityId: batch.batchStartActivityId })
  if (task.purpose !== 'summary') throw new Error('Actual maintenance sender requires its original summary task source')
  await writeFile(join(directory, 'config.json'), JSON.stringify({ node: process.version, execPath: process.execPath, task, meterOptions, paths }, null, 2))
  return { ...host, meter, handle, binding, intake, owner, paths, directory, task, price, commits, failures,
    onCommitted(callback: (change: StoreCommit) => void) { committed = callback },
    sql<T>(read: (database: DatabaseSync) => T): T { const database = new DatabaseSync(paths.databasePath, { readOnly: true }); try { return read(database) } finally { database.close() } },
    scope<T>(consume: (sender: MaintenanceCallSender, controls: ReturnType<typeof prefixInput>['controls']) => Promise<T>): Promise<T> {
      return intake.withApplicationSource(() => intake.readCallInputMaterial(firstManaged), async (_initial, at) => {
        const sender: MaintenanceCallSender = new MaintenanceCallSender({ ctx: host.ctx, binding, meter, taskStartActivityId: task.taskStartActivityId, rawEnd: task.rawEnd,
          sourceAt: at, readLiveReferences: () => [sender] })
        let failure: { cause: unknown } | undefined
        try { return await consume(sender, { ...prefixInput(at(task.rawEnd), task.rawEnd).controls, purpose: 'compaction' }) }
        catch (cause: unknown) { failure = { cause }; throw cause }
        finally {
          try { await sender.close() } catch (cause: unknown) {
            if (failure !== undefined && failure.cause !== cause) throw new AggregateError([failure.cause, cause], 'Maintenance consumer and actual close failed', { cause: failure.cause })
            throw cause
          }
        }
      })
    },
    async dispose() {
      try { await binding.drain(); await handle.dispose(); await owner.closed }
      finally { try { await meter.dispose() } finally { await host.dispose() } }
    },
  }
}
