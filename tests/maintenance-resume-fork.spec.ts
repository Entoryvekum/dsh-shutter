import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import { retryAtNextRequest, maintenancePublicFixture as fixture, maintenanceReadDatabase } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** One-shot public scenario only. Runtime's actual task/instruction transactions own
 * durability; this helper installs neither SQL facts nor a private execution owner. */
async function decisionSilence(f: Fixture) {
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('decision offline before fork', 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('explicit original decision failure before the child cut') }
  finally { remove(); f.setHook(undefined) }
  const mode = (await f.overview()).maintenance
  expect(mode).toMatchObject({ mode: 'silenced', instruction: { kind: 'silence' } })
  expect(mode.instruction!.referenceTaskStartActivityId).not.toBeNull()
  return mode
}

/** Pure public source selection, including the selected real message. Never derive C from
 * an old Store frontier or use a non-message step/turn marker as the public fork cut. */
function lastMessage(session: Session) {
  const selected = session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)
  if (selected === undefined) throw new Error('The actual parent has no public message cut')
  return selected.seq
}
function tasks(session: Session) {
  return { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(session.seq) }, afterStartActivityId: null, limit: 100, openTaskStartActivityIds: [] }
}

describe('maintenance mode inherited at the actual public fork cut', () => {
  it('inherits decision silence at its exact message cut without inventing an accepted decision', async () => {
    const f = await fixture({ fixedCost: 1 }), consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const caller = createScope(consumer.ctx, {})
    try {
      await f.seed(); const mode = await decisionSilence(f)
      const failedTask = mode.instruction!.referenceTaskStartActivityId!, cut = lastMessage(f.agent.session)
      const prefix = f.agent.session.snapshotEvents().slice(0, cut + 1), before = f.trace.slice()
      const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut, { sessionId: SessionId('exact-silence-cut') })
      expect(child.session.snapshotEvents().slice(0, cut + 1)).toEqual(prefix)
      expect((await f.ctx.shutter.readOverview(child.id)).maintenance).toEqual(mode)
      expect(() => f.ctx.shutter.requestRollover(child.session)).toThrow('静默期间')
      const inherited = await f.ctx.shutter.readCallDetails(child.id, { kind: 'decision-task', taskStartActivityId: failedTask })
      // The retired boundaryInputs array is no longer a format. A real instruction retains
      // its necessary original task/mI parents while this failed task has no accepted d/auth.
      expect(inherited.task).toMatchObject({ kind: 'decision', source: { startActivityId: failedTask, endActivityId: null, compression: null } })
      expect(inherited.decision).toBeNull()
      expect((await f.ctx.shutter.readDecisionTasks(child.id, tasks(child.session))).items.every(task => task.endActivityId === null)).toBe(true)
      expect(f.trace).toEqual(before)
    } finally { try { await caller.dispose() } finally { await f.dispose() } }
  })

  it('restores a successful resume across restart and inherits silence or resume at the matching message cuts', async () => {
    const f = await fixture({ fixedCost: 1 }), consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const beforeScope = createScope(consumer.ctx, {}), afterScope = createScope(consumer.ctx, {})
    let restored: Fixture | undefined
    try {
      await f.seed(); const silent = await decisionSilence(f)
      await f.generate('after mute before successful retry')
      const silentCut = lastMessage(f.agent.session), silentPrefix = f.agent.session.snapshotEvents().slice(0, silentCut + 1)
      await f.generate('additional actual waiting before normal retry')
      expect(await retryAtNextRequest(f)).toEqual({ status: 'resumed' })
      const resumed = (await f.overview()).maintenance
      expect(resumed).toMatchObject({ mode: 'normal', instruction: { kind: 'resume', resumesActivityId: silent.instruction!.activityId } })
      const beforeModels = f.trace.slice()
      const before = await f.ctx.shutter.forkAgent(beforeScope.ctx, f.agent.id, silentCut, { sessionId: SessionId('before-resume') })
      expect(before.session.snapshotEvents().slice(0, silentCut + 1)).toEqual(silentPrefix)
      expect((await f.ctx.shutter.readOverview(before.id)).maintenance).toEqual(silent)
      expect(f.trace).toEqual(beforeModels)
      await f.generate('after durable resume')
      const resumeCut = lastMessage(f.agent.session), resumePrefix = f.agent.session.snapshotEvents().slice(0, resumeCut + 1)
      const afterModels = f.trace.slice()
      const after = await f.ctx.shutter.forkAgent(afterScope.ctx, f.agent.id, resumeCut, { sessionId: SessionId('after-resume') })
      expect(after.session.snapshotEvents().slice(0, resumeCut + 1)).toEqual(resumePrefix)
      expect((await f.ctx.shutter.readOverview(after.id)).maintenance).toEqual(resumed)
      expect(f.trace).toEqual(afterModels)
      const original = f.agent.session.snapshotEvents()
      expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
      // Only the caller scopes own the newly created children. Retire their actual SDK
      // effects before the host; a returned Agent is not a separately disposable handle.
      await beforeScope.dispose(); await afterScope.dispose(); await f.stop()
      const db = await maintenanceReadDatabase(f)
      try {
        expect(db.prepare('SELECT activityId,kind,resumesActivityId FROM maintenance_instructions ORDER BY activityId').all()).toEqual([
          { activityId: BigInt(silent.instruction!.activityId), kind: 'silence', resumesActivityId: null },
          { activityId: BigInt(resumed.instruction!.activityId), kind: 'resume', resumesActivityId: BigInt(silent.instruction!.activityId) },
        ])
      } finally { db.close() }
      restored = await fixture({ root: f.root, resume: true, fixedCost: 1 })
      expect((await restored.overview()).maintenance).toEqual(resumed)
      expect(restored.agent.session.snapshotEvents().slice(0, original.length)).toEqual(original)
      const beforeRetry = restored.trace.slice()
      await expect(Promise.resolve().then(() => restored!.ctx.shutter.retryMaintenance(restored!.agent.id))).rejects.toThrow('silence')
      expect(restored.trace).toEqual(beforeRetry); expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally {
      try { await restored?.dispose() } finally {
        try { await beforeScope.dispose() } finally { try { await afterScope.dispose() } finally { await f.dispose() } }
      }
    }
  })
})
