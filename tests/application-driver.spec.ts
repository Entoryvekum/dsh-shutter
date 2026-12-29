import { DatabaseSync } from 'node:sqlite'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { readApplicationTargetRange } from '../src/measurement/application-input-readings.js'
import {
  buildReplacementCarrier,
  readShutterReplacement,
} from '../src/source/replacement-carrier.js'
import {
  reconstructPrefixSurface,
  restorePrefixRequestControls,
} from '../src/call/call-input-reconstruction.js'
import { nativeRequestControls } from '../src/call/request-controls.js'
import {
  readShutterProjectionSource,
  projectShutterContext,
} from '../src/source/shutter-context-projection.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { blockNumber, rawCut } from '../src/storage/primitives.js'
import { applicationDriverFixture as fixture } from './application-driver-fixture.js'
import { duringApplicationRequest as duringRequest } from './application-request-fixture.js'
import type { MaintenanceOperation } from '../src/maintenance/maintenance-events.js'

const { SessionStore } = (await import(
  new URL('../dist/storage/session-store.js', import.meta.url).href
)) as typeof import('../src/storage/session-store.js')
const { installStorageOwner, claimStorageBinding } = (await import(
  new URL('../dist/storage/core/owner.js', import.meta.url).href
)) as typeof import('../src/storage/core/owner.js')
const { tryAcquireTargetGuard } = (await import(
  new URL('../dist/storage/core/target-guard.js', import.meta.url).href
)) as typeof import('../src/storage/core/target-guard.js')
const user = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(
    () => {
      state.settled = true
    },
    () => {
      state.settled = true
    },
  )
  return state
}

/** Observe this real Driver's lexical executions; SQL remains its only completion authority. */
function observations(f: Awaited<ReturnType<typeof fixture>>) {
  const started: MaintenanceOperation[] = []
  const settled: { operation: MaintenanceOperation; completed: boolean }[] = []
  const stops = [f.ctx.on('shutter/maintenance-started', operation => {
    if (operation.session === f.handle.agent.session && operation.reference.kind === 'compression') started.push(operation)
  }), f.ctx.on('shutter/maintenance-settled', (operation, completed) => {
    if (operation.session === f.handle.agent.session && operation.reference.kind === 'compression') settled.push({ operation, completed })
  })]
  return { started, settled, close: () => stops.forEach(stop => stop()) }
}

describe('actual authorized application driver', () => {
  it.each(['fulfilled', 'rejected'] as const)(
    'requires %s public read close proof before before-adoption or replacement',
    async (proof) => {
      const f = await fixture(['reduced']),
        entered = Promise.withResolvers<void>(),
        deliver = Promise.withResolvers<void>()
      const B = new Error('actual application public close rejected')
      const notices = observations(f)
      let actual: Promise<unknown> | undefined,
        draining: ReturnType<typeof f.binding.drain> | undefined
      try {
        const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
        vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
          const handle = await original(...args),
            close = handle.close.bind(handle)
          handle.close = async () => {
            entered.resolve()
            await deliver.promise
            await close()
            if (proof === 'rejected') throw B // Private delegate completion is not public release proof.
          }
          return handle
        })
        const adopt = vi.spyOn(f.binding.store, 'adoptBefore'),
          append = vi.spyOn(f.handle.agent.session, 'append')
        const close = vi.spyOn(f.binding.store, 'close')
        actual = f.driver.run(f.intake, f.controls, f.d, { turn: 1, step: 1 }, undefined, undefined)
        const outcome = actual.then(
          (value) => ({ value }),
          (cause) => ({ cause }),
        )
        await Promise.race([
          entered.promise,
          actual.then(() => {
            throw new Error('Application missed actual public close gate')
          }),
        ])
        const caller = new AbortController(),
          reason = new Error('application waiter stopped during public close')
        const waiter = waitForExecution(actual, caller.signal)
        caller.abort(reason)
        await expect(waiter).rejects.toBe(reason)
        const completed = pending(actual)
        if (proof === 'fulfilled') draining = f.binding.drain()
        expect(completed.settled).toBe(false)
        expect(notices.started).toHaveLength(1)
        expect(notices.settled).toEqual([])
        expect(adopt).not.toHaveBeenCalled()
        expect(append).not.toHaveBeenCalled()
        expect(close).not.toHaveBeenCalled()
        deliver.resolve()
        const result = await outcome
        expect(result).toHaveProperty('cause')
        expect(notices.settled).toEqual([{ operation: notices.started[0], completed: false }])
        if (proof === 'rejected') expect('cause' in result ? result.cause : undefined).toBe(B)
        const closure = await (draining ?? f.binding.drain())
        expect(closure.release).toBe(proof === 'rejected' ? 'unproven' : 'released')
        if (proof === 'rejected') expect(closure.errors).toContain(B)
        expect(adopt).not.toHaveBeenCalled()
        expect(append).not.toHaveBeenCalled()
        const sql = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          expect(
            sql
              .prepare(
                'SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?',
              )
              .get(f.d),
          ).toEqual({ beforeMeasurementActivityId: null, beforeAdoptionActivityId: null })
          expect(sql.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0)
          expect(sql.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(1)
        } finally {
          sql.close()
        }
        if (proof === 'rejected') {
          expect(f.faults).toEqual([B])
          expect(() =>
            claimStorageBinding(f.owner, (held) =>
              SessionStore.open({ guard: held, meterSignature: 'actual-application-meter' }),
            ),
          ).toThrow('occupied')
          await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({
            name: 'TargetGuardBusyError',
          })
        } else expect(f.faults).toEqual([])
      } finally {
        deliver.resolve()
        await Promise.allSettled([actual, draining])
        notices.close()
        await f.close()
      }
    },
  )

  it.each(['fulfilled', 'mapping-error', 'same-cause'] as const)(
    'joins already issued before Native (%s) and stops new operations without masking an independent failure',
    async (outcome) => {
      const f = await fixture(['reduced']),
        entered = Promise.withResolvers<void>(),
        permit = Promise.withResolvers<void>()
      const stop = new AbortController(),
        reason = new Error('component counterpart of committed maintenance silence'),
        A = new Error('independent Native result mapping failure')
      const inspect = f.meter.inspect.bind(f.meter)
      let actual: Promise<unknown> | undefined
      try {
        vi.spyOn(f.meter, 'inspect').mockImplementation((...args) => {
          const issued = inspect(...args)
          // Delay delivery of an actual Native result; actual is the untouched real inspection
          // exit, not a fabricated pending process or a replacement resource owner.
          return Object.assign(
            issued.then(async (value) => {
              entered.resolve()
              await permit.promise
              if (outcome !== 'fulfilled') throw A
              return value
            }),
            { actual: issued.actual },
          )
        })
        const append = vi.spyOn(f.handle.agent.session, 'append'),
          adopt = vi.spyOn(f.binding.store, 'adoptBefore')
        actual = f.driver.run(
          f.intake,
          f.controls,
          f.d,
          { turn: 1, step: 1 },
          undefined,
          stop.signal,
        )
        await entered.promise
        stop.abort(outcome === 'same-cause' ? A : reason)
        permit.resolve()
        if (outcome !== 'fulfilled') await expect(actual).rejects.toBe(A)
        else expect(await actual).toEqual([])
        expect(adopt).not.toHaveBeenCalled()
        expect(append).not.toHaveBeenCalled()
        const pending = await f.binding.store.readPendingApplications({ decisionActivityId: f.d })
        expect(pending.applications[0]!.before).toBeNull()
        expect(pending.applications[0]!.targets).toHaveLength(1)
        // Native consumer A was rejected above with its original identity. SourceIntake's
        // reading/RawRef proof succeeded, so this must not invent a corrupt-source notice.
        expect(f.faults).toEqual([])
      } finally {
        permit.resolve()
        if (actual !== undefined)
          await actual.then(
            () => undefined,
            () => undefined,
          )
        vi.restoreAllMocks()
        await f.close()
      }
    },
  )

  it('finishes an issued receipt then stops before the next target and resumes with the same actual before', async () => {
    const f = await fixture(['reduced', 'reduced']),
      stop = new AbortController()
    const notices = observations(f)
    try {
      await duringRequest(f, async (position) => {
        f.onReceipt(() => {
          f.onReceipt(undefined)
          stop.abort(new Error('component counterpart of committed silence between targets'))
        })
        const first = await f.driver.run(
          f.intake,
          f.controls,
          f.d,
          position,
          undefined,
          stop.signal,
        )
        expect(first).toHaveLength(1)
        expect(first[0]!.afterMeasurementActivityId).toBeNull()
        expect(notices.settled).toEqual([{ operation: notices.started[0], completed: false }])
        const pending = await f.binding.store.readPendingApplications({ decisionActivityId: f.d }),
          before = pending.applications[0]!.before
        expect(before).not.toBeNull()
        expect(pending.applications[0]!.targets).toHaveLength(1)
        const adopt = vi.spyOn(f.binding.store, 'adoptBefore')
        const last = await f.driver.run(f.intake, f.controls, f.d, position, undefined, undefined)
        expect(last).toHaveLength(1)
        expect(last[0]!.afterMeasurementActivityId).not.toBeNull()
        expect(notices.started).toHaveLength(2)
        expect(notices.settled).toEqual([
          { operation: notices.started[0], completed: false },
          { operation: notices.started[1], completed: true },
        ])
        expect(notices.started[1]!.reference).toEqual(notices.started[0]!.reference)
        expect(notices.started[1]).not.toBe(notices.started[0])
        expect(await f.driver.run(f.intake, f.controls, f.d, position, undefined, undefined)).toEqual([])
        expect(notices.started).toHaveLength(2)
        expect(notices.settled).toHaveLength(2)
        expect(adopt).not.toHaveBeenCalled()
        const db = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          expect(
            db
              .prepare(
                'SELECT beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions WHERE activityId=?',
              )
              .get(f.d),
          ).toEqual({
            beforeMeasurementActivityId: before!.measurement.activityId,
            beforeAdoptionActivityId: before!.adoptionActivityId,
          })
          expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(2)
          expect(db.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(1)
        } finally {
          db.close()
        }
        expect(f.faults).toEqual([])
      })
    } finally {
      notices.close()
      vi.restoreAllMocks()
      await f.close()
    }
  })

  it('keeps the original owner and Native references when a real replacement append reenters and changes its constructor options', async () => {
    const f = await fixture(['reduced'])
    try {
      const other = await fixture(['reduced'], 'application-options-other')
      try {
        const append = f.handle.agent.session.append.bind(f.handle.agent.session)
        const otherAccept = vi.spyOn(other.binding.store, 'acceptReplacement'),
          otherNative = vi.spyOn(other.meter, 'countPrefix')
        let changed = false
        vi.spyOn(f.handle.agent.session, 'append').mockImplementation((type, ...args) => {
          if (type === 'user/message') {
            // This admitted run appends only its actual visible carrier.
            changed = true
            Object.assign(f.driverOptions, {
              agent: other.handle.agent,
              binding: other.binding,
              meter: other.meter,
            })
          }
          return Reflect.apply(append, f.handle.agent.session, [type, ...args])
        })
        const results = await f.driver.run(
          f.intake,
          f.controls,
          f.d,
          { turn: 1, step: 1 },
          undefined,
          undefined,
        )
        expect(changed).toBe(true)
        expect(results).toHaveLength(1)
        expect(results[0]!.afterMeasurementActivityId).not.toBeNull()
        expect(otherAccept).not.toHaveBeenCalled()
        expect(otherNative).not.toHaveBeenCalled()
        expect(f.changes.filter((change) => change.kind === 'replacement-receipt')).toHaveLength(1)
        expect(other.changes.filter((change) => change.kind === 'replacement-receipt')).toEqual([])
        expect(
          (await other.binding.store.readPendingApplications({ decisionActivityId: other.d }))
            .applications[0]!.targets,
        ).toHaveLength(1)
        expect(f.faults).toEqual([])
        expect(other.faults).toEqual([])
      } finally {
        await other.close()
      }
    } finally {
      await f.close()
    }
  })

  it('uses one public read for multiple real replacements and atomically publishes the final Native after', async () => {
    const f = await fixture(['minimal', 'hidden', 'minimal'])
    try {
      await duringRequest(f, async (position) => {
        const open = vi.spyOn(f.ctx.sessionPersistence, 'open'),
          captured = vi.spyOn(f.binding.store, 'captureContext')
        const checkpoint = vi.spyOn(f.ctx.sessions, 'flush'),
          append = vi.spyOn(f.handle.agent.session, 'append')
        const old = await f.binding.ordered.captureCurrent(() => {
          const before = new DatabaseSync(f.paths.databasePath, { readOnly: true })
          try {
            return before
              .prepare('SELECT * FROM foreground_history_measurements ORDER BY activityId')
              .all()
          } finally {
            before.close()
          }
        })
        const results = await f.driver.run(
          f.intake,
          f.controls,
          f.d,
          position,
          undefined,
          undefined,
        )
        expect(results).toHaveLength(3)
        expect(
          results.slice(0, 2).every((result) => result.afterMeasurementActivityId === null),
        ).toBe(true)
        expect(results[2]!.afterMeasurementActivityId).not.toBeNull()
        expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
        expect(checkpoint).toHaveBeenCalledTimes(3)
        const replacements = append.mock.results
          .map((result) => result.value as SessionEvent)
          .filter((event) => readShutterReplacement(event) !== undefined)
        expect(
          replacements.map((event) => readShutterReplacement(event)!.marker.representation),
        ).toEqual(['minimal', 'hidden', 'minimal'])
        expect(captured.mock.calls.map(([input]) => Number(input.rawEnd))).toEqual([
          replacements[0]!.seq,
          replacements[2]!.seq,
        ])
        expect(f.observed).toHaveLength(6)
        expect(f.observed.at(-1)).toMatchObject({
          pending: 0,
          receipts: 6,
          completed: 2,
          after: { kind: 'after', controlOverridesJson: null },
        })
        const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          const adopted = database
            .prepare(
              'SELECT beforeMeasurementActivityId m,beforeAdoptionActivityId a FROM decisions WHERE activityId=?',
            )
            .get(f.d)!
          expect(f.d).toBeLessThan(Number(adopted.m))
          expect(Number(adopted.m)).toBeLessThan(Number(adopted.a))
          expect(
            database
              .prepare(
                'SELECT * FROM foreground_history_measurements WHERE activityId<=? ORDER BY activityId',
              )
              .all(Number(old.at(-1)!.activityId)),
          ).toEqual(old)
          expect(
            database.prepare('SELECT completedCompressions FROM session_statistics').get()!
              .completedCompressions,
          ).toBe(2)
          expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {
          database.close()
        }
        open.mockClear()
        expect(
          await f.driver.run(f.intake, f.controls, f.d, position, undefined, undefined),
        ).toEqual([])
        expect(open).not.toHaveBeenCalled()
        expect(f.faults).toEqual([])
        const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
        try {
          expect((await reader.read(0)).events[replacements[2]!.seq]).toEqual(replacements[2])
        } finally {
          await reader.close()
        }
      })
    } finally {
      await f.close()
    }
  })

  it('uses the actual active request position after step/start and rejects invalid positions before IO', async () => {
    const f = await fixture(['hidden']),
      applied = Promise.withResolvers<void>()
    try {
      const append = vi.spyOn(f.handle.agent.session, 'append'),
        open = vi.spyOn(f.ctx.sessionPersistence, 'open'),
        sql = vi.spyOn(f.binding.store, 'readPendingApplications')
      for (const position of [
        { turn: 0, step: 1 },
        { turn: 3, step: 0 },
        { turn: 3, step: NaN },
      ]) {
        expect(() =>
          f.driver.run(f.intake, f.controls, f.d, position, undefined, undefined),
        ).toThrow('positive owner turn/step')
      }
      expect(append).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      expect(sql).not.toHaveBeenCalled()
      f.ctx.on('agent/request', async ({ agent, turn, step }, next) => {
        if (agent !== f.handle.agent) return next()
        try {
          expect({ turn, step }).toEqual({ turn: 3, step: 1 })
          expect(
            f.events.some(
              (event) =>
                event.type === 'step/start' && event.data.turn === turn && event.data.step === step,
            ),
          ).toBe(true)
          await f.driver.run(f.intake, f.controls, f.d, { turn, step }, undefined, undefined)
          const carrier = f.events.findLast((event) => readShutterReplacement(event) !== undefined)!
          expect(carrier).toMatchObject({ type: 'system/message', data: { turn: 3, step: 1 } })
          expect(
            f.events.some(
              (event) =>
                event.type === 'step/start' && event.data.turn === turn && event.data.step === step,
            ),
          ).toBe(true)
          applied.resolve()
        } catch (cause: unknown) {
          applied.reject(cause)
          throw cause
        }
        return next()
      })
      f.handle.agent.followup(user('a real next-turn request'))
      const idle = f.handle.agent.whenIdle()
      await Promise.race([
        applied.promise,
        idle.then(() => {
          throw new Error('Actual request did not apply its authorized target')
        }),
      ])
      await idle
      const carrier = f.events.findLast((event) => readShutterReplacement(event) !== undefined)!,
        start = f.events.find((event) => event.type === 'step/start' && event.data.turn === 3)!
      expect(carrier.seq).toBeGreaterThan(start.seq)
      expect(f.faults).toEqual([])
      const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
      try {
        expect((await reader.read(0)).events[carrier.seq]).toEqual(carrier)
      } finally {
        await reader.close()
      }
    } finally {
      await f.close()
    }
  })

  it('keeps ordinary raw behind checkpoint/receipt, cancels only the waiter, and measures new history with the original before controls', async () => {
    const f = await fixture(['reduced', 'reduced']),
      checkpointEntered = Promise.withResolvers<void>(),
      checkpointFinish = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let actual: Promise<unknown> | undefined, idle: Promise<void> | undefined
    try {
      let checkpoints = 0
      f.ctx.on('session/flush', async (session) => {
        if (session === f.handle.agent.session && ++checkpoints === 1) {
          checkpointEntered.resolve()
          await checkpointFinish.promise
        }
      })
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'),
        adopt = vi.spyOn(f.binding.store, 'adoptBefore')
      f.ctx.on('agent/request', async ({ agent, turn, step }, next) => {
        if (agent !== f.handle.agent) return next()
        actual = f.driver.run(f.intake, f.controls, f.d, { turn, step }, undefined, undefined)
        started.resolve()
        await actual
        return next()
      })
      f.handle.agent.followup(user('real next turn owns this application'))
      idle = f.handle.agent.whenIdle()
      await Promise.race([
        started.promise,
        idle.then(() => {
          throw new Error('Actual application request was not entered')
        }),
      ])
      if (actual === undefined) throw new Error('Actual request did not own its application')
      const caller = new AbortController(),
        cause = new Error('application waiter cancelled'),
        waiter = waitForExecution(actual, caller.signal)
      await Promise.race([
        checkpointEntered.promise,
        actual.then(() => {
          throw new Error('Application ended before its checkpoint gate')
        }),
      ])
      const first = f.events.findLast((event) => readShutterReplacement(event) !== undefined)!
      const before = (await f.binding.store.readPendingApplications({ decisionActivityId: f.d }))
        .applications[0]!.before!
      const late = f.append('genuine new user content after the adopted before '.repeat(80))
      f.handle.agent.session.append('request/header', {
        reason: 'change',
        header: {
          config: { provider: 'p', model: 'm', reasoningEffort: ReasoningEffortId('max') },
          tools: [
            {
              name: 'future_tool',
              description: 'future schema '.repeat(500),
              parameters: { type: 'object' },
            },
          ],
        },
      })
      caller.abort(cause)
      await expect(waiter).rejects.toBe(cause)
      const owned = pending(actual)
      const db = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('SELECT MAX(seq) n FROM raw_events').get()!.n).toBe(first.seq - 1)
        expect(db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0)
        expect(db.prepare('SELECT 1 FROM raw_events WHERE seq=?').get(late.seq)).toBeUndefined()
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(2)
      } finally {
        db.close()
      }
      expect(owned.settled).toBe(false)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({
        name: 'TargetGuardBusyError',
      })
      checkpointFinish.resolve()
      await actual
      await idle
      expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
      expect(adopt).toHaveBeenCalledOnce()
      const afterTokens = await f.binding.ordered.captureCurrent(() => {
        const sql = new DatabaseSync(f.paths.databasePath, { readOnly: true })
        try {
          const decision = sql
            .prepare(
              'SELECT beforeMeasurementActivityId m,beforeAdoptionActivityId a FROM decisions WHERE activityId=?',
            )
            .get(f.d)!
          expect(Number(decision.m)).toBe(before.measurement.activityId)
          expect(Number(decision.a)).toBe(before.adoptionActivityId)
          const after = sql
            .prepare(
              'SELECT reading.inputTokens,clock.tokens FROM compression_completions AS complete JOIN local_measurements AS reading ON reading.activityId=complete.afterMeasurementActivityId JOIN foreground_history_measurements AS clock ON clock.activityId=reading.foregroundHistoryMeasurementActivityId WHERE complete.decisionActivityId=?',
            )
            .get(f.d)!
          const earlier = sql
            .prepare('SELECT tokens FROM foreground_history_measurements WHERE activityId=?')
            .get(before.measurement.foregroundHistoryMeasurementActivityId)!
          expect(Number(after.tokens)).toBeGreaterThan(Number(earlier.tokens))
          const source = sql.prepare('SELECT activityId FROM raw_events WHERE seq=?').get(late.seq)!
          expect(Number(source.activityId)).toBeGreaterThan(
            Number(
              sql
                .prepare('SELECT activityId FROM replacement_receipts ORDER BY activityId LIMIT 1')
                .get()!.activityId,
            ),
          )
          return Number(after.inputTokens)
        } finally {
          sql.close()
        }
      })
      // A separate cold oracle read is deliberately outside the application's one-read budget.
      const reader = await f.ctx.sessionPersistence.open(f.handle.agent.id, 'read')
      const header = reader.header,
        inheritedEventCount = reader.inheritedEventCount
      let read
      try {
        read = await reader.read(0)
      } finally {
        await reader.close()
      }
      const material = {
        rawPrefix: read.events,
        sessionHeader: header,
        inheritedEventCount,
        replayData: f.source.replayData, projectionDefinitions: f.source.projectionDefinitions,
        capture: { firstManagedRawBoundary: f.source.capture.firstManagedRawBoundary },
      }
      const last = read.events.findLast((event) => readShutterReplacement(event) !== undefined)!,
        end = rawCut(last.seq + 1)
      const messages = projectShutterContext(
        reconstructPrefixSurface(material, end),
        material.capture.firstManagedRawBoundary,
        (seq) => readShutterProjectionSource(material.rawPrefix[seq]!),
      ).nodes.map((node) => node.message)
      const original = restorePrefixRequestControls(
        material,
        before.rawEnd,
        before.controlOverrides,
      )
      const same = f.meter.countPrefix({ messages, ...nativeRequestControls(original) })
      expect(await same).toBe(afterTokens)
      await same.actual
      const later = f.meter.countPrefix({
        messages,
        ...nativeRequestControls(
          restorePrefixRequestControls(material, end, before.controlOverrides),
        ),
      })
      expect(await later).not.toBe(afterTokens)
      await later.actual
      expect(f.faults).toEqual([])
    } finally {
      checkpointFinish.resolve()
      try {
        await actual
        await idle
      } finally {
        await f.close()
      }
    }
  })

  it('reopens after real COMMIT_BUSY and accepts the surviving checkpointed carrier without another replacement or before', async () => {
    const f = await fixture(['reduced']),
      entered = Promise.withResolvers<void>(),
      permit = Promise.withResolvers<void>()
    const holder = new DatabaseSync(f.paths.databasePath, { readOnly: true })
    let actual: Promise<unknown> | undefined
    try {
      let checkpoints = 0
      f.ctx.on('session/flush', async (session) => {
        if (session === f.handle.agent.session && ++checkpoints === 1) {
          entered.resolve()
          await permit.promise
        }
      })
      actual = f.driver.run(f.intake, f.controls, f.d, { turn: 1, step: 1 }, undefined, undefined)
      const outcome = actual.then(
        (value) => ({ value }),
        (cause) => ({ cause }),
      )
      await Promise.race([
        entered.promise,
        actual.then(() => {
          throw new Error('Application did not reach its real checkpoint')
        }),
      ])
      const carrier = f.events.findLast((event) => readShutterReplacement(event) !== undefined)!
      const before = (await f.binding.store.readPendingApplications({ decisionActivityId: f.d }))
        .applications[0]!.before!
      holder.exec('BEGIN')
      holder.prepare('SELECT * FROM session_statistics').get() // A real SHARED lock conflicts only with COMMIT.
      permit.resolve()
      const failed = await outcome
      expect(failed).toHaveProperty('cause')
      expect('cause' in failed ? failed.cause : undefined).toMatchObject({
        name: 'Error',
        code: 'ERR_SQLITE_ERROR',
        errcode: 5,
      })
      holder.exec('ROLLBACK')
      const pending = await f.binding.store.readPendingApplications({ decisionActivityId: f.d })
      expect(pending.rawEnd).toBe(carrier.seq)
      expect(pending.applications[0]!.before).toEqual(before)
      expect(pending.applications[0]!.targets).toHaveLength(1)
      expect(f.changes.filter((change) => change.kind === 'replacement-receipt')).toEqual([])
      await f.binding.drain()
      const next = await f.remount(),
        append = vi.spyOn(f.handle.agent.session, 'append'),
        adopt = vi.spyOn(next.binding.store, 'adoptBefore')
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const source = await next.intake.readCallInputMaterial(
        f.source.capture.firstManagedRawBoundary,
      )
      const checkpointReached = Promise.withResolvers<void>(),
        checkpointRelease = Promise.withResolvers<void>()
      const stopCheckpoint = f.ctx.on('session/flush', async (session) => {
        if (session === f.handle.agent.session) {
          checkpointReached.resolve()
          await checkpointRelease.promise
        }
      })
      const accept = vi.spyOn(next.binding.store, 'acceptReplacement')
      const resumed = next.driver.acceptPersistedReplacement(source, carrier)
      let accepted: Awaited<typeof resumed>
      try {
        await Promise.race([
          checkpointReached.promise,
          resumed.then(() => {
            throw new Error('Existing carrier bypassed its real checkpoint')
          }),
        ])
        // A fixed read/material can contain live-tail envelopes. Its name/eventState is not
        // durability: the actual checkpoint must settle before the one SQL receipt is sent.
        expect(accept).not.toHaveBeenCalled()
        expect(
          (await next.binding.store.readPendingApplications({ decisionActivityId: f.d }))
            .applications[0]!.before,
        ).toEqual(before)
        checkpointRelease.resolve()
        accepted = await resumed
      } finally {
        checkpointRelease.resolve()
        await Promise.allSettled([resumed])
        await stopCheckpoint()
      }
      expect(accepted.raw.seq).toBe(carrier.seq)
      expect(accepted.afterMeasurementActivityId).not.toBeNull()
      expect(append).not.toHaveBeenCalled()
      expect(adopt).not.toHaveBeenCalled()
      expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
      const sql = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        expect(
          sql
            .prepare(
              'SELECT beforeMeasurementActivityId m,beforeAdoptionActivityId a FROM decisions WHERE activityId=?',
            )
            .get(f.d),
        ).toEqual({ m: before.measurement.activityId, a: before.adoptionActivityId })
        expect(sql.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(1)
        expect(sql.prepare('SELECT COUNT(*) n FROM compression_completions').get()!.n).toBe(1)
      } finally {
        sql.close()
      }
      const notices = f.changes.filter((change) => change.kind === 'replacement-receipt')
      expect(notices).toHaveLength(1)
      expect(
        await next.driver.run(
          next.intake,
          f.controls,
          f.d,
          { turn: 1, step: 1 },
          undefined,
          undefined,
        ),
      ).toEqual([])
      expect(f.changes.filter((change) => change.kind === 'replacement-receipt')).toEqual(notices)
    } finally {
      permit.resolve()
      if (holder.isTransaction) holder.exec('ROLLBACK')
      holder.close()
      try {
        await Promise.allSettled(actual === undefined ? [] : [actual])
      } finally {
        await f.close()
      }
    }
  })

  it('uses one already read durable prefix for carrier/ordinary/carrier after a real partial receipt, without changing before or appending again', async () => {
    const f = await fixture(['reduced', 'reduced', 'reduced']),
      draining = Promise.withResolvers<Promise<unknown>>()
    let actual: Promise<unknown> | undefined
    try {
      const original = (await f.binding.store.readPendingApplications({ decisionActivityId: f.d }))
        .applications[0]!
      f.onReceipt(() => {
        f.onReceipt(undefined)
        draining.resolve(f.binding.drain())
      })
      actual = f.driver.run(f.intake, f.controls, f.d, { turn: 1, step: 1 }, undefined, undefined)
      await expect(actual).rejects.toThrow()
      await await draining.promise
      const material = () => ({ ...f.source, rawPrefix: Object.freeze([...f.events]) })
      const appendCarrier = (index: number) => {
        const target = original.targets[index]!,
          representation = target.choice.targetRepresentation
        if (representation === 'raw' || representation === 'hidden')
          throw new Error('This actual fixture has visible targets')
        const prepared = f.source.summaries.find(
          (value) => value.captured.block.blockNumber === target.choice.blockNumber,
        )!.prepared
        const range = readApplicationTargetRange(
          material(),
          target,
          rawCut(f.handle.agent.session.seq),
        )
        const sourceEventSeqs = range.surfaceSourceSeqs.map((value) => SessionSeq(value))
        const message = buildReplacementCarrier({
          decisionKey: original.decisionKey,
          ownerSessionId: f.handle.agent.id,
          choice: { ...target.choice, targetRepresentation: representation },
          text: representation === 'reduced' ? prepared.reduced : prepared.minimal,
        })
        if (message.role !== 'user')
          throw new Error('This actual fixture requires a visible carrier')
        return f.handle.agent.session.append('user/message', message, {
          surfaceOp: {
            op: 'replace',
            startSeq: sourceEventSeqs[0]!,
            endSeq: sourceEventSeqs.at(-1)!,
          },
          sourceEventSeqs,
        })
      }
      const first = appendCarrier(1),
        ordinary = f.append('real original input between persisted receipts'),
        last = appendCarrier(2)
      expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'),
        next = await f.remount()
      const source = { ...f.source, rawPrefix: next.read.events }
      const pending = await next.binding.store.readPendingApplications({ decisionActivityId: f.d }),
        before = pending.applications[0]!.before!
      expect(pending.rawEnd).toBe(first.seq)
      const append = vi.spyOn(f.handle.agent.session, 'append'),
        adopt = vi.spyOn(next.binding.store, 'adoptBefore')
      const one = await next.driver.acceptPersistedReplacement(source, first)
      expect(one.afterMeasurementActivityId).toBeNull()
      await next.binding.ordered.captureCurrent(() =>
        next.binding.store.acceptRaw({ kind: 'ordinary', event: ordinary }),
      )
      const two = await next.driver.acceptPersistedReplacement(source, last)
      expect(two.afterMeasurementActivityId).not.toBeNull()
      expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
      expect(append).not.toHaveBeenCalled()
      expect(adopt).not.toHaveBeenCalled()
      expect(
        await next.driver.run(
          next.intake,
          f.controls,
          f.d,
          { turn: 1, step: 1 },
          undefined,
          undefined,
        ),
      ).toEqual([])
      const database = new DatabaseSync(f.paths.databasePath, { readOnly: true })
      try {
        expect(
          database
            .prepare(
              'SELECT beforeMeasurementActivityId m,beforeAdoptionActivityId a FROM decisions WHERE activityId=?',
            )
            .get(f.d),
        ).toEqual({ m: before.measurement.activityId, a: before.adoptionActivityId })
        expect(database.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(3)
        expect(
          database.prepare('SELECT completedCompressions FROM session_statistics').get()!
            .completedCompressions,
        ).toBe(1)
        expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally {
        database.close()
      }
    } finally {
      await Promise.allSettled(actual === undefined ? [] : [actual])
      await f.close()
    }
  })

  it('rejects a durable marked replacement without its real adopted before before Native or another append', async () => {
    const f = await fixture(['reduced'])
    try {
      const pending = (await f.binding.store.readPendingApplications({ decisionActivityId: f.d }))
        .applications[0]!
      expect(pending.before).toBeNull()
      const target = pending.targets[0]!,
        prepared = f.source.summaries.find(
          (value) => value.captured.block.blockNumber === target.choice.blockNumber,
        )!.prepared
      const range = readApplicationTargetRange(f.source, target, rawCut(f.handle.agent.session.seq))
      const sourceEventSeqs = range.surfaceSourceSeqs.map((value) => SessionSeq(value))
      await f.binding.drain()
      const message = buildReplacementCarrier({
        decisionKey: pending.decisionKey,
        ownerSessionId: f.handle.agent.id,
        choice: { ...target.choice, targetRepresentation: 'reduced' },
        text: prepared.reduced,
      })
      if (message.role !== 'user') throw new Error('Visible actual carrier required')
      const carrier = f.handle.agent.session.append('user/message', message, {
        surfaceOp: {
          op: 'replace',
          startSeq: sourceEventSeqs[0]!,
          endSeq: sourceEventSeqs.at(-1)!,
        },
        sourceEventSeqs,
      })
      expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
      const next = await f.remount(),
        append = vi.spyOn(f.handle.agent.session, 'append'),
        count = vi.spyOn(f.meter, 'countPrefix')
      const adopt = vi.spyOn(next.binding.store, 'adoptBefore'),
        accept = vi.spyOn(next.binding.store, 'acceptReplacement')
      expect(() =>
        next.driver.acceptPersistedReplacement(
          {
            ...f.source,
            rawPrefix: next.read.events,
            sessionHeader: { ...f.source.sessionHeader, id: SessionId('another-source') },
          },
          carrier,
        ),
      ).toThrow('paired Session metadata')
      await expect(
        next.driver.acceptPersistedReplacement(
          { ...f.source, rawPrefix: next.read.events },
          carrier,
        ),
      ).rejects.toThrow('actual pending authorization and adopted before')
      expect(append).not.toHaveBeenCalled()
      expect(count).not.toHaveBeenCalled()
      expect(adopt).not.toHaveBeenCalled()
      expect(accept).not.toHaveBeenCalled()
      expect(
        (await next.binding.store.readPendingApplications({ decisionActivityId: f.d }))
          .applications[0]!.before,
      ).toBeNull()
    } finally {
      await f.close()
    }
  })

  it('drains the issued checkpoint/partial receipt when closing and leaves the next target on the same adopted before', async () => {
    const f = await fixture(['reduced', 'reduced']),
      entered = Promise.withResolvers<void>(),
      permit = Promise.withResolvers<void>()
    let actual: Promise<unknown> | undefined, draining: Promise<unknown> | undefined
    const notices = observations(f)
    try {
      let checkpoints = 0
      f.ctx.on('session/flush', async (session) => {
        if (session === f.handle.agent.session && ++checkpoints === 1) {
          entered.resolve()
          await permit.promise
        }
      })
      actual = f.driver.run(f.intake, f.controls, f.d, { turn: 1, step: 1 }, undefined, undefined)
      const outcome = actual.then(
        (value) => ({ value }),
        (cause) => ({ cause }),
      )
      await Promise.race([
        entered.promise,
        actual.then(() => {
          throw new Error('Application did not reach its owned checkpoint')
        }),
      ])
      const before = (await f.binding.store.readPendingApplications({ decisionActivityId: f.d }))
        .applications[0]!.before!
      const close = vi.spyOn(f.binding.store, 'close'),
        source = pending(actual)
      expect(notices.started).toHaveLength(1)
      expect(notices.settled).toEqual([])
      draining = f.binding.drain(new Error('formal application closing'))
      const drain = pending(draining)
      expect(source.settled).toBe(false)
      expect(drain.settled).toBe(false)
      expect(close).not.toHaveBeenCalled()
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({
        name: 'TargetGuardBusyError',
      })
      permit.resolve()
      expect(await outcome).toHaveProperty('cause')
      expect(notices.settled).toEqual([{ operation: notices.started[0], completed: false }])
      await draining
      expect(f.events.filter((event) => readShutterReplacement(event) !== undefined)).toHaveLength(
        1,
      )
      const next = await f.remount(),
        pendingSource = (
          await next.binding.store.readPendingApplications({ decisionActivityId: f.d })
        ).applications[0]!
      expect(pendingSource.targets.map((target) => target.choice.blockNumber)).toEqual([
        blockNumber(2),
      ])
      expect(pendingSource.before).toEqual(before)
      const adopt = vi.spyOn(next.binding.store, 'adoptBefore'),
        results = await next.driver.run(
          next.intake,
          f.controls,
          f.d,
          { turn: 1, step: 1 },
          undefined,
          undefined,
        )
      expect(results).toHaveLength(1)
      expect(results[0]!.afterMeasurementActivityId).not.toBeNull()
      expect(notices.started).toHaveLength(2)
      expect(notices.settled).toEqual([
        { operation: notices.started[0], completed: false },
        { operation: notices.started[1], completed: true },
      ])
      expect(adopt).not.toHaveBeenCalled()
      expect(f.events.filter((event) => readShutterReplacement(event) !== undefined)).toHaveLength(
        2,
      )
      expect(f.changes.filter((change) => change.kind === 'replacement-receipt')).toHaveLength(2)
    } finally {
      permit.resolve()
      try {
        await Promise.allSettled([
          ...(actual === undefined ? [] : [actual]),
          ...(draining === undefined ? [] : [draining]),
        ])
      } finally {
        notices.close()
        await f.close()
      }
    }
  })
})
