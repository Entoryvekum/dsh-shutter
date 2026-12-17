import { testSession } from './test-session.js'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { setImmediate as immediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { observeMaintenance } from '../src/maintenance/maintenance-events.js'
import { MaintenanceTaskStopped } from '../src/maintenance/maintenance-task-stop.js'
import { activityId } from '../src/storage/primitives.js'
import { uiHostFixture } from './ui-host-fixture.js'

/** Real Cordis parallel notification joins its listeners. Observation never creates or
 * changes a SQL completion; these in-memory Sessions hold no persistence/resource handle. */
describe('maintenance work and notification failure ownership', () => {
  it.each(['work-error', 'clean-stop'] as const)('preserves original %s A and the actual notification rejection B after every listener retires', async mode => {
    const ctx = new Context(), signal = new AbortController(), reason = new Error('actual actor stop')
    signal.abort(reason)
    const A = mode === 'work-error' ? new Error('work failed A') : new MaintenanceTaskStopped(activityId(7), signal.signal, reason)
    const B = new Error('settled listener failed B'), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const operation = { session: testSession(SessionId('real-maintenance-observation')), reference: { kind: 'decision' as const, taskStartActivityId: activityId(7) } }
    const stops = [ctx.on('shutter/maintenance-settled', (received, completed) => { expect(received).toBe(operation); expect(completed).toBe(false); throw B }),
      ctx.on('shutter/maintenance-settled', async () => { entered.resolve(); await release.promise })]
    const actual = observeMaintenance(ctx, operation, async () => { throw A })
    let settled = false; void actual.then(() => { settled = true }, () => { settled = true })
    try {
      await entered.promise; await immediate(); expect(settled).toBe(false)
      release.resolve()
      const failure = await actual.then(() => null, cause => cause as unknown)
      expect(failure).toBeInstanceOf(AggregateError); expect(failure).not.toBeInstanceOf(MaintenanceTaskStopped)
      expect((failure as AggregateError).cause).toBe(A)
      const [original, notification] = (failure as AggregateError).errors as unknown[]
      expect(original).toBe(A); expect(notification).toBeInstanceOf(AggregateError)
      expect((notification as AggregateError).errors).toEqual([B])
      expect((notification as AggregateError).errors[0]).toBe(B)
    } finally { release.resolve(); await Promise.allSettled([actual]); stops.forEach(stop => stop()) }
  })

  it('propagates only the original work error when failed settlement observers succeed', async () => {
    const ctx = new Context(), A = new Error('work failed with successful observers'), outcomes: boolean[] = []
    const operation = { session: testSession(SessionId('maintenance-work-only')), reference: { kind: 'summary' as const, taskStartActivityId: activityId(9) } }
    const stop = ctx.on('shutter/maintenance-settled', (_operation, completed) => { outcomes.push(completed) })
    try { await expect(observeMaintenance(ctx, operation, async () => { throw A })).rejects.toBe(A); expect(outcomes).toEqual([false]) }
    finally { stop() }
  })

  it.each([true, false])('preserves successful work and its actual completed=%s observation', async completed => {
    const ctx = new Context(), result = Object.freeze({ accepted: true }), operation = { session: testSession(SessionId('maintenance-success')), reference: { kind: 'summary' as const, taskStartActivityId: activityId(11) } }
    const outcomes: boolean[] = [], stop = ctx.on('shutter/maintenance-settled', (received, value) => { expect(received).toBe(operation); outcomes.push(value) })
    try { await expect(observeMaintenance(ctx, operation, async () => result, value => { expect(value).toBe(result); return completed })).resolves.toBe(result); expect(outcomes).toEqual([completed]) }
    finally { stop() }
  })

  it('propagates the actual successful-settlement rejection without inventing a work failure', async () => {
    const ctx = new Context(), B = new Error('successful settlement listener failed'), operation = { session: testSession(SessionId('maintenance-notification-only')), reference: { kind: 'summary' as const, taskStartActivityId: activityId(13) } }
    const stop = ctx.on('shutter/maintenance-settled', (_operation, completed) => { expect(completed).toBe(true); throw B })
    try { const failure = await observeMaintenance(ctx, operation, async () => 'committed elsewhere').then(() => null, cause => cause as unknown)
      expect(failure).toBeInstanceOf(AggregateError); expect((failure as AggregateError).errors).toEqual([B]); expect((failure as AggregateError).cause).toBeUndefined()
    } finally { stop() }
  })

  it('does not issue work after its started notification has failed', async () => {
    const ctx = new Context(), B = new Error('started listener failed'), operation = { session: testSession(SessionId('maintenance-not-started')), reference: { kind: 'summary' as const, taskStartActivityId: activityId(15) } }
    const work = vi.fn(async () => 'not issued'), settled = vi.fn()
    const stops = [ctx.on('shutter/maintenance-started', () => { throw B }), ctx.on('shutter/maintenance-settled', settled)]
    try { const failure = await observeMaintenance(ctx, operation, work).then(() => null, cause => cause as unknown)
      expect((failure as AggregateError).errors).toEqual([B]); expect(work).not.toHaveBeenCalled()
      expect(settled).toHaveBeenCalledExactlyOnceWith(operation, false)
    } finally { stops.forEach(stop => stop()) }
  })

  it('retires the actual UI running observation when another started listener rejects, without issuing work', async () => {
    const f = await uiHostFixture(), B = new Error('another started listener failed')
    const work = vi.fn(async () => 'must never execute')
    const operation = { session: f.session, reference: { kind: 'summary' as const, taskStartActivityId: activityId(19) } }
    let observed = false
    const stop = f.ctx.on('shutter/maintenance-started', () => {
      observed = f.ui.snapshot().activities.some(activity => activity.reference.taskStartActivityId === activityId(19))
      throw B
    })
    try {
      const failure = await observeMaintenance(f.ctx, operation, work).then(() => undefined, cause => cause)
      expect(observed).toBe(true); expect(work).not.toHaveBeenCalled()
      expect(failure.errors).toEqual([B]); expect(f.ui.snapshot().activities).toEqual([])
    } finally { stop(); await f.close() }
  })

  it('retires observation and preserves a failed completion projection without claiming the work was uncommitted', async () => {
    const ctx = new Context(), A = new Error('completion observation failed'), completed: boolean[] = []
    const operation = { session: testSession(SessionId('maintenance-projection-failed')), reference: { kind: 'summary' as const, taskStartActivityId: activityId(21) } }
    const work = vi.fn(async () => 'actual committed value')
    const stop = ctx.on('shutter/maintenance-settled', (_operation, value) => { completed.push(value) })
    try {
      await expect(observeMaintenance(ctx, operation, work, () => { throw A })).rejects.toBe(A)
      expect(work).toHaveBeenCalledOnce(); expect(completed).toEqual([false])
    } finally { stop() }
  })
})
