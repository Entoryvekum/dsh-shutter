import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as shutter from '../src/index.js'
import { createStartupTestContext } from './startup-context.js'
import { ownerPeer } from './gateway-fixture.js'

const unreadPrices = {
  get rolloverPrices(): never {
    throw new Error('Price validation was reached before host path validation')
  },
}

describe('host-owned default Shutter directory', () => {
  it.each([
    { storageRoot: 'removed' },
    { tolerance: 0.1 },
    { search: { executablePath: 'search', path: 'typo' } },
    { meter: { executablePath: 'meter', tokenizerPath: 'tokens', typo: true } },
  ])('rejects unknown configuration before installing any services (%j)', async (extra) => {
    const ctx = new Context()
    try {
      ctx.provide('dshHomePath', () => process.cwd())
      expect(() => shutter.apply(ctx, { rolloverPrices: {}, ...extra })).toThrow(/unrecognized_keys/)
      expect(ctx.get('shutter')).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects unsupported local targets before installing the plugin', async () => {
    const ctx = new Context()
    try {
      ctx.provide('dshHomePath', () => process.cwd())
      const config = {rolloverPrices:{}, reasoningEffortMapping:{models:{fixed:{extended:'typo'}}}}
      expect(() => shutter.apply(ctx, config as unknown as shutter.Config)).toThrow(/reasoningEffortMapping/)
      expect(ctx.get('shutter')).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('activates when the host provides the missing directory service', async () => {
    const f = await createStartupTestContext(false)
    try {
      const scope = f.ctx.isolate('dshHomePath')
      const module = await import(new URL('../dist/index.js', import.meta.url).href) as typeof shutter
      const home = vi.fn(() => f.storageRoot)
      const plugin = scope.plugin(module, {
        ui: false,
        rolloverPrices: { models: { fixed: { fixedCost: 3, tiers: [
          { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 },
        ] } } },
      })
      expect(scope.get('shutter')).toBeUndefined()
      scope.provide('dshHomePath', home)
      await plugin
      await vi.waitFor(() => expect(scope.get('shutter')).toBeDefined())
      expect(home).toHaveBeenCalledExactlyOnceWith('shutter')
    } finally { await f.dispose() }
  })

  it.each([undefined, null, 0, {}])('rejects an unavailable host path service before installing resources (%j)', async resolver => {
    const ctx = new Context()
    try {
      if (resolver !== undefined) ctx.provide('dshHomePath', resolver)
      expect(() => shutter.apply(ctx, unreadPrices)).toThrow('requires the host dshHomePath service')
      expect(ctx.get('shutter')).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each([undefined, null, 0, {}, '', 'relative/root', '/bad\0root', '/bad\ud800root'])('rejects an invalid host result before reading prices or installing resources (%j)', async root => {
    const ctx = new Context(), home = vi.fn(() => root)
    try {
      ctx.provide('dshHomePath', home)
      expect(() => shutter.apply(ctx, unreadPrices)).toThrow("dshHomePath('shutter') must return")
      expect(home).toHaveBeenCalledExactlyOnceWith('shutter')
      expect(ctx.get('shutter')).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('starts without a storage option, exports watch, and retains the fixed default through real calls and reopening', async () => {
    const f = await createStartupTestContext(false, { uiTransport: true })
    const storageRoot = join(f.storageRoot, 'unmaterialized-shutter-root')
    const unusedRoot = join(f.storageRoot, 'later-host-directory')
    const home = vi.fn(() => storageRoot), cancellation = new AbortController()
    const module = await import(new URL('../dist/index.js', import.meta.url).href) as typeof shutter
    try {
      f.ctx.set('dshHomePath', home)
      await f.ctx.plugin(module, {
        rolloverPrices: { models: { fixed: { fixedCost: 3, tiers: [
          { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 },
        ] } } },
      })
      expect(home).toHaveBeenCalledExactlyOnceWith('shutter')
      expect(f.ctx.get('shutter')).toBeDefined()
      await expect(stat(storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(f.ctx.agents.list()).toEqual([])
      expect(f.adapter.requests).toEqual([])
      const stream = await f.ctx.typertGateway.stream({ namespace: 'shutterUI', method: 'watch',
        args: {}, signal: cancellation.signal, peer: ownerPeer(f.ctx) })
      for await (const snapshot of stream) {
        expect(snapshot).toMatchObject({ activities: [], publishedSessionIds: [] })
        break
      }
      // Resolution is fixed at installation; later host changes cannot move an active owner.
      home.mockReturnValue(unusedRoot)
      const id = SessionId('default-directory-reopen')
      const handle = await f.ctx.agents.create({ sessionId: id,
        agentOptions: { provider: 'startup-test', model: 'fixed' } })
      try {
        handle.agent.followup(createUserMessage({ source: { kind: 'user' },
          content: [{ type: 'text', text: 'Use the host default directory.' }] }))
        await handle.agent.whenIdle()
        const before = await f.settleForeground(handle.agent)
        expect(before.enrollmentActivityId).toBeGreaterThan(0)
        expect(before.local.purposes.foreground.status).toBe('known')
        expect((await stat(storageRoot)).isDirectory()).toBe(true)
        await handle.dispose()
        const resumed = await f.ctx.agents.resume({ resumeSessionId: id,
          agentOptions: { provider: 'startup-test', model: 'fixed' } })
        try {
          const after = await f.ctx.shutter.readOverview(id)
          expect(after.enrollmentActivityId).toBe(before.enrollmentActivityId)
          expect(after.counts).toEqual(before.counts)
          expect(f.adapter.requests).toHaveLength(1)
        } finally { await resumed.dispose() }
      } finally { await handle.dispose() }
      expect(home).toHaveBeenCalledTimes(1)
      await expect(stat(unusedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { cancellation.abort(); await f.dispose() }
  })
})
