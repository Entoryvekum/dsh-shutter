import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { RuntimePrices } from '../src/runtime/runtime-prices.js'
import { maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>
const prices = { models: {
  fixed: { fixedCost: 1_000_000_000, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.125, missPrice: 1, outputPrice: 2 }] },
  costly: { fixedCost: 2_000_000_000, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.75, missPrice: 3, outputPrice: 2 }] },
  cheap: { fixedCost: 3_000_000_000, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 0, outputPrice: 2 }] },
} } satisfies RuntimePrices

/** Real expired prepared interval, held by explicit silence. Ordinary calls keep recording
 * their actual routes/prices/H/fees while no automatic four-tier job can reset this sample. */
async function prepare(f: Fixture) {
  await f.seed()
  const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('observe original route prices', 'AUTH') })
  try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('hold the real continuous prepared interval') }
  finally { remove(); f.setHook(undefined) }
  const block = (await f.blocks())[0]!
  expect(block.sample).toMatchObject({reducedContextTokens:expect.any(Number),minimalContextTokens:expect.any(Number)}); expect(block.candidateMeasurementActivityId).not.toBeNull()
  expect((await f.overview()).maintenance.mode).toBe('silenced')
  return block
}

describe('actual original-price model changes and settlements', () => {
  it('rejects an unconfigured managed route before dispatch without losing original H or poisoning a later known route', async () => {
    const f = await fixture({ rolloverPrices: prices })
    try {
      const block = await prepare(f), before = await f.overview(), calls = f.adapter.requests.length
      f.selectModel('unknown'); await f.generate('there is no configured actual price for this managed call')
      const rejected = await f.overview()
      expect(f.adapter.requests).toHaveLength(calls)
      expect(rejected.waiting).toEqual(before.waiting); expect(rejected.prices).toEqual(before.prices)
      expect(rejected.local).toEqual(before.local); expect(rejected.provider).toEqual(before.provider)
      expect(rejected.routes.some(route => route.model === 'unknown')).toBe(false)
      f.selectModel('costly'); await f.generate('a genuine known route remains usable after the rejected proposal')
      expect(f.adapter.requests).toHaveLength(calls + 1)
      const sample = block.sample!
      expect((await f.overview()).waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + 0.75 * (sample.rawContextTokens - sample.reducedContextTokens!) })
    } finally { await f.dispose() }
  })

  it('keeps the original fixed sample through A to B to zero-hit to A and accumulates each actual route once', async () => {
    const f = await fixture({ rolloverPrices: prices })
    try {
      const block = await prepare(f), sample = block.sample!, weight = sample.rawContextTokens - sample.reducedContextTokens!
      expect(weight).toBeGreaterThan(0)
      const before = await f.overview(), requests = f.adapter.requests.length, raw = f.agent.session.snapshotEvents()
      expect(before.waiting.Hkv.status).toBe('known')
      for (const model of ['fixed', 'costly', 'cheap', 'fixed'] as const) { f.selectModel(model); await f.generate(`actual waiting on ${model}`) }
      const after = await f.overview(), same = (await f.blocks())[0]!
      expect(same.sample).toEqual(sample); expect(same.candidateMeasurementActivityId).toBe(block.candidateMeasurementActivityId)
      expect(after.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + weight * (0.125 + 0.75 + 0 + 0.125) })
      expect(f.adapter.requests).toHaveLength(requests + 4)
      for (const [model, calls] of [['costly', 1], ['cheap', 1]] as const) {
        const route = after.routes.find(route => route.model === model)!
        expect(after.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls).toBe(calls)
      }
      const route = after.routes.find(route => route.model === 'fixed')!
      expect(after.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls)
        .toBe(before.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls + 2)
      expect(f.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(raw)
    } finally { await f.dispose() }
  })

  it('retains original adoption groups on restart even when configuration removes an old model, then adopts a new rule only for a real future call', async () => {
    const f = await fixture({ rolloverPrices: prices })
    let restored: Fixture | undefined
    try {
      const block = await prepare(f), sample = block.sample!
      f.selectModel('costly'); await f.generate('the original B price must survive configuration replacement')
      await f.settleForeground(f.agent)
      const before = await f.overview(), raw = f.agent.session.snapshotEvents()
      const replacement = { models: { fixed: { fixedCost: 11, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.25, missPrice: 1.5, outputPrice: 4 }] } } } satisfies RuntimePrices
      await f.stop()
      restored = await fixture({ root: f.root, resume: true, rolloverPrices: replacement })
      const cold = await restored.overview()
      expect(cold.prices).toEqual(before.prices); expect(cold.waiting).toEqual(before.waiting)
      expect(cold.local).toEqual(before.local); expect(cold.provider).toEqual(before.provider)
      expect((await restored.blocks())[0]!.sample).toEqual(sample)
      expect(restored.trace).toEqual([])
      restored.selectModel('fixed'); await restored.generate('only this real future A call gets the replacement rule')
      const current = await restored.overview(), oldIds = new Set(before.prices.map(rule => rule.activityId))
      expect(current.prices.filter(rule => oldIds.has(rule.activityId))).toEqual(before.prices)
      const adopted = current.prices.filter(rule => !oldIds.has(rule.activityId))
      expect(adopted).toHaveLength(1); expect(adopted[0]!.tiers[0]!.hitPrice).toBe(0.25)
      expect(current.local.groups.filter(group => oldIds.has(group.priceActivityId))).toEqual(before.local.groups)
      expect(current.provider.groups.filter(group => oldIds.has(group.priceActivityId))).toEqual(before.provider.groups)
      const weight = sample.rawContextTokens - sample.reducedContextTokens!
      expect(current.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + 0.25 * weight })
      expect(restored.adapter.requests).toHaveLength(1)
      expect(restored.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(raw)
    } finally { try { await restored?.dispose() } finally { await f.dispose() } }
  })

  it('prices a usage-bearing failed attempt by its actual request rather than a later header proposal', async () => {
    const f = await fixture({ rolloverPrices: prices })
    try {
      const block = await prepare(f), sample = block.sample!, before = await f.overview()
      vi.spyOn(f.adapter, 'stream').mockImplementationOnce(async function* (request) {
        f.trace.push('foreground'); f.adapter.requests.push(request)
        expect(request.model).toBe('fixed')
        const header = f.agent.session.requestHeader()
        if (header === undefined) throw new Error('The actual request has no fixed public header')
        f.agent.session.append('request/header', { reason: 'change', header: { ...header, config: { ...header.config, model: 'costly' } } })
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'failed after actual usage' } } }
      })
      await f.generate('the late header must not reprice the issued request')
      await f.settleForeground(f.agent)
      const after = await f.overview(), route = after.routes.find(route => route.model === 'fixed')!
      expect(after.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls)
        .toBe(before.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls + 1)
      expect(after.routes.some(route => route.model === 'costly')).toBe(false)
      expect(after.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + 0.125 * (sample.rawContextTokens - sample.reducedContextTokens!) })
      const original = after.prices.filter(rule => rule.routeId === route.routeId).at(-1)!
      expect(after.provider.groups.find(group => group.priceActivityId === original.activityId)!.quantities.foreground)
        .toEqual({ uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 0 })
      expect(after.provider.purposes.foreground.knownSubtotal).toBe(5)
    } finally { await f.dispose() }
  })

  it('does not add H for a no-response error, while one usage failure and one empty success each settle once in the same real request retry chain', async () => {
    const f = await fixture({ rolloverPrices: prices })
    let remove: (() => void) | undefined
    try {
      const block = await prepare(f), before = await f.overview(), sample = block.sample!
      f.selectModel('costly')
      remove = f.ctx.on('agent/request-finish', async ({ reason }, next) => reason.kind === 'error' ? { kind: 'retry' as const } : next())
      let attempt = 0
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        f.trace.push('foreground'); f.adapter.requests.push(request); attempt++
        if (attempt === 2) yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield attempt < 3 ? { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'explicit user-approved retry' } } }
          : { type: 'finish', reason: { kind: 'stop' } }
      })
      await f.generate('retry the failed actual requests with their independent original identities')
      expect(attempt).toBe(3)
      const after = await f.overview(), route = after.routes.find(route => route.model === 'costly')!
      expect(after.counts.find(value => value.routeId === route.routeId && value.purpose === 'foreground')!.calls).toBe(3)
      expect(after.waiting.Hkv).toMatchObject({ status: 'known', amount: before.waiting.Hkv.amount! + 2 * 0.75 * (sample.rawContextTokens - sample.reducedContextTokens!) })
      expect(after.provider.purposes.foreground.knownSubtotal).toBe(15)
    } finally { remove?.(); await f.dispose() }
  })
})
