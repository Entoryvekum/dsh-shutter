import { DatabaseSync } from 'node:sqlite'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { activityId } from '../src/storage/primitives.js'
import { lifecycleFixture } from './lifecycle-fixture.js'
import { piAiUsageResponse } from './pi-ai-usage-fixture.js'

describe('official provider cache mapping through foreground storage', () => {
  it.each([
    [0, 0],
    [2, 0],
    [0, 3],
    [2, 3],
  ])('keeps mapped usage, original price and cold bills (%s, %s)', async (read, write) => {
    const chunks = await piAiUsageResponse(read!, write!)
    const f = await lifecycleFixture('provider-cache-defaults')
    const handle = await f.ctx.agents.create({
      sessionId: SessionId(`provider-${read}-${write}`),
      agentOptions: { provider: 'startup-test', model: 'fixed' },
    })
    const caller = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} })
    await caller.await()
    const childScope = createScope(caller.ctx, {})
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      f.adapter.requests.push(request)
      yield* chunks
    })
    try {
      handle.agent.followup(
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Retain real provider usage and original prices' }],
        }),
      )
      await handle.agent.whenIdle()
      // Agent idle is not a SQL completion barrier. Dispose the owned handle, then
      // inspect and cold-read only after the actual owner has joined its local work.
      await handle.dispose()
      const root = await readStorageRoot(f.storageRoot)
      if (root === undefined)
        throw new Error('Actual foreground never created its managed database')
      const database = new DatabaseSync(sessionPaths(root, handle.agent.id).databasePath, {
        readOnly: true,
      })
      let start
      try {
        const row = database.prepare('SELECT startActivityId FROM foreground_requests').get()
        if (row === undefined) throw new Error('Actual foreground never committed its start')
        start = activityId(Number(row.startActivityId))
      } finally {
        database.close()
      }
      const detail = await f.ctx.shutter.readCallDetails(handle.agent.id, {
        kind: 'call',
        startActivityId: start,
      })
      const call = detail.calls[0]!
      expect(call.provider!.quantities).toEqual({
        uncachedInput: 17,
        cacheRead: read,
        cacheWrite: write,
        output: 11,
      })
      expect(call.providerBill.status).toBe('known')
      expect(call.providerBill.amount).toBeCloseTo(17 + read! * 0.5 + write! + 11 * 2)
      expect(call.local!.inputTokens).toBeGreaterThan(0)
      const overview = await f.ctx.shutter.readOverview(handle.agent.id)
      expect(overview.counts).toContainEqual(
        expect.objectContaining({ purpose: 'foreground', providerIncompleteCalls: 0 }),
      )
      const source = await f.ctx.sessionPersistence.open(handle.agent.id, 'read')
      let prefix
      try {
        prefix = (await source.read(0)).events
      } finally {
        await source.close()
      }
      const settlement = prefix.findLast((event) => event.type === 'assistant/message')
      if (settlement?.type !== 'assistant/message')
        throw new Error('Actual mapped response has no durable settlement')
      expect(settlement.data.usage).toMatchObject({ inputTokens: 17, outputTokens: 11 })
      expect(Object.hasOwn(settlement.data.usage!, 'cacheReadTokens')).toBe(read! > 0)
      expect(Object.hasOwn(settlement.data.usage!, 'cacheWriteTokens')).toBe(write! > 0)
      if (read === 0 && write === 0) {
        const child = await f.ctx.shutter.forkAgent(
          childScope.ctx,
          handle.agent.id,
          settlement.seq,
          {
            sessionId: SessionId('provider-cache-defaults-child'),
            agentOptions: { provider: 'startup-test', model: 'fixed' },
          },
        )
        const inherited = await f.ctx.shutter.readCallDetails(child.id, {
          kind: 'call',
          startActivityId: start,
        })
        expect(inherited.calls[0]!.provider).toEqual(call.provider)
        expect(inherited.calls[0]!.providerBill).toEqual(call.providerBill)
      }
      await handle.dispose()
      const cold = await f.ctx.shutter.readCallDetails(handle.agent.id, {
        kind: 'call',
        startActivityId: start,
      })
      expect(cold.calls[0]!.provider).toEqual(call.provider)
      expect(cold.calls[0]!.providerBill).toEqual(call.providerBill)
    } finally {
      adapter.mockRestore()
      await childScope.dispose()
      await handle.dispose()
      await f.dispose()
    }
  })
})
