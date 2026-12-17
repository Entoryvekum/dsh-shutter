import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { deriveEventMessage, SessionId } from '@deepseek-ai/dsh-session'
import { forkRoute, forkSessionFixture as fixture } from '../fork-session-fixture.js'
import { writeSurvivingHistory } from '../lifecycle-fixture.js'
import { readShutterReplacement } from '../../src/source/replacement-carrier.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'

type Host = Awaited<ReturnType<typeof fixture>>
const rolloverPrices = {
  models: {
    fixed: {
      fixedCost: 1_000_000_000,
      tiers: [0, 20000, 82000].map((lowerBoundTokens, tierOrdinal) => ({
        lowerBoundTokens,
        tierOrdinal,
        hitPrice: 1 + tierOrdinal,
        missPrice: 1 + tierOrdinal,
        outputPrice: 2,
      })),
    },
  },
}

// Query the durable facts independently of overview counters. The comparison
// excludes calculator acceptance IDs, which may be newly allocated on recovery.
async function ledger(host: Host, agent = host.agent) {
  const db = await host.database(agent)
  try {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    return {
      boundaries: db.prepare('SELECT * FROM foreground_tier_boundaries ORDER BY tierOrdinal').all(),
      decisions: db
        .prepare(
          'SELECT activityId,decisionKey,beforeMeasurementActivityId,beforeAdoptionActivityId FROM decisions ORDER BY activityId',
        )
        .all(),
      targets: db
        .prepare('SELECT * FROM authorized_applications ORDER BY decisionActivityId,blockNumber')
        .all(),
      receipts: db.prepare('SELECT * FROM replacement_receipts ORDER BY activityId').all(),
      batches: db.prepare('SELECT * FROM compression_completions ORDER BY activityId').all(),
      pending: db.prepare('SELECT * FROM pending_applications ORDER BY blockNumber').all(),
    }
  } finally {
    db.close()
  }
}

async function prepareCut(f: Host) {
  const settled = Promise.withResolvers<boolean>()
  const stop = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary') settled.resolve(ok)
  })
  try {
    await f.generate('establish low price')
    await f.generate('SURVIVING REPORT ' + '7 '.repeat(35000))
    await f.generate('move protection to this message')
    expect(await waitForExecution(settled.promise, AbortSignal.timeout(20000))).toBe(true)
    await f.generate('wait before the branch')
    await f.generate('the retained answer')
    const view = await f.settleForeground(f.agent)
    const prefix = await f.prefix()
    const cut = prefix.findLast((event) => deriveEventMessage(event) !== null)!
    expect(cut.type).toBe('assistant/message')
    expect(view.statistics.summarizedBlocks).toBe(1)
    expect(view.waiting.Hkv.amount).toBeGreaterThan(0)
    expect(view.provider.purposes.foreground.knownSubtotal).toBe(5 * (7 + 2 * 3))
    const facts = await ledger(f)
    expect(facts.boundaries.map((row) => row.tierOrdinal)).toEqual([1])
    return { facts, view, cut, prefix }
  } finally {
    stop()
  }
}

it.each(['truncated', 'divergent'] as const)(
  'rebuilds a %s source after a completed compression and compares it with a live fork',
  async (mode) => {
    const name = 'rebuild-' + mode
    const f = await fixture(name, { rolloverPrices })
    let restored: Host | undefined
    try {
      const { facts, view, cut, prefix } = await prepareCut(f)
      await f.generate('REMOVED APPENDIX ' + '8 '.repeat(10000))
      await f.settleForeground(f.agent)
      const alternative = await f.prefix()
      await f.generate('let the appendix leave protection')
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('apply both replacements')
      const after = await f.settleForeground(f.agent)
      const full = await f.prefix()
      const complete = await ledger(f)
      expect(complete.boundaries.map((row) => row.tierOrdinal)).toEqual([1, 2])
      expect(complete.decisions).toHaveLength(1)
      expect(complete.receipts.map((row) => row.blockNumber)).toEqual([1, 2])
      expect(complete.batches).toHaveLength(1)
      expect(after.statistics.completedCompressions).toBe(1)
      expect(after.waiting.Hkv.amount).toBe(0)
      expect(full.filter((e) => readShutterReplacement(e))).toHaveLength(2)
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut.seq, {
        sessionId: SessionId(name + '-child'),
        agentOptions: forkRoute,
      })
      expect((await f.prefix(child)).slice(0, cut.seq + 1)).toEqual(prefix.slice(0, cut.seq + 1))
      const inherited = await f.ctx.shutter.readOverview(child.id)
      expect(await ledger(f, child)).toEqual(facts)
      expect(inherited.waiting).toEqual(view.waiting)
      expect(inherited.statistics).toEqual(view.statistics)
      expect(inherited.local.purposes).toEqual(view.local.purposes)
      expect(inherited.provider.purposes).toEqual(view.provider.purposes)
      await f.generate('continue the independent branch', child)
      await f.settleForeground(child)
      const sent = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(sent).toContain('SURVIVING REPORT')
      expect(sent).not.toContain('REMOVED APPENDIX')
      expect(await f.prefix()).toEqual(full)
      expect(await ledger(f)).toEqual(complete)
      expect((await f.ctx.shutter.readOverview(f.agent.id)).local).toEqual(after.local)

      // Only the external DSH source changes. Keep the complete parent SQL target.
      const surviving =
        mode === 'truncated'
          ? prefix
          : alternative.map((e) =>
              e.type === 'user/message' &&
              JSON.stringify(e.data.content).includes('REMOVED APPENDIX')
                ? {
                    ...e,
                    data: {
                      ...e.data,
                      content: [{ type: 'text' as const, text: 'ALTERNATIVE ENDING' }],
                    },
                  }
                : e,
            )
      if (mode === 'divergent') expect(JSON.stringify(surviving)).toContain('ALTERNATIVE ENDING')
      const persistenceRoot = await writeSurvivingHistory(
        join(f.root, 'surviving-history'),
        f.agent.session.header,
        surviving,
      )
      await f.dispose()
      restored = await fixture(name, {
        root: f.root,
        resume: true,
        rolloverPrices,
        persistenceRoot,
      })
      const current = await restored.ctx.shutter.readOverview(restored.agent.id)
      const root = await readStorageRoot(restored.storageRoot)
      if (root === undefined) throw new Error('Reconstructed session has no storage root')
      await expect(stat(sessionPaths(root, restored.agent.id).recoveryPath)).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(restored.adapter.requests).toEqual([])
      expect(restored.adapter.maintenanceRequests).toEqual([])
      expect((await restored.prefix()).slice(0, surviving.length)).toEqual(surviving)
      expect(await ledger(restored)).toEqual(facts)
      const blocks = await restored.blocks()
      expect(blocks[0]!.representation).toBe('raw')
      expect(blocks[0]!.summary).not.toBeNull()
      expect(current.statistics).toEqual(view.statistics)
      expect(current.local.purposes.foreground.knownSubtotal).toBe(
        view.local.purposes.foreground.knownSubtotal,
      )
      expect(current.provider.purposes.foreground.knownSubtotal).toBe(
        view.provider.purposes.foreground.knownSubtotal,
      )
      if (mode === 'truncated') {
        expect(current.waiting).toEqual(inherited.waiting)
        expect(current.local.purposes).toEqual(inherited.local.purposes)
        expect(current.provider.purposes).toEqual(inherited.provider.purposes)
      } else {
        expect(current.counts).toContainEqual(
          expect.objectContaining({
            purpose: 'foreground',
            unassociatedSettlements: 1,
            localIncompleteCalls: 1,
            providerIncompleteCalls: 1,
          }),
        )
        expect(current.waiting.Hkv.status).toBe('unknown')
        expect(current.waiting.Hkv.knownSubtotal).toBe(view.waiting.Hkv.knownSubtotal)
      }
      await restored.generate('first request with the surviving prefix')
      await restored.generate('second request after recovery')
      const continued = await restored.settleForeground(restored.agent)
      expect(restored.adapter.maintenanceRequests).toEqual([])
      expect(restored.adapter.requests).toHaveLength(2)
      for (const request of restored.adapter.requests) {
        const body = JSON.stringify(request.messages)
        expect(body).toContain('SURVIVING REPORT')
        expect(body).not.toContain('REMOVED APPENDIX')
        expect(body).not.toContain('Actual prepared fork detail')
        expect(body.includes('ALTERNATIVE ENDING')).toBe(mode === 'divergent')
      }
      expect(await ledger(restored)).toEqual(facts)
      expect((await restored.prefix()).slice(0, surviving.length)).toEqual(surviving)
      await restored.dispose()
      restored = await fixture(name, {
        root: f.root,
        resume: true,
        rolloverPrices,
        persistenceRoot,
      })
      const reopened = await restored.ctx.shutter.readOverview(restored.agent.id)
      expect(reopened.counts).toEqual(continued.counts)
      expect(reopened.waiting).toEqual(continued.waiting)
      expect(reopened.statistics).toEqual(continued.statistics)
      expect(reopened.local).toEqual(continued.local)
      expect(reopened.provider).toEqual(continued.provider)
      expect(await ledger(restored)).toEqual(facts)
      expect(restored.adapter.requests).toEqual([])
      expect(restored.adapter.maintenanceRequests).toEqual([])
    } finally {
      try {
        await restored?.dispose()
      } finally {
        await f.dispose()
      }
    }
  },
  90000,
)

it('cuts a completed batch after its first replacement and finishes only the second on both branches', async () => {
  const name = 'cut-between-replacements'
  const parent = await fixture(name)
  let restored: Host | undefined
  try {
    await parent.seed(2)
    parent.ctx.shutter.requestRollover(parent.agent.session)
    await parent.generate('finish both replacements')
    await parent.settleForeground(parent.agent)
    const full = await parent.prefix()
    const complete = await ledger(parent)
    expect(complete.decisions).toHaveLength(1)
    expect(complete.targets.map((r) => r.blockNumber)).toEqual([1, 2])
    expect(complete.receipts.map((r) => r.blockNumber)).toEqual([1, 2])
    expect(complete.batches).toHaveLength(1)
    expect(complete.pending).toEqual([])
    const cut = full.find((e) => readShutterReplacement(e)?.marker.number === 1)!
    const prefix = full.slice(0, cut.seq + 1)

    async function continueFromCut(f: Host, agent = f.agent) {
      const partial = await ledger(f, agent)
      expect(partial.decisions).toEqual(complete.decisions)
      expect(partial.targets).toEqual(complete.targets)
      expect(partial.receipts).toEqual(complete.receipts.slice(0, 1))
      expect(partial.batches).toEqual([])
      expect(partial.pending.map((row) => row.blockNumber)).toEqual([2])
      expect((await f.blocks(agent)).slice(0, 2).map((b) => b.representation)).toEqual([
        'reduced',
        'raw',
      ])
      const calls = f.adapter.maintenanceRequests.length
      const requests = f.adapter.requests.length
      await f.generate('continue the interrupted batch', agent)
      const done = await f.settleForeground(agent)
      expect(done.statistics.completedCompressions).toBe(1)
      expect(f.adapter.maintenanceRequests).toHaveLength(calls)
      expect(f.adapter.requests).toHaveLength(requests + 1)
      const messages = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(messages).toContain('Actual prepared fork detail 1')
      expect(messages).toContain('Actual prepared fork detail 2')
      expect(messages).not.toContain('UNIQUE FORK ORIGINAL BLOCK')
      const current = await f.prefix(agent)
      expect(current.slice(0, prefix.length)).toEqual(prefix)
      const markers = current.flatMap((e) => readShutterReplacement(e)?.marker ?? [])
      expect(markers.map((m) => m.number)).toEqual([1, 2])
      expect(markers.map((m) => m.ownerSessionId)).toEqual([parent.agent.id, agent.id])
      expect(markers.map((m) => m.decisionKey)).toEqual(
        Array(2).fill(complete.decisions[0]!.decisionKey),
      )
      const result = await ledger(f, agent)
      expect(result.receipts.map((r) => r.blockNumber)).toEqual([1, 2])
      expect(result.decisions).toEqual(complete.decisions)
      expect(result.pending).toEqual([])
      expect(result.batches).toHaveLength(1)
      return partial
    }

    const child = await parent.ctx.shutter.forkAgent(parent.scope().ctx, parent.agent.id, cut.seq, {
      sessionId: SessionId(name + '-child'),
      agentOptions: forkRoute,
    })
    const forkFacts = await continueFromCut(parent, child)
    expect(await parent.prefix()).toEqual(full)
    expect(await ledger(parent)).toEqual(complete)
    const persistenceRoot = await writeSurvivingHistory(
      join(parent.root, 'surviving-history'),
      parent.agent.session.header,
      prefix,
    )
    await parent.dispose()
    restored = await fixture(name, { resume: true, root: parent.root, persistenceRoot })
    expect(restored.adapter.requests).toEqual([])
    expect(restored.adapter.maintenanceRequests).toEqual([])
    expect(await continueFromCut(restored)).toEqual(forkFacts)
  } finally {
    try {
      await restored?.dispose()
    } finally {
      await parent.dispose()
    }
  }
}, 90000)
