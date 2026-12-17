import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { filterNativeAutoCompaction } from '../src/measurement/native-compaction.js'
import { createStartupTestContext } from './startup-context.js'

const nativeModule = import.meta.resolve('@deepseek-ai/dsh-compaction-basic')
const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const policy = (ctx: Context) => filterNativeAutoCompaction(ctx, () => false).ready

/** Mount actual backends through Loader so export identity and isolated scopes are exercised. */
async function fixture() {
  const f = await createStartupTestContext(false)
  try {
    await f.ctx.loader.root.update([...f.ctx.loader.root.data,
      { id: 'native-meter', name: import.meta.resolve('@deepseek-ai/dsh-token-meter') },
      { id: 'native', name: nativeModule, config: { headroomTokens: 1024, maxTokens: 512 } },
      { id: 'isolated', name: 'cordis:group', group: true, isolate: { compaction: true },
        config: [{ id: 'isolated-native', name: nativeModule, config: { thresholdRatio: 0.7, auto: true } }] },
      { id: 'manual-only', name: 'cordis:group', group: true, isolate: { compaction: true },
        config: [{ id: 'manual-native', name: nativeModule, config: { auto: false } }] },
    ])
    await f.ctx.loader.await()
    return f
  } catch (cause: unknown) { await f.dispose(); throw cause }
}

/** Read one exact Loader owner, rather than whichever compaction service the root exposes. */
function native(ctx: Context, id = 'native'): BasicCompactionEngine {
  const entry = [...ctx.loader.entries()].find(entry => entry.options.id === id)
  if (entry?.fiber === undefined) throw new Error(`Missing native backend ${id}`)
  return entry.fiber.ctx.compaction as BasicCompactionEngine
}

describe('native automatic compaction ownership', () => {
  it('covers existing and future isolated backends without changing raw configuration or manual-only instances', async () => {
    const f = await fixture()
    try {
      const original = structuredClone(native(f.ctx).config)
      const manual = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'manual-native')!
      const manualRestarts = vi.spyOn(manual.fiber!, 'restart')
      const raw = JSON.stringify(f.ctx.loader.root.data)
      const owner = await f.ctx.plugin(policy)
      expect(native(f.ctx).config).toEqual(original)
      expect(native(f.ctx, 'isolated-native').config.auto).toBe(true)
      expect(manualRestarts).not.toHaveBeenCalled()
      expect(JSON.stringify(f.ctx.loader.root.data)).toBe(raw)

      await f.ctx.loader.root.update([...f.ctx.loader.root.data, {
        id: 'late', name: 'cordis:group', group: true, isolate: { compaction: true },
        config: [{ id: 'late-native', name: nativeModule, config: { auto: true } }],
      }])
      await f.ctx.loader.await()
      expect(native(f.ctx, 'late-native').config.auto).toBe(true)
      const currentRaw = JSON.stringify(f.ctx.loader.root.data)
      await owner.dispose()
      expect(native(f.ctx).config).toEqual(original)
      expect(native(f.ctx, 'isolated-native').config.auto).toBe(true)
      expect(native(f.ctx, 'late-native').config.auto).toBe(true)
      expect(manualRestarts).not.toHaveBeenCalled()
      expect(JSON.stringify(f.ctx.loader.root.data)).toBe(currentRaw)
    } finally { await f.dispose() }
  })

  it('restores the latest user configuration and leaves unrelated automatic features alone', async () => {
    const f = await fixture()
    try {
      let unrelated: unknown
      await f.ctx.plugin((_ctx: Context, config: { auto: boolean }) => { unrelated = config }, { auto: true })
      const owner = await f.ctx.plugin(policy)
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'native')!
      const config = { auto: true, thresholdRatio: 0.6, headroomTokens: 3072, maxTokens: 256 }
      await entry.update({ config })
      await f.ctx.loader.await()
      expect(native(f.ctx).config).toMatchObject(config)
      expect(entry.options.config).toEqual(config)
      await owner.dispose()
      expect(native(f.ctx).config).toMatchObject(config)
      expect(unrelated).toEqual({ auto: true })
      const nextOwner = await f.ctx.plugin(policy)
      await entry.update({ config: { ...config, auto: false } })
      await nextOwner.dispose()
      expect(native(f.ctx).config).toMatchObject({ ...config, auto: false })
    } finally { await f.dispose() }
  })

  it('drains an in-flight reload before restoring an owner disposed during installation', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    try {
      const entry = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'native')!
      entry.fiber!.ctx.effect(() => async () => { entered.resolve(); await release.promise })
      const owner = f.ctx.plugin(policy)
      await entered.promise
      let closed = false
      const closing = owner.dispose().then(() => { closed = true })
      await setImmediate()
      expect(closed).toBe(false)
      release.resolve()
      await closing
      expect(native(f.ctx).config.auto).toBe(true)
    } finally { release.resolve(); await f.dispose() }
  })

  it('permits generation, model switches and real manual compaction while suppressing automatic recovery', async () => {
    const f = await fixture()
    try {
      await f.ctx.plugin(policy)
      vi.spyOn(f.adapter, 'resolveModel').mockImplementation(async (provider, id) => ({
        provider, id, name: id, context: { contextWindow: 8192 }, defaultMaxTokens: 128,
      }))
      const stream = f.adapter.stream.bind(f.adapter)
      let summaries = 0, overflow = false
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        if (request.purpose === 'compaction') {
          summaries += 1
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Remember the supplied evidence.' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (overflow) { overflow = false; throw new LlmError('Test context overflow', 'CONTEXT_WINDOW_EXCEEDED') }
        yield* stream(request)
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('native-manual'), agentOptions: route })
      agent.followup(input('evidence '.repeat(8000))); await agent.whenIdle()
      agent.model.select({ ...route, model: 'another-model' })
      agent.followup(input('continue with the new model')); await agent.whenIdle()
      expect(f.adapter.requests.map(request => request.model)).toEqual(['fixed', 'another-model'])
      expect(summaries).toBe(0)
      expect(f.events.filter(event => event.type === 'compaction/start')).toHaveLength(0)

      overflow = true
      agent.followup(input('overflow request')); await agent.whenIdle()
      expect(f.events.some(event => event.type === 'assistant/attempt')).toBe(true)
      expect(summaries).toBe(0)
      expect(f.events.filter(event => event.type === 'compaction/start')).toHaveLength(0)

      const originals = agent.session.snapshotEvents()
      const result = await native(f.ctx).compactNow(agent, new AbortController().signal)
      expect(result).not.toBeNull()
      expect(summaries).toBe(1)
      expect(agent.session.snapshotEvents().slice(0, originals.length)).toEqual(originals)
      expect(f.events.filter(event => event.type === 'compaction/summary')).toHaveLength(1)
      expect(agent.session.deriveMessages().some(message => JSON.stringify(message.content).includes('Remember the supplied evidence.'))).toBe(true)
    } finally { await f.dispose() }
  })

  it('follows the actual Shutter enable/disable lifecycle and does not restart backends during host shutdown', async () => {
    const f = await fixture()
    let disposed = false
    try {
      await f.ctx.loader.root.update([...f.ctx.loader.root.data,
        { id: 'shutter', name: new URL('../dist/index.js', import.meta.url).href,
          config: { rolloverPrices: { models: { fixed: { fixedCost: 3, tiers: [
            { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 },
          ] } } } } },
      ])
      await f.ctx.loader.await()
      expect(f.ctx.get('shutter')).toBeDefined()
      expect(native(f.ctx).config.auto).toBe(true)
      expect(native(f.ctx, 'isolated-native').config.auto).toBe(true)
      const entry = f.ctx.loader.resolve('shutter')
      await entry.update({ disabled: true }); await f.ctx.loader.await()
      expect(native(f.ctx).config.auto).toBe(true)
      await entry.update({ disabled: false }); await f.ctx.loader.await()
      expect(native(f.ctx).config.auto).toBe(true)

      const root = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'native')!
      const restarts = vi.spyOn(root.fiber!, 'restart')
      await f.dispose(); disposed = true
      expect(restarts).not.toHaveBeenCalled()
    } finally { if (!disposed) await f.dispose() }
  })
})
