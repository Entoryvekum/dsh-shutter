import { expect, it } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-scope'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ActivityId } from '../../src/storage/primitives.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
  maintenanceInput,
} from '../maintenance-public-fixture.js'

const prices = {
  models: {
    fixed: {
      fixedCost: 1_000_000,
      tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1, outputPrice: 2 },
        { tierOrdinal: 1, lowerBoundTokens: 4096, hitPrice: 0.75, missPrice: 3, outputPrice: 7 },
      ],
    },
  },
}

async function* reply(inputTokens: number): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
  yield {
    type: 'usage',
    usage: { inputTokens, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 11 },
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

it('keeps independent local/provider tiers and rebuilds only retained bill prefixes at a real message fork', async () => {
  const f = await fixture({ rolloverPrices: prices })
  const consumer = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
  await consumer.await()
  const caller = createScope(consumer.ctx, {})
  const starts = new Map<string, ActivityId[]>()
  const stop = f.ctx.on('shutter/runtime-read-change', (notice) => {
    if (notice.kind !== 'committed' || notice.change.kind !== 'foreground-request-start') return
    const calls = starts.get(notice.sessionId) ?? []
    calls.push(notice.change.activityId)
    starts.set(notice.sessionId, calls)
  })
  let reopened: typeof f | undefined
  try {
    f.setHook(async () => reply(17))
    // The shipped vocabulary encodes this source above the local tier boundary, while
    // the provider independently reports only 22 total input tokens. No meter is stubbed.
    await f.generate('^~`|'.repeat(1400))
    await f.settleForeground(f.agent)
    const firstStart = starts.get(f.agent.id)![0]!
    const first = (
      await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'call', startActivityId: firstStart })
    ).calls[0]!
    expect(first.local).toMatchObject({
      tierOrdinal: 1,
      cacheRead: 0,
      visibleOutputTokens: 1,
      reasoningTokens: 0,
    })
    expect(first.local!.inputTokens).toBeGreaterThanOrEqual(4096)
    expect(first.local!.inputTokens).toBeLessThan(64000)
    expect(first.provider).toMatchObject({
      tierOrdinal: 0,
      quantities: { uncachedInput: 17, cacheRead: 3, cacheWrite: 2, output: 11 },
    })
    expect(first.providerBill).toMatchObject({ status: 'known', amount: 41.75 })
    expect(first.localBill).toMatchObject({
      status: 'known',
      amount: first.local!.inputTokens * 3 + 7,
    })
    const retained = await f.overview()
    const cut = f.agent.session
      .snapshotEvents()
      .findLast((event) => deriveEventMessage(event) !== null)!
    const db = await maintenanceReadDatabase(f)
    let originalLocal, originalProvider
    try {
      originalLocal = db.prepare('SELECT * FROM local_prefixes ORDER BY entryActivityId').all()
      originalProvider = db
        .prepare('SELECT * FROM provider_prefixes ORDER BY entryActivityId')
        .all()
      expect(originalLocal).toHaveLength(1)
      expect(originalProvider).toHaveLength(1)
    } finally {
      db.close()
    }

    f.setHook(async () => reply(4117))
    await f.generate('This later parent bill must stay outside the selected message cut.')
    await f.settleForeground(f.agent)
    const second = (
      await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: 'call',
        startActivityId: starts.get(f.agent.id)![1]!,
      })
    ).calls[0]!
    expect(second.provider?.tierOrdinal).toBe(1)
    expect(second.providerBill).toMatchObject({ status: 'known', amount: 12436.25 })
    const parent = await f.overview()
    expect(parent.provider.purposes.foreground).toMatchObject({ status: 'known', amount: 12478 })
    expect(
      parent.provider.groups
        .filter((group) => group.entryActivityId !== null)
        .map((group) => group.tierOrdinal),
    ).toEqual([0, 1])
    const after = await maintenanceReadDatabase(f)
    try {
      const local = after.prepare('SELECT * FROM local_prefixes ORDER BY entryActivityId').all()
      const provider = after
        .prepare('SELECT * FROM provider_prefixes ORDER BY entryActivityId')
        .all()
      expect(local).toHaveLength(2)
      expect(provider).toHaveLength(2)
      expect(local.slice(0, 1)).toEqual(originalLocal)
      expect(provider.slice(0, 1)).toEqual(originalProvider)
    } finally {
      after.close()
    }

    // Fork commits target facts through the public protected handoff; it does not copy
    // the parent's current aggregate. Post-message calculator acceptance can be repaired
    // with a new activity ID, so compare its original call/end and quantities below.
    const child = await f.ctx.shutter.forkAgent(caller.ctx, f.agent.id, cut.seq, {
      sessionId: SessionId('economic-tier-prefix-child'),
    })
    const inherited = await f.ctx.shutter.readOverview(child.id)
    for (const calculator of ['local', 'provider'] as const) {
      expect(inherited[calculator].purposes).toEqual(retained[calculator].purposes)
      expect(inherited[calculator].total).toEqual(retained[calculator].total)
      expect(
        inherited[calculator].groups.map(({ entryActivityId: _id, ...group }) => group),
      ).toEqual(retained[calculator].groups.map(({ entryActivityId: _id, ...group }) => group))
    }
    expect(inherited.counts).toEqual(retained.counts)
    const inheritedCall = (
      await f.ctx.shutter.readCallDetails(child.id, { kind: 'call', startActivityId: firstStart })
    ).calls[0]!
    expect(inheritedCall.end).toEqual(first.end)
    expect(inheritedCall.originalPrice).toEqual(first.originalPrice)
    expect(inheritedCall.cacheInput).toEqual(first.cacheInput)
    expect(inheritedCall.localBill).toEqual(first.localBill)
    expect(inheritedCall.providerBill).toEqual(first.providerBill)
    expect(inheritedCall.pendingCalculations).toEqual([])
    const childDb = await maintenanceReadDatabase(f, child.id)
    try {
      expect(
        childDb
          .prepare('SELECT * FROM local_prefixes ORDER BY entryActivityId')
          .all()
          .map(({ entryActivityId: _id, ...row }) => row),
      ).toEqual(originalLocal.map(({ entryActivityId: _id, ...row }) => row))
      expect(
        childDb
          .prepare('SELECT * FROM provider_prefixes ORDER BY entryActivityId')
          .all()
          .map(({ entryActivityId: _id, ...row }) => row),
      ).toEqual(originalProvider.map(({ entryActivityId: _id, ...row }) => row))
      expect(
        childDb
          .prepare('SELECT tierOrdinal,output,unresolvedCalls FROM quality_usage_totals')
          .all(),
      ).toEqual([{ tierOrdinal: 1n, output: 1n, unresolvedCalls: 0n }])
    } finally {
      childDb.close()
    }

    f.setHook(async () => reply(17))
    child.followup(maintenanceInput('Continue the retained child independently.'))
    await child.whenIdle()
    await f.settleForeground(child)
    const continued = await f.ctx.shutter.readOverview(child.id)
    expect(continued.provider.purposes.foreground).toMatchObject({ status: 'known', amount: 83.5 })
    expect(continued.counts).toContainEqual(
      expect.objectContaining({
        purpose: 'foreground',
        calls: 2,
        openCalls: 0,
        localIncompleteCalls: 0,
        providerIncompleteCalls: 0,
      }),
    )
    expect(
      continued.provider.groups.find((group) => group.tierOrdinal === 1)!.entryActivityId,
    ).toBeNull()
    const untouched = await f.overview()
    expect(untouched.local).toEqual(parent.local)
    expect(untouched.provider).toEqual(parent.provider)
    expect(untouched.counts).toEqual(parent.counts)
    expect(f.trace).toEqual(['foreground', 'foreground', 'foreground'])
    expect(await f.ctx.sessions.flush(child.session)).toBe(true)
    await caller.dispose()
    await f.dispose()
    reopened = await fixture({ root: f.root, resume: true, rolloverPrices: prices })
    const coldParent = await reopened.overview()
    const coldChild = await reopened.ctx.shutter.readOverview(child.id)
    expect(coldParent.local).toEqual(parent.local)
    expect(coldParent.provider).toEqual(parent.provider)
    expect(coldChild.local).toEqual(continued.local)
    expect(coldChild.provider).toEqual(continued.provider)
    expect(coldChild.counts).toEqual(continued.counts)
    expect(reopened.trace).toEqual([])
  } finally {
    stop()
    try {
      await caller.dispose()
    } finally {
      try {
        await reopened?.dispose()
      } finally {
        await f.dispose()
      }
    }
  }
})
