import { backup } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { SessionReadStore as ReadStore } from '../../src/storage/session-read-store.js'
import { applicationsFixture } from './applications-fixture.js'

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { SessionReadStore } = await import(new URL('../../dist/storage/session-read-store.js', import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const unproven: unknown[] = [] // Unexpected formal resources keep their exact guard until this test process exits.

describe('actual built-worker loaded decision/receipt page', () => {
  it('fixes the query, reports actual m/a and late final after, drains cancelled waiters, and reopens unchanged through RO', async () => {
    const f = await applicationsFixture({count:3}), accepted = f.completeTask(f.task(undefined,f.input.targets.slice(1),undefined,true)), directory = await mkdtemp(join(tmpdir(), 'shutter-decision-page-'))
    const resources: (Store | ReadStore)[] = []
    let guard: Awaited<ReturnType<typeof tryAcquireTargetGuard>>
    try {
      const paths = sessionPaths(await materializeStorageRoot(directory), f.paths.sessionId)
      // Formal source copy, not a fork constructor. Later source mutations below use the
      // actual guarded Store; Native/model readings remain controlled counterparts.
      await backup(f.db, paths.databasePath)
      guard = await tryAcquireTargetGuard(paths, false); if (guard === undefined) throw new Error('Formal page target lost guard')
      const changes: StoreCommit[] = [], store = SessionStore.open({ guard, meterSignature: 'decision-meter', onCommitted: change => changes.push(change) })
      resources.push(store); await store.ready
      // This actual pre-model task read requires no call/end identity. The SQL counterpart
      // does not claim production execution-slot admission or resumption of cold tasks.
      await expect(store.beginDecisionTask(f.input)).rejects.toMatchObject({name:'DomainCommandRejected'})
      const openTask=await store.beginDecisionTask({...f.input,targets:f.input.targets.slice(0,1)}),address={taskStartActivityId:openTask.taskStartActivityId},reading=store.readMaintenanceTaskPreparation(address)
      address.taskStartActivityId=activityId(999999)
      const preparation=await reading
      expect(preparation).toMatchObject({purpose:'decision',taskStartActivityId:openTask.taskStartActivityId,context:{activityId:f.accepted.contextMeasurementActivityId}})
      expect(preparation.targets[0]).toMatchObject({blockNumber:1,summary:{minimalPayloadId:expect.any(String)}})
      expect(Object.isFrozen(preparation.targets[0]!.original)).toBe(true);expect(preparation).not.toHaveProperty('callEndActivityId')
      await expect(store.readMaintenanceTaskPreparation({taskStartActivityId:accepted.task.started.taskStartActivityId})).rejects.toMatchObject({name:'DomainCommandRejected'})
      changes.length=0 // The real begin above is distinct from these subsequent pure reads.
      const input = { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.session.seq + 100) }, afterStartActivityId: null, limit: 5, openTaskStartActivityIds: [accepted.task.started.taskStartActivityId] }
      const issued = store.readDecisionTasks(input)
      Object.assign(input.rawRange, { toSeq: 0 }); input.openTaskStartActivityIds.push(activityId(999999))
      const first = await issued
      expect(first.requestedRawRange.toSeq).toBe(f.session.seq + 100); expect(first.acceptedRawEnd).toBe(f.session.seq)
      expect(first.items[0]).toMatchObject({ endActivityId: accepted.d, compression: { authorizedTargets: 2, receivedTargets: 0, before: null, completion: null } })
      expect(Object.isFrozen(first.items[0]!.compression)).toBe(true); expect(changes).toEqual([])
      await expect(store.readDecisionTasks({ ...input, limit: 0 })).rejects.toThrow('limit')
      await expect(store.readDecisionTasks({ ...input, rawRange: first.requestedRawRange, openTaskStartActivityIds: [activityId(999999)] })).rejects.toMatchObject({ name: 'DomainCommandRejected' })
      expect((await store.readIdentity()).sessionId).toBe(f.paths.sessionId); expect(changes).toEqual([])
      const before = await store.adoptBefore(f.reading(accepted.d))
      const refresh = { rawRange: first.requestedRawRange, afterStartActivityId: first.nextCursor, limit: 5, openTaskStartActivityIds: [accepted.task.started.taskStartActivityId] }
      for (let index = 0; index < 2; index++) {
        const pending = (await store.readPendingApplications({ decisionActivityId: accepted.d })).applications[0]!, target = pending.targets[0]!, nodes = f.session.surface.nodes
        const start = nodes.indexOf(SessionSeq(target.original[0]!.seq)), end = nodes.indexOf(SessionSeq(target.original.at(-1)!.seq)), seqs = nodes.slice(start, end + 1)
        const message = buildReplacementCarrier({ decisionKey: pending.decisionKey, ownerSessionId: f.paths.sessionId, choice: target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: null })
        if (message.role !== 'system' || start < 0 || end < start) throw new Error('Actual selected formal carrier source')
        const event = f.session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: { op: 'replace', startSeq: seqs[0]!, endSeq: seqs.at(-1)! }, sourceEventSeqs: seqs })
        const receipt = await store.acceptReplacement({ decisionActivityId: accepted.d, blockNumber: target.choice.blockNumber, event,
          after: index === 0 ? null : { beforeMeasurementActivityId: before.measurementActivityId, inputTokens: 80, rawEnd: rawCut(event.seq + 1), history: { measurementActivityId: pending.before!.measurement.foregroundHistoryMeasurementActivityId } } })
        const page = await store.readDecisionTasks(refresh)
        expect(page.items).toEqual([]); expect(page.refreshed[0]!.compression).toMatchObject({ receivedTargets: index + 1, before: { measurementActivityId: before.measurementActivityId, adoptionActivityId: before.adoptionActivityId, inputTokens: 299 } })
        if (index === 0) expect(page.refreshed[0]!.compression!.completion).toBeNull()
        else expect(page.refreshed[0]!.compression!.completion).toMatchObject({ receipt: receipt.raw, afterMeasurementActivityId: receipt.afterMeasurementActivityId, inputTokens: 80 })
      }
      const count = changes.length, actual = store.readDecisionTasks(refresh), caller = new AbortController(), waiting = waitForExecution(actual, caller.signal)
      caller.abort(new Error('Only page waiter left')); await expect(waiting).rejects.toThrow('Only page waiter left')
      const closing = store.close(), final = await actual
      expect(await closing).toEqual({ release: 'released', errors: [] }); expect(changes).toHaveLength(count)
      const reader = SessionReadStore.open({ guard, meterSignature: 'decision-meter' }); resources.push(reader); await reader.ready
      expect(await reader.readDecisionTasks(refresh)).toEqual(final)
      expect(await reader.close()).toEqual({ release: 'released', errors: [] })
    } finally {
      const closures = await Promise.all(resources.map(resource => resource.close()))
      await f.close()
      if (closures.some(closure => closure.release !== 'released')) { unproven.push({ guard, resources, directory }); console.error('Formal decision page resource exit unproven', closures) }
      else { if (guard !== undefined) await guard.release(); await rm(directory, { recursive: true, force: true }) }
    }
  })
})
