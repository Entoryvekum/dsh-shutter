import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import { maintenancePublicFixture as fixture, maintenanceReadDatabase } from './maintenance-public-fixture.js'
import { maintenanceKind } from './maintenance-context.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Transform only actual model JSON. Runtime/Runner still validates the original identities,
 * complete choices, Native plan and sole SQL completion/authorization. */
function choose(f: Fixture, representation: (block: number) => 'raw' | 'reduced') {
  const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
  stream.mockImplementation(async function* (request) {
    for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
      if (chunk.type === 'block-end' && chunk.block.type === 'text' && maintenanceKind(request) === 'decision') {
        const value = JSON.parse(chunk.block.text) as { decisions: { id: number; hash: string }[] }
        const decisions = value.decisions.map(target => {
          const selected = representation(target.id)
          return { id:target.id,hash:target.hash, representation: selected, rating: { retentionLevel: selected === 'reduced' ? 3 : 1 } }
        })
        yield { ...chunk, block: { ...chunk.block, text: JSON.stringify({ decisions }) } }
      } else yield chunk
    }
  })
}

function selection(f: Fixture) {
  return { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.agent.session.seq) }, afterStartActivityId: null,
    limit: 100, openTaskStartActivityIds: [] }
}

describe('actual final decision identities, renewal clocks and inherited application facts', () => {
  it('distinguishes repeated real L1 renewals, does no plan/economic work for all-renewal D, and restores both permanent decisions', async () => {
    const f = await fixture()
    let restored: Fixture | undefined
    try {
      await f.seed(); choose(f, () => 'raw')
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('renew the original raw representation without any downgrade')
      const original = (await f.blocks())[0]!, first = (await f.decisions()).at(-1)!
      expect(original.rating).toMatchObject({ activityId: first.endActivityId, retentionLevel: 1 })
      expect(original.expiryActivityId).toBeNull()
      const detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: first.startActivityId })
      expect(detail.decision!.plan).toBeNull(); expect(detail.decision!.authorizedBlockNumbers).toEqual([])
      expect(detail.decision!.receipts).toEqual([])
      expect(Object.values(detail.decision!.amounts)).toEqual(Array.from({ length: 5 }, () => ({ status: 'not-applicable', amount: null })))
      expect(detail.calls).toHaveLength(1)
      const calls = f.trace.filter(kind => kind === 'decision').length
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('the same unexpired rating cannot be renewed again immediately')
      expect(f.trace.filter(kind => kind === 'decision')).toHaveLength(calls)
      expect((await f.decisions()).filter(task => task.endActivityId !== null)).toHaveLength(1)
      await f.generate('real foreground progress ages the original representation '.repeat(1300))
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('observe that real history and renew the expired original representation')
      const decisions = (await f.decisions()).filter(task => task.endActivityId !== null)
      expect(decisions).toHaveLength(2)
      const later = (await f.blocks())[0]!, last = decisions.at(-1)!
      expect(last.endActivityId).not.toBe(first.endActivityId)
      expect(later.hash).toBe(original.hash); expect(later.representation).toBe('raw')
      expect(later.rating).toMatchObject({ activityId: last.endActivityId, retentionLevel: 1 })
      expect(later.rating!.ratedAtTokens - original.rating!.ratedAtTokens).toBeGreaterThanOrEqual(4000)
      expect(later.expiryActivityId).toBeNull(); expect(f.replacements()).toEqual([])
      expect((await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: first.startActivityId })).decision).toEqual(detail.decision)
      const db = await maintenanceReadDatabase(f)
      try {
        expect(db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='plan'").get()!.n).toBe(0n)
        expect(db.prepare('SELECT COUNT(*) n FROM authorized_applications').get()!.n).toBe(0n)
        expect(db.prepare('SELECT activityId,retentionLevel FROM block_ratings WHERE blockNumber=? AND activityId IN (?,?) ORDER BY activityId')
          .all(original.blockNumber, first.endActivityId!, last.endActivityId!)).toEqual([
            { activityId: BigInt(first.endActivityId!), retentionLevel: 1n }, { activityId: BigInt(last.endActivityId!), retentionLevel: 1n },
          ])
      } finally { db.close() }
      const old = f.agent.session.snapshotEvents()
      await f.stop(); restored = await fixture({ root: f.root, resume: true })
      expect((await restored.decisions()).filter(task => task.endActivityId !== null)).toEqual(decisions)
      expect((await restored.blocks())[0]!.rating).toEqual(later.rating)
      expect((await restored.ctx.shutter.readCallDetails(restored.agent.id, { kind: 'decision-task', taskStartActivityId: first.startActivityId })).decision).toEqual(detail.decision)
      expect(restored.agent.session.snapshotEvents().slice(0, old.length)).toEqual(old); expect(restored.trace).toEqual([])
    } finally { try { await restored?.dispose() } finally { await f.dispose() } }
  })

  it('commits a complete mixed decision whose actual nonpositive plan is not authorized, while the independent raw renewal still takes effect', async () => {
    const f = await fixture({ seedRepetitions: 950, reducedSummary: 'expanded reduced '.repeat(4000) })
    try {
      await f.seed(2); choose(f, number => number === 1 ? 'raw' : 'reduced')
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('retain the first target and reject only the real nonpositive downgrade net')
      const task = (await f.decisions()).at(-1)!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })
      const d = detail.decision!, blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(d.choices.map(choice => choice.targetRepresentation)).toEqual(['raw', 'reduced'])
      expect(d.plan).not.toBeNull(); expect(d.authorizedBlockNumbers).toEqual([]); expect(d.receipts).toEqual([])
      expect(task.endActivityId).toBe(d.activityId); expect(task.compression).toBeNull()
      const db = await maintenanceReadDatabase(f)
      try {
        const original = db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(task.contextMeasurementActivityId)!
        expect(d.plan!.inputTokens).toBeGreaterThanOrEqual(Number(original.inputTokens))
        expect(db.prepare('SELECT COUNT(*) n FROM pending_applications').get()!.n).toBe(0n)
      } finally { db.close() }
      expect(blocks.map(block => block.representation)).toEqual(['raw', 'raw'])
      expect(blocks[0]!.rating).toMatchObject({ activityId: d.activityId, retentionLevel: 1 })
      expect(blocks[0]!.expiryActivityId).toBeNull()
      expect(blocks[1]!.rating).toMatchObject({ activityId: blocks[1]!.summary!.completionActivityId, retentionLevel: 0 })
      expect(blocks[1]!.expiryActivityId).not.toBeNull(); expect(f.replacements()).toEqual([])
      expect(f.trace.filter(kind => kind === 'decision')).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('inherits accepted D and receipts only at their real message boundary and restores the same frozen authorization', async () => {
    const f = await fixture(), consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await consumer.await()
    const earlyScope = createScope(consumer.ctx, {}), lateScope = createScope(consumer.ctx, {})
    try {
      await f.seed()
      const earlyMessage = f.agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'user')!
      const originalPrefix = f.agent.session.snapshotEvents().slice(0, earlyMessage.seq + 1)
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('the original complete decision and actual receipt occur after the early cut')
      const task = (await f.decisions()).at(-1)!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })
      expect(detail.decision!.authorizedBlockNumbers).toHaveLength(1); expect(detail.decision!.receipts).toHaveLength(1)
      const laterMessage = f.agent.session.snapshotEvents().findLast(event => deriveEventMessage(event) !== null)!
      const models = f.trace.slice()
      const early = await f.ctx.shutter.forkAgent(earlyScope.ctx, f.agent.id, earlyMessage.seq, { sessionId: SessionId('before-accepted-decision') })
      expect(early.session.snapshotEvents().slice(0, earlyMessage.seq + 1)).toEqual(originalPrefix)
      expect((await f.ctx.shutter.readDecisionTasks(early.id, selection(f))).items).toEqual([])
      const late = await f.ctx.shutter.forkAgent(lateScope.ctx, f.agent.id, laterMessage.seq, { sessionId: SessionId('after-accepted-decision') })
      expect((await f.ctx.shutter.readCallDetails(late.id, { kind: 'decision-task', taskStartActivityId: task.startActivityId })).decision).toEqual(detail.decision)
      expect((await f.ctx.shutter.readBlocks(late.id, { afterNumber: null, limit: 100 })).blocks[0]!.representation).toBe('reduced')
      expect(f.trace).toEqual(models)
    } finally { try { await earlyScope.dispose() } finally { try { await lateScope.dispose() } finally { await f.dispose() } } }
  })
})
