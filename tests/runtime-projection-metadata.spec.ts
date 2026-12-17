import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { readBlockTag } from '../src/source/block-tag.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { measureFixedBlockReadings, measureCapturedModelContext } from '../src/measurement/fixed-context-readings.js'
import { ShutterProjectionMetadata } from '../src/source/shutter-context-projection.js'
import { nativeResult } from '../src/runtime/native-result.js'
import { fixedContextFixture } from './fixed-context-fixture.js'
import { maintenancePublicFixture } from './maintenance-public-fixture.js'
import { projectionHistoryGuard } from './projection-history-guard.js'

it('accepts synchronous source notifications through two actual Runtime prechecks while public observers reenter derived messages', async () => {
  const f = await maintenancePublicFixture()
  const denied: string[] = [], guard = projectionHistoryGuard(f.agent.session, denied)
  const contained: unknown[] = [], agentErrors: unknown[] = []
  const reentry: { eventSeq: number; rawEnd: number; visibleIds: readonly string[] }[] = []
  const descriptors = new Map(['eventAt', 'snapshotEvents', 'ownEvents'].map(name => [name, Object.getOwnPropertyDescriptor(f.agent.session, name)]))
  let primary: { readonly cause: unknown } | undefined
  let stopEarly: (() => void) | undefined, stopError: (() => void) | undefined
  try {
    // The Session is still pending: this ordinary observer predates Runtime construction.
    // SDK contains notification errors, so retain and assert them instead of mistaking a
    // later successful model response for successful source authentication.
    expect(f.ctx.shutter.readAdmissionStatus(f.agent.session)).toEqual({ kind: 'pending', enabled: true })
    stopEarly = f.ctx.on('session/event', (session, event) => {
      if (session !== f.agent.session) return
      try {
        const messages = guard(() => session.deriveMessages())
        reentry.push({ eventSeq: event.seq, rawEnd: session.seq, visibleIds: messages.map(message => message.id) })
      } catch (cause: unknown) { contained.push(cause); throw cause }
    })
    stopError = f.ctx.on('agent/error', ({ agent, error }) => { if (agent === f.agent) agentErrors.push(error) })
    await f.generate('First genuine managed input uses initialized narrow source metadata.')
    const first = (await f.overview()).quality.current!
    expect(first.inputTokens).toBeGreaterThan(0)
    await f.generate('A later ordinary precheck measures that same authenticated source protocol.')
    const overview = await f.overview()
    expect(f.ctx.shutter.readAdmissionStatus(f.agent.session)).toEqual({ kind: 'managed' })
    expect(overview.counts).toContainEqual(expect.objectContaining({ purpose: 'foreground', calls: 2, openCalls: 0 }))
    expect(f.trace).toEqual(['foreground', 'foreground'])
    expect(overview.quality.current!.activityId).toBeGreaterThan(first.activityId)
    expect(overview.quality.current!.basisActivityId).toBeGreaterThan(first.basisActivityId)
    expect(reentry.length).toBeGreaterThan(0)
    const start = f.events.find(event => {
      if (!isAppendSurfaceEvent(event)) return false
      const message = deriveEventMessage(event), tag = message === null ? undefined : readBlockTag(message)
      return tag?.kind === 'shutter-block-start' && tag.number === 1
    })
    if (start === undefined) throw new Error('Actual enrollment did not append start1')
    const witnessed = reentry.find(value => value.eventSeq === start.seq)
    expect(witnessed).toMatchObject({ rawEnd: start.seq + 1 })
    expect(witnessed!.visibleIds).toContain(start.type === 'user/message' ? start.data.id : undefined)
    expect(reentry.every(value => value.rawEnd === value.eventSeq + 1)).toBe(true)
    expect(contained).toEqual([]); expect(agentErrors).toEqual([]); expect(denied).toEqual([])
    for (const [name, descriptor] of descriptors) expect(Object.getOwnPropertyDescriptor(f.agent.session, name)).toEqual(descriptor)
    await writeFile(join(f.root, 'projection-metadata-runtime.json'), JSON.stringify({ firstMeasurement: first,
      denied, reentry, overview, events: f.events }, null, 2) + '\n')
  } catch (cause: unknown) { primary = { cause }; throw cause }
  finally {
    // Retire only this test's synchronous observers, then join the real host/IO actual.
    const errors = new Set<unknown>()
    for (const close of [() => stopEarly?.(), () => stopError?.(), () => f.dispose()]) {
      try { await close() } catch (cause: unknown) { errors.add(cause) }
    }
    if (errors.size !== 0) {
      if (primary !== undefined) errors.add(primary.cause)
      if (errors.size === 1) throw [...errors][0]
      throw new AggregateError([...errors], 'Runtime projection test and actual cleanup failed', primary === undefined ? undefined : { cause: primary.cause })
    }
  }
})

/** The hot meter's synchronous metadata/input preparation is exercised directly with an
 * owned instance. Runtime source acceptance above is proved by real successive SQL m_I,
 * not a private method spy or a claim that an async wrapper poisons its later continuation. */
it('measures the same fixed hot I under a local legacy-read guard and joins actual Native exit', async () => {
  const f = fixedContextFixture({ extraMembers: true, leadingHidden: true })
  const denied: string[] = [], guard = projectionHistoryGuard(f.session, denied)
  const meter = new ContextMeter(defaultArtifactPaths().meter)
  const metadata = new ShutterProjectionMetadata(f.input.rawPrefix)
  try {
    const operation = guard(() => measureCapturedModelContext(f.input.capture,
      metadata.capturePublic(f.session), f.input.controls, f.input.controlOverrides, meter))
    const hot = await nativeResult(operation)
    const cold = await nativeResult(measureFixedBlockReadings({ ...f.input, targets: [] }, meter))
    expect(hot).toEqual(cold.context)
    expect(hot.inputTokens).toBeGreaterThan(0)
    expect(denied).toEqual([])
  } finally { metadata.clear(); await meter.dispose() }
})
