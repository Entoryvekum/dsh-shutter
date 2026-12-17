import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { waitForExecution } from '../src/runtime/execution.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import type { AcceptPrecheck } from '../src/storage/accounting/context-types.js'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import { maintenancePublicFixture } from './maintenance-public-fixture.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'
import { readCommittedView } from './runtime-read-change-fixture.js'

it.for([false, true])('accepts background/source/readers during actual precheck calculation and preserves fixed input through cancellation=%s and reopen', async (cancelled, test) => {
  const owners: NativeOwnerConstruction[] = []
  const observation = observeLoaderNativeOwners(owner => owners.push(owner))
  const background = Promise.withResolvers<void>(), releaseBackground = Promise.withResolvers<void>()
  const calculating = Promise.withResolvers<void>(), releaseCalculation = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  let f: Awaited<ReturnType<typeof maintenancePublicFixture>> | undefined
  let reopened: typeof f
  let generation: Promise<void> | undefined
  let stop: (() => void) | undefined, stopWire: (() => void) | undefined
  let armed = false, captureCut: number | undefined, accepted: AcceptPrecheck | undefined
  const agentErrors: unknown[] = []
  try {
    f = await maintenancePublicFixture({ seedRepetitions: 11000 })
    const fixture = f
    f.ctx.on('agent/error', ({ agent, error }) => { if (agent === fixture.agent) agentErrors.push(error) })
    stop = f.ctx.on('shutter/maintenance-settled', operation => {
      if (operation.session === fixture.agent.session && operation.reference.kind === 'summary') settled.resolve()
    })
    f.setHook(async (_request, kind) => {
      if (kind === 'preparation') { background.resolve(); await releaseBackground.promise }
    })
    await f.seed(); await waitForExecution(background.promise, test.signal)
    const [owned] = owners.filter(owner => owner.kind === 'meter')
    if (owned?.kind !== 'meter') throw new Error('Actual Runtime has no owned Native meter')
    const meter = owned.owner, count = meter.countRequest
    vi.spyOn(meter, 'countRequest').mockImplementation(function (this: ContextMeter, ...input) {
      const native = Reflect.apply(count, this, input)
      if (!armed) return native
      armed = false
      // Real production Native input, count and actual are unchanged. Only delivery of this
      // calculation's result is controlled; the Native owner remains available to background IO.
      return Object.assign(native.then(async value => {
        await native.actual
        captureCut = fixture.agent.session.seq
        calculating.resolve()
        await releaseCalculation.promise
        return value
      }), { actual: native.actual })
    })
    stopWire = f.sql.watch({ beforeSend(command) {
      if (captureCut !== undefined && accepted === undefined && command.kind === 'accept-precheck')
        accepted = structuredClone(command.input)
    } })
    const foregrounds = f.trace.filter(kind => kind === 'foreground').length
    armed = true
    generation = f.generate('This real request waits for its own fixed calculation only.')
    await waitForExecution(calculating.promise, test.signal)
    const later = f.agent.session.append('request/context', { provider: 'startup-test', model: 'fixed' })
    await readCommittedView(f.ctx, f.agent.id, () => fixture.overview(),
      view => view.acceptedRawEnd >= later.seq + 1, test.signal)
    const root = await readStorageRoot(f.config.storageRoot)
    if (root === undefined) throw new Error('Actual managed root disappeared')
    const paths = sessionPaths(root, f.agent.id)
    const db = new DatabaseSync(paths.databasePath, { readOnly: true, readBigInts: true })
    let laterActivity: bigint
    try {
      const raw = db.prepare('SELECT activityId,eventType FROM raw_events WHERE seq=?').get(later.seq)!
      expect(raw.eventType).toBe('request/context')
      laterActivity = raw.activityId as bigint
    } finally { db.close() }
    expect(accepted).toBeUndefined()
    releaseBackground.resolve()
    await waitForExecution(settled.promise, test.signal)
    expect((await waitForExecution(f.overview(), test.signal)).statistics.summarizedBlocks).toBe(1)
    const summaries = await f.summaries()
    expect(summaries[0]!.endActivityId).not.toBeNull()
    expect(f.trace.filter(kind => kind === 'foreground')).toHaveLength(foregrounds)
    if (cancelled) f.agent.cancel({ kind: 'user' })
    releaseCalculation.resolve()
    await waitForExecution(generation, test.signal)
    expect(agentErrors).toEqual([])
    expect(f.ctx.shutter.readAdmissionStatus(f.agent.session)).toEqual({ kind: 'managed' })
    expect(f.trace.filter(kind => kind === 'foreground')).toHaveLength(foregrounds + (cancelled ? 0 : 1))
    await f.stop() // Idle/cancellation is not a Source/SQL actual-exit proof for an independent reader.
    expect(accepted).toBeDefined()
    expect(BigInt(accepted!.context.basisActivityId)).toBeLessThan(laterActivity)
    const after = new DatabaseSync(paths.databasePath, { readOnly: true, readBigInts: true })
    let reading
    try {
      reading = after.prepare("SELECT * FROM local_measurements WHERE kind='context' AND basisActivityId=? AND dependsOnActivityId=? ORDER BY activityId LIMIT 1")
        .get(accepted!.context.basisActivityId, accepted!.context.dependsOnActivityId)
      expect(reading).toBeDefined()
      expect(after.prepare('SELECT seq FROM raw_events WHERE activityId=?').get(accepted!.context.dependsOnActivityId)!.seq)
        .toBe(BigInt(captureCut! - 1))
    } finally { after.close() }
    reopened = await maintenancePublicFixture({ root: f.root, resume: true })
    expect(await reopened.summaries()).toEqual(summaries)
    expect(reopened.trace).toEqual([])
    const cold = new DatabaseSync(paths.databasePath, { readOnly: true, readBigInts: true })
    try { expect(cold.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(reading!.activityId!)).toEqual(reading) }
    finally { cold.close() }
  } finally {
    releaseBackground.resolve(); releaseCalculation.resolve()
    try {
      await generation
    } finally {
      stop?.(); stopWire?.()
      try { await reopened?.dispose() } finally {
        try { await f?.dispose() } finally { observation.restore() }
      }
    }
  }
})
