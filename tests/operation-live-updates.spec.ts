import { LlmError } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import type { ShutterStartup } from '../src/runtime/startup.js'
import type { MaintenanceOperation } from '../src/maintenance/maintenance-events.js'
import type { UISnapshot } from '../src/ui/protocol.js'
import { UISnapshotSchema } from '../src/ui/protocol.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { createUIRemoteClient } from './ui-remote-client-fixture.js'
import { maintenancePublicFixture, beginRecoveryRequest } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof maintenancePublicFixture>>

/** Actual Gateway/Remote wire; the same subscription stays connected across each operation. */
async function watch(f: Fixture) {
  const client = await createUIRemoteClient(f.ctx)
  const stream = client.remote.$stream<UISnapshot>({
    name: 'operation-live', open: signal => client.remote.shutterUI.watch(signal),
    ended: () => new Error('Operation observation ended'),
  })
  const iterator = stream[Symbol.asyncIterator]()
  const initial = await iterator.next(); initial.value!.accept()
  return { client, iterator, async close() { try { await stream.dispose() } finally { await client.fiber.dispose() } } }
}

it('publishes a real compression from before adoption through committed completion to one existing Remote subscription', async test => {
  const f = await maintenancePublicFixture({ fixedCost: 1, uiTransport: true })
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const started: MaintenanceOperation[] = [], settled: { operation: MaintenanceOperation; completed: boolean }[] = []
  const stops = [f.ctx.on('shutter/maintenance-started', operation => {
    if (operation.session === f.agent.session && operation.reference.kind === 'compression') started.push(operation)
  }), f.ctx.on('shutter/maintenance-settled', (operation, completed) => {
    if (operation.session === f.agent.session && operation.reference.kind === 'compression') settled.push({ operation, completed })
  })]
  let remote: Awaited<ReturnType<typeof watch>> | undefined, actual: Promise<unknown> | undefined
  let stopSql: (() => void) | undefined
  try {
    await f.seed(); remote = await watch(f)
    let held = false
    stopSql = f.sql.watch({ beforeSend: async command => {
      if (command.kind !== 'adopt-before' || held) return
      held = true; entered.resolve(); await permit.promise
    } })
    f.ctx.shutter.requestRollover(f.agent.session)
    actual = f.generate('A genuine request applies its accepted compression')
    await waitForExecution(entered.promise, test.signal)
    // Check the producer before awaiting a frame: a missing notice fails immediately.
    expect(started).toHaveLength(1); expect(settled).toEqual([])
    const running = await remote.iterator.next()
    expect(running.value!.value.activities).toContainEqual(expect.objectContaining({
      owner: f.agent.id, reference: started[0]!.reference, status: 'running',
    }))
    expect(running.value!.value.footers).toContainEqual(expect.objectContaining({ owner: f.agent.id, state: 'working' }))
    running.value!.accept()
    permit.resolve(); await actual
    expect(settled).toEqual([{ operation: started[0], completed: true }])
    const task = (await f.decisions()).find(task => task.compression !== null)!
    expect(started[0]!.reference).toEqual({ kind: 'compression', taskStartActivityId: task.startActivityId,
      decisionActivityId: task.compression!.decisionActivityId })
    expect(task.compression!.completion).not.toBeNull()
    const finished = await remote.iterator.next()
    expect(finished.value!.value.activities).toEqual([]); finished.value!.accept()
  } finally {
    permit.resolve(); stopSql?.(); await Promise.allSettled([actual])
    try { await remote?.close() } finally { stops.forEach(stop => stop()); await f.dispose() }
  }
})

it('replaces the waiting-for-request message when that same real recovery starts, before other maintenance can publish', async test => {
  const f = await maintenancePublicFixture({ uiTransport: true })
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const statuses: ReturnType<ShutterStartup['readExecutionStatus']>[] = [], running: Promise<unknown>[] = []
  let remote: Awaited<ReturnType<typeof watch>> | undefined
  let stopSilence: (() => void) | undefined, stopState: (() => void) | undefined, stopSql: (() => void) | undefined
  try {
    await f.seed()
    stopSilence = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
    f.setHook(async (_request, kind) => { if (kind === 'preparation') throw new LlmError('Controlled summary failure', 'AUTH') })
    f.ctx.shutter.requestRollover(f.agent.session); await f.generate('A genuine model failure is silenced')
    expect((await f.overview()).maintenance.mode).toBe('silenced')
    stopSilence(); stopSilence = undefined; f.setHook(undefined); f.selectModel('cheap')
    remote = await watch(f)
    const startup = f.ctx.shutter as ShutterStartup
    stopState = f.ctx.on('shutter/maintenance-state-changed', session => {
      if (session === f.agent.session) statuses.push(startup.readExecutionStatus(session))
    })
    let held = false
    stopSql = f.sql.watch({ beforeSend: async command => {
      if (command.kind !== 'read-overview' || held) return
      held = true; entered.resolve(); await permit.promise
    } })
    const retry = remote.client.remote.shutterUI.retry(f.agent.id); running.push(retry)
    const pending = await remote.iterator.next()
    expect(pending.value!.value.footers).toContainEqual(expect.objectContaining({ owner: f.agent.id,
      state: 'retrying', message: '已登记恢复，将在下一次请求开始时执行' }))
    pending.value!.accept()
    const request = beginRecoveryRequest(f); running.push(request)
    await waitForExecution(entered.promise, test.signal)
    expect(statuses.at(-1)).toMatchObject({ retryActive: true, retryWaitingForRequest: false })
    const executing = await remote.iterator.next()
    const snapshot = UISnapshotSchema.parse(executing.value!.value)
    expect(snapshot.footers.find(footer => footer.owner === f.agent.id))
      .toMatchObject({ state: 'retrying', retryActive: true })
    expect(snapshot.footers.find(footer => footer.owner === f.agent.id)?.message).toBeUndefined()
    executing.value!.accept()
    permit.resolve(); expect((await retry).ok).toBe(true); await request
    expect((await f.overview()).maintenance.mode).toBe('normal')
    expect(statuses.at(-1)).toMatchObject({ retryActive: false, retryWaitingForRequest: false })
  } finally {
    permit.resolve(); stopSql?.(); stopSilence?.(); stopState?.()
    await Promise.allSettled(running)
    try { await remote?.close() } finally { await f.dispose() }
  }
})
