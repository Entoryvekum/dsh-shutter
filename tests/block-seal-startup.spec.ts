import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as shutter from '../src/index.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { lifecycleFixture } from './lifecycle-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const artifacts = { search: nativeArtifacts.search, meter: nativeArtifacts.meter }
const tier = { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 }
// Formal external input values only. The real pure price validator remains the sole rule.
const invalid = [
  undefined, {}, { models: { fixed: { fixedCost: 0, tiers: [{ ...tier, hitPrice: 2 }] } } },
  ...[{ hitPrice: -1 }, { missPrice: -1 }, { hitPrice: NaN }, { missPrice: Infinity }, { hitPrice: 3 }, { hitPrice: undefined }]
    .map(patch => ({ models: { fixed: { fixedCost: 3, tiers: [{ ...tier, ...patch }] } } })),
  ...[-1, Infinity, '20'].map(fixedCost => ({ models: { fixed: { fixedCost, tiers: [{ ...tier }] } } })),
]

describe('current startup price ingress and original SQL adoption', () => {
  it.each(invalid)('rejects invalid current price input before registering listeners or opening source/owned resources: %j', async prices => {
    const f = await lifecycleFixture('startup-invalid-prices', false)
    try {
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'), flush = vi.spyOn(f.ctx.sessions, 'flush')
      // Reflect invokes the actual external boundary with intentionally invalid input,
      // without pretending that it satisfies Config or constructing any fake resource.
      expect(() => Reflect.apply(shutter.apply, undefined, [f.ctx, { ...artifacts, rolloverPrices: prices }])).toThrow()
      expect(open).not.toHaveBeenCalled(); expect(flush).not.toHaveBeenCalled()
      expect(f.ctx.get('shutter')).toBeUndefined(); expect(f.ctx.sessions.list()).toEqual([])
      expect(await readStorageRoot(f.storageRoot)).toBeUndefined(); expect(f.adapter.requests).toEqual([])
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('detaches installation prices before multiple real sessions adopt original rules and never admits a caller-added route', async () => {
    const f = await lifecycleFixture('startup-detached-prices', false)
    const original = { fixedCost: 3, tiers: [{ ...tier }] }, models: Record<string, typeof original> = { fixed: original }, prices = { models }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let installing: Promise<unknown> | undefined
    try {
      const first = (await f.ctx.agents.create({ sessionId: SessionId('original-price-first'), agentOptions: route })).agent
      const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await open(...args), read = handle.read.bind(handle)
        handle.read = async (...range) => { const result = await read(...range); entered.resolve(); await release.promise; return result }
        return handle
      })
      // Load the same compiled public plugin as production fixtures: no src worker URL,
      // source-only Startup stand-in, global storage-open or old scheduler is used.
      const module = await import(new URL('../dist/index.js', import.meta.url).href) as typeof shutter
      const published: string[] = []
      f.ctx.on('shutter/runtime-read-change', notice => { if (notice.kind === 'published') published.push(notice.sessionId) })
      installing = Promise.resolve(f.ctx.plugin(module, { ...artifacts, rolloverPrices: prices }))
      await waitForExecution(entered.promise, AbortSignal.timeout(10000))
      expect(published).not.toContain(first.id)
      // Validation already fixed installation input before this real asynchronous read.
      // Activation is not publication and these caller edits grant no new route.
      original.fixedCost = 300; original.tiers[0]!.hitPrice = 100; original.tiers[0]!.missPrice = 200
      delete models.fixed; models.addedLater = { fixedCost: 0, tiers: [{ ...tier, hitPrice: 0, missPrice: 0 }] }
      release.resolve(); await installing
      for (const id of ['original-price-first', 'original-price-second']) {
        const agent = id === 'original-price-first' ? first : (await f.ctx.agents.create({ sessionId: SessionId(id), agentOptions: route })).agent
        expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'pending', enabled: true })
        // Empty creates do not build or meter hypothetical sessions; first real input
        // owns enrollment and this immutable price adoption in its actual transaction.
        if (id === 'original-price-first') expect(await readStorageRoot(f.storageRoot)).toBeUndefined()
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'adopt the installation rule' }] })); await agent.whenIdle()
        const overview = await f.settleForeground(agent)
        expect(overview.prices).toHaveLength(1)
        expect(overview.prices[0]).toMatchObject({ fixedCost: 3, tiers: [tier] })
        expect(overview.local.purposes.foreground.status).toBe('known')
      }
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('not-in-installed-prices'), agentOptions: { ...route, model: 'addedLater' } })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'caller edits cannot authorize this route' }] })); await agent.whenIdle()
      expect(f.ctx.shutter.readAdmissionStatus(agent.session)).toEqual({ kind: 'ordinary' })
      expect(f.ctx.tools.getAll(agent).some(tool => tool.name === 'fetch_block')).toBe(false)
      expect(f.adapter.requests).toHaveLength(3)
      expect(Object.isFrozen(prices)).toBe(false); expect(Object.isFrozen(original)).toBe(false); expect(Object.isFrozen(original.tiers[0])).toBe(false)
    } finally { release.resolve(); await Promise.allSettled(installing === undefined ? [] : [installing]); vi.restoreAllMocks(); await f.dispose() }
  })
})
