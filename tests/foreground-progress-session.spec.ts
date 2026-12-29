import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../src/runtime/execution.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import type { ActivityId } from '../src/storage/primitives.js'
import type { StoreClosure } from '../src/storage/core/file-resource.js'
import { maintenancePublicFixture } from './maintenance-public-fixture.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'

type Fixture = Awaited<ReturnType<typeof maintenancePublicFixture>>

/** Independent read-only observation, after the actual public reader's ordered SQL action.
 * No facts, results, Native IO or resource ownership are substituted by this helper. */
async function database(f: Fixture) {
  const root = await readStorageRoot(f.config.storageRoot)
  if (root === undefined) throw new Error('Actual foreground lost its managed root')
  return new DatabaseSync(sessionPaths(root, f.agent.id).databasePath, { readOnly: true })
}

it.for([false, true])('keeps public SQL readers available while real foreground input Native waits (outer cache=%s)', async (cached, test) => {
  const owners: NativeOwnerConstruction[] = []
  const observation = observeLoaderNativeOwners(owner => owners.push(owner))
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const lateEntered = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let f: Fixture | undefined, generation: Promise<void> | undefined
  let stop: (() => void) | undefined, wire: (() => void) | undefined
  let fixed: string | undefined, inspections = 0, lateSeq: number | undefined
  try {
    f = await maintenancePublicFixture()
    const fixture = f
    const native = owners.find(owner => owner.kind === 'meter')
    if (native?.kind !== 'meter') throw new Error('Actual foreground has no Native owner')
    const inspect = native.owner.inspect
    vi.spyOn(native.owner, 'inspect').mockImplementation(function(this: ContextMeter, ...args) {
      const actual = Reflect.apply(inspect, this, args)
      inspections++
      fixed = JSON.stringify(args[0])
      return Object.assign(actual.then(async value => {
        await actual.actual; entered.resolve(); await permit.promise; return value
      }), { actual: actual.actual })
    })
    if (cached) stop = f.ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== fixture.agent.id || request.purpose !== undefined) return next()
      next() // Construct the real Source; the external cache never pulls its lower iterator.
      return (async function* () {
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'real outer cached answer' } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    }, { prepend: true })
    wire = f.sql.watch({ beforeSend(command) {
      if (command.kind === 'begin-foreground-call') started.resolve()
      if (command.kind === 'accept-raw' && lateSeq !== undefined
        && (command.input.event as { seq: number }).seq === lateSeq) lateEntered.resolve()
    } })
    generation = f.generate('The fixed real foreground input.')
    await waitForExecution(entered.promise, test.signal)
    const original = fixed
    const late = f.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'Later original cannot enter the fixed send.' }] }), { surfaceOp: 'append' })
    lateSeq = late.seq
    if (!cached) await waitForExecution(lateEntered.promise, test.signal)
    await waitForExecution(f.overview(), test.signal)
    const readers = findStorageOwnerForAgent(f.agent)?.readRuntime()
    if (readers === undefined) throw new Error('Actual foreground has no published readers')
    await expect(waitForExecution(readers.fetchBlock({ number: 1, detail: 'raw' }), test.signal))
      .rejects.toThrow('No matching historical tag')
    const db = await database(f)
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0)
      const accepted = db.prepare('SELECT seq FROM raw_events WHERE seq=?').get(late.seq)
      if (cached) expect(accepted).toBeUndefined()
      else expect(accepted).toBeDefined()
    } finally { db.close() }
    expect(f.adapter.requests).toHaveLength(0)
    expect(fixed).toBe(original); expect(fixed).not.toContain('Later original')
    permit.resolve(); await waitForExecution(generation, test.signal)
    await waitForExecution(started.promise, test.signal)
    await f.stop() // Joins actual Native/end/entry and accepted raw, not only SDK idle.
    expect(inspections).toBe(1)
    const cold = await database(f)
    try {
      const starts = cold.prepare('SELECT startActivityId,endActivityId FROM foreground_requests').all()
      expect(starts).toHaveLength(1); expect(starts[0]!.endActivityId).not.toBeNull()
      expect(cold.prepare('SELECT seq FROM raw_events WHERE seq=?').get(late.seq)).toBeDefined()
      expect(cold.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { cold.close() }
    expect(f.adapter.requests).toHaveLength(cached ? 0 : 1)
  } finally {
    permit.resolve()
    try { await generation } finally {
      stop?.(); wire?.()
      try { await f?.dispose() } finally { observation.restore() }
    }
  }
})

it('accepts real foreground raw/end and later ordinary raw while local output Native is pending, then cold-reads the same completed bill', async (test) => {
  const owners: NativeOwnerConstruction[] = []
  const observation = observeLoaderNativeOwners(owner => owners.push(owner))
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const lateEntered = Promise.withResolvers<void>()
  let f: Fixture | undefined, generation: Promise<void> | undefined
  let wire: (() => void) | undefined, armed = false, gated = false, lateSeq: number | undefined
  let start: ActivityId | undefined
  try {
    f = await maintenancePublicFixture()
    const native = owners.find(owner => owner.kind === 'meter')
    if (native?.kind !== 'meter') throw new Error('Actual foreground has no Native owner')
    const count = native.owner.countOutput
    vi.spyOn(native.owner, 'countOutput').mockImplementation(function(this: ContextMeter, ...args) {
      const actual = Reflect.apply(count, this, args)
      if (!armed || gated) return actual
      gated = true
      return Object.assign(actual.then(async value => {
        await actual.actual; entered.resolve(); await permit.promise; return value
      }), { actual: actual.actual })
    })
    wire = f.sql.watch({ beforeSend(command) {
      if (command.kind === 'finish-foreground-call') { armed = true; start = command.input.startActivityId }
      if (command.kind === 'accept-raw' && lateSeq !== undefined
        && (command.input.event as { seq: number }).seq === lateSeq) lateEntered.resolve()
    } })
    generation = f.generate('Actual output must not hold the SQL acceptance lane.')
    await waitForExecution(entered.promise, test.signal)
    const late = f.agent.session.append('request/context', { provider: 'startup-test', model: 'fixed' })
    lateSeq = late.seq
    await waitForExecution(lateEntered.promise, test.signal)
    const details = await waitForExecution(f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'call', startActivityId: start! }), test.signal)
    expect(details.calls).toHaveLength(1)
    expect(details.calls[0]!.end).not.toBeNull()
    expect(details.calls[0]!.provider).not.toBeNull()
    expect(details.calls[0]!.local).toBeNull()
    expect(details.calls[0]!.pendingCalculations).toEqual(['local'])
    const db = await database(f)
    try { expect(db.prepare('SELECT seq FROM raw_events WHERE seq=?').get(late.seq)).toBeDefined() }
    finally { db.close() }
    permit.resolve(); await waitForExecution(generation, test.signal)
    await f.stop()
    const cold = await database(f)
    try {
      expect(cold.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
      expect(cold.prepare('SELECT COUNT(*) n FROM local_measurements WHERE kind=\'call\'').get()!.n).toBe(1)
      expect(cold.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { cold.close() }
  } finally {
    permit.resolve()
    try { await generation } finally {
      wire?.()
      try { await f?.dispose() } finally { observation.restore() }
    }
  }
})

it('joins the preceding Source actual before a genuine same-step retry even when its independent output calculation is delayed', async (test) => {
  const owners: NativeOwnerConstruction[] = []
  const observation = observeLoaderNativeOwners(owner => owners.push(owner))
  const calculating = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  const retryRequest = Promise.withResolvers<void>()
  let f: Fixture | undefined, generation: Promise<void> | undefined
  let wire: (() => void) | undefined, stopRequest: (() => void) | undefined, stopRetry: (() => void) | undefined
  let armed = false, gated = false, calls = 0, requests = 0
  const steps: { turn: number; step: number }[] = []
  try {
    f = await maintenancePublicFixture()
    const fixture = f, native = owners.find(owner => owner.kind === 'meter')
    if (native?.kind !== 'meter') throw new Error('Actual retry has no Native owner')
    const count = native.owner.countOutput
    vi.spyOn(native.owner, 'countOutput').mockImplementation(function(this: ContextMeter, ...args) {
      const actual = Reflect.apply(count, this, args)
      if (!armed || gated) return actual
      gated = true
      return Object.assign(actual.then(async value => {
        await actual.actual; calculating.resolve(); await permit.promise; return value
      }), { actual: actual.actual })
    })
    wire = f.sql.watch({ beforeSend(command) { if (command.kind === 'finish-foreground-call') armed = true } })
    f.setHook(async (_request, kind) => {
      if (kind !== 'foreground') throw new Error('A short retry must not run maintenance')
      const first = ++calls === 1
      return (async function* () {
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: first ? 'actual failed partial output' : 'actual retry output' } }
        yield { type: 'usage' as const, usage: { inputTokens: 7, outputTokens: 2 } }
        if (first) throw LlmError.fromFailure({message:'Actual retryable public source failure', code:'network'})
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    })
    stopRequest = f.ctx.on('agent/request', (input, next) => {
      if (input.agent === fixture.agent && ++requests === 2) retryRequest.resolve()
      return next()
    }, { prepend: true })
    stopRetry = f.ctx.on('agent/request-finish', async ({ agent, turn, step, reason }, next) => {
      if (reason.kind !== 'error' || agent !== fixture.agent) return next()
      steps.push({ turn, step }); return { kind: 'retry' as const }
    })
    generation = f.generate('Actual same-step retry must join its preceding owner.')
    await waitForExecution(calculating.promise, test.signal)
    await waitForExecution(retryRequest.promise, test.signal)
    await waitForExecution(f.overview(), test.signal)
    expect(calls).toBe(1)
    expect(steps).toHaveLength(1)
    permit.resolve(); await waitForExecution(generation, test.signal)
    await f.stop()
    expect(calls).toBe(2)
    const db = await database(f)
    try {
      const starts = db.prepare('SELECT startActivityId,endActivityId FROM foreground_requests ORDER BY startActivityId').all()
      expect(starts).toHaveLength(2)
      expect(starts[0]!.endActivityId).not.toBeNull(); expect(starts[1]!.endActivityId).not.toBeNull()
      expect(starts[0]!.startActivityId).not.toBe(starts[1]!.startActivityId)
      expect(db.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get()!.n).toBe(0)
    } finally { db.close() }
  } finally {
    permit.resolve()
    try { await generation } finally {
      stopRequest?.(); stopRetry?.(); wire?.()
      try { await f?.dispose() } finally { observation.restore() }
    }
  }
})

it('detaches its actual Source/SQL resources without waiting for an unpulled outer cache to finish its SDK response', async (test) => {
  const ready = Promise.withResolvers<void>(), outer = Promise.withResolvers<void>()
  const drained = Promise.withResolvers<StoreClosure>()
  let f: Fixture | undefined, generation: Promise<void> | undefined, detach: Promise<void> | undefined
  let stop: (() => void) | undefined, notice: (() => void) | undefined, wire: (() => void) | undefined
  let start: ActivityId | undefined
  try {
    f = await maintenancePublicFixture()
    const fixture = f
    notice = f.ctx.on('shutter/runtime-read-change', changed => {
      if (changed.kind === 'committed' && changed.sessionId === fixture.agent.id
        && changed.change.kind === 'foreground-request-start') { start = changed.change.activityId; ready.resolve() }
    })
    stop = f.ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== fixture.agent.id || request.purpose !== undefined) return next()
      next() // The actual Shutter Source/start exists; the lower adapter is never pulled.
      return (async function* () {
        await outer.promise
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'External cached answer after Shutter detached.' } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    }, { prepend: true })
    generation = f.generate('External cache has no issued Shutter downstream operation.')
    await waitForExecution(ready.promise, test.signal)
    const owner = findStorageOwnerForAgent(f.agent)
    if (owner === undefined) throw new Error('Real Source lost its original owner')
    wire = f.sql.watch({ beforeSend(command) {
      if (command.kind !== 'close') return
      const closing = owner.bindingDrain
      if (closing === undefined) throw new Error('Actual SQL close has no owned Binding drain')
      void closing.then(drained.resolve, drained.reject)
    } })
    const entry = [...f.ctx.loader.entries()].find(value => value.options.id === 'shutter')
    if (entry === undefined) throw new Error('Actual Loader has no Shutter entry')
    detach = (async () => { await entry.update({ disabled: true }); await fixture.ctx.loader.await() })()
    await waitForExecution(detach, test.signal)
    expect(await waitForExecution(drained.promise, test.signal)).toEqual({ release: 'released', errors: [] })
    wire?.(); wire = undefined
    expect(f.ctx.agents.get(f.agent.id)).toBe(f.agent)
    expect(f.adapter.requests).toHaveLength(0)
    const db = await database(f)
    try {
      expect(db.prepare('SELECT endActivityId FROM foreground_requests').all()).toEqual([{ endActivityId: null }])
      expect(db.prepare('SELECT COUNT(*) n FROM local_measurements WHERE kind=\'call\'').get()!.n).toBe(0)
    } finally { db.close() }
    outer.resolve(); await waitForExecution(generation, test.signal)
    expect(f.agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(true)
    await entry.update({ disabled: false }); await f.ctx.loader.await()
    const reopened = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'call', startActivityId: start! })
    expect(reopened.calls).toHaveLength(1)
    expect(reopened.calls[0]!.end).toBeNull()
    expect(reopened.calls[0]!.local).toBeNull(); expect(reopened.calls[0]!.provider).toBeNull()
    expect((await f.overview()).acceptedRawEnd).toBe(f.agent.session.seq)
    expect((await f.overview()).counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 1, unassociatedSettlements: 1 }))
    expect(f.adapter.requests).toHaveLength(0)
  } finally {
    outer.resolve()
    try { await generation; await detach } finally { stop?.(); notice?.(); wire?.(); await f?.dispose() }
  }
})

it('reads an archived committed prefix while a newer public reference read and cached raw are ahead of SQL acceptance', async (test) => {
  const owners: NativeOwnerConstruction[] = []
  const observation = observeLoaderNativeOwners(owner => owners.push(owner))
  const entered = Promise.withResolvers<void>(), permit = Promise.withResolvers<void>()
  let f: Fixture | undefined, generation: Promise<void> | undefined
  let stop: (() => void) | undefined
  try {
    f = await maintenancePublicFixture()
    await f.seed()
    const fixture = f, native = owners.find(owner => owner.kind === 'meter')
    if (native?.kind !== 'meter') throw new Error('Actual archive has no Native owner')
    expect((await f.blocks()).some(block => block.sealActivityId !== null)).toBe(true)
    const inspect = native.owner.inspect
    vi.spyOn(native.owner, 'inspect').mockImplementation(function(this: ContextMeter, ...args) {
      const actual = Reflect.apply(inspect, this, args)
      return Object.assign(actual.then(async value => {
        await actual.actual; entered.resolve(); await permit.promise; return value
      }), { actual: actual.actual })
    })
    stop = f.ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== fixture.agent.id || request.purpose !== undefined) return next()
      next()
      return (async function* () {
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'Cached public response remains outside the committed archive cut.' } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    }, { prepend: true })
    generation = f.generate('Actual archive reader must not wait for the newer pending start.')
    await waitForExecution(entered.promise, test.signal)
    const view = await f.overview()
    expect(view.acceptedRawEnd).toBeLessThan(f.agent.session.seq)
    const readers = findStorageOwnerForAgent(f.agent)?.readRuntime()
    if (readers === undefined) throw new Error('Actual archive lost its published reader')
    const archived = await waitForExecution(readers.fetchBlock({ number: 1, detail: 'raw' }), test.signal)
    if (archived.detail !== 'raw') throw new Error('Actual fetch returned another representation')
    expect(JSON.stringify(archived.messages)).toContain('UNIQUE RAW BLOCK')
    expect(JSON.stringify(archived.messages)).not.toContain('Cached public response remains outside')
    permit.resolve(); await generation
  } finally {
    permit.resolve()
    try { await generation } finally { stop?.(); try { await f?.dispose() } finally { observation.restore() } }
  }
})
