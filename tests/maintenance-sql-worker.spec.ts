import { fixtureDirectory } from './fixture-directory.js'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Worker } from 'node:worker_threads'
import type { StoreResponse } from '../src/storage/core/command-protocol.js'
import { materializeStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenanceInput, maintenancePublicFixture, pauseMaintenanceCommit } from './maintenance-public-fixture.js'

it('selects the exact fixture target even when a different real SQL Worker is constructed first', async () => {
  const f = await maintenancePublicFixture(), gate = pauseMaintenanceCommit(f, 'accept-precheck')
  let entered = false
  void gate.entered.then(() => { entered = true })
  let operation: Promise<void> | undefined
  try {
    const other = await f.ctx.agents.create({
      sessionId: SessionId('unrelated-worker-before-target'),
      agentOptions: { provider: 'startup-test', model: 'fixed' },
    })
    other.agent.followup(maintenanceInput('This other target must not be held.'))
    await other.agent.whenIdle()
    expect((await f.settleForeground(other.agent)).counts)
      .toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
    expect(entered).toBe(false)
    operation = f.generate('Only this fixture owns the selected command.')
    await waitForExecution(gate.entered, AbortSignal.timeout(10_000))
    gate.release()
    await operation
    await f.settleForeground(f.agent)
    expect((await f.overview()).counts)
      .toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 1, openCalls: 0 }))
  } finally {
    const closing = f.dispose() // Starts actual owner closing before releasing a held send.
    gate.release()
    try { await Promise.all([closing, operation]) } finally { await gate.close() }
  }
})

it('closes an unused command reservation without waiting for an entry that never occurred', async () => {
  const f = await maintenancePublicFixture(), gate = pauseMaintenanceCommit(f, 'accept-resume')
  let entered = false
  void gate.entered.then(() => { entered = true })
  try {
    await f.generate('A healthy ordinary request has no accept-resume command.')
    expect(entered).toBe(false)
    const paid = f.trace.length
    await f.dispose()
    await gate.close()
    expect(entered).toBe(false)
    expect(f.trace).toHaveLength(paid)
  } finally { await f.dispose(); await gate.close() }
})

it('drains the actual otherwise unreturned Worker when instance hook installation throws', async () => {
  const native = createRequire(import.meta.url)
  const { SessionStore } = native(fileURLToPath(new URL('../dist/storage/session-store.js', import.meta.url))) as
    typeof import('../src/storage/session-store.js')
  const { tryAcquireTargetGuard } = native(fileURLToPath(new URL('../dist/storage/core/target-guard.js', import.meta.url))) as
    typeof import('../src/storage/core/target-guard.js')
  const logs = join(fixtureDirectory, 'observer-failure')
  await mkdir(logs, { recursive: true })
  const root = await materializeStorageRoot(await mkdtemp(join(logs, 'target-')))
  const paths = sessionPaths(root, 'hook-install-failure'), guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Installation failure fixture did not own its new target guard')
  const A = new Error('Actual fixture hook installation A')
  let acquired: Worker | undefined
  const packets: StoreResponse[] = [], exited = Promise.withResolvers<number>()
  const sql = new RuntimeSqlWorkerFixture(root, [paths.sessionId], worker => {
    acquired = worker
    worker.on('message', packet => { packets.push(packet as StoreResponse) })
    worker.once('exit', exited.resolve)
    throw A
  })
  try {
    expect(() => SessionStore.initialize({ guard, meterSignature: 'hook-install-failure' }, {
      rawEvents: [], routes: [{ provider: 'observer', model: 'fixed', price: { fixedCost: 0,
        tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 1 }],
      } }],
    })).toThrow(A)
    expect(acquired).toBeDefined()
    await expect(sql.close()).rejects.toBe(A)
    expect(await exited.promise).toBe(0)
    expect(acquired!.threadId).toBe(-1)
    expect(packets).toContainEqual(expect.objectContaining({ kind: 'database-closed', proof: 'closed' }))
    // The observer's private close proof never releases the caller's guard or rewrites a
    // ParentOwner outcome. This direct Store fixture alone owns that explicit capability.
    await expect(tryAcquireTargetGuard(paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    await writeFile(join(root, 'actual-exit.json'), JSON.stringify({
      sameA: true, code: 0, packets, workerExited: acquired!.threadId === -1,
    }, null, 2))
  } finally {
    // close is the same already observed rejected actual; its first A is expected here.
    try { await sql.close() } catch (cause: unknown) { if (cause !== A) throw cause }
    await guard.release()
  }
})
