import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { MaintenanceResponseAssembler, readMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'

const text: StreamChunk = { type: 'text-delta', index: 1, text: 'real ordinary output' }
const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }
const finish: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const route = { provider: 'maintenance-sdk', model: 'fixed' }

/** Real public SDK output only. The adapter is controlled; no private source/cleanup API. */
function fixture(cleanup: boolean) {
  const ctx = new Context(), runtime = new LlmRuntime(ctx), assembler = new MaintenanceResponseAssembler(route)
  class Adapter extends LlmAdapter {
    async *stream() {
      try { yield text; if (!cleanup) { yield usage; yield finish } }
      finally { if (cleanup) { yield usage; yield finish } }
    }
  }
  runtime.registerAdapter([route.provider], new Adapter())
  const request: GenerateOptions = { ...route,
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixed maintenance input' }] })] }
  return { ctx, runtime, assembler, request, dispose: () => ctx.fiber.dispose() }
}

describe('maintenance response over the original public SDK vocabulary', () => {
  it.each(['ordinary', 'cancelled'] as const)('retains only public %s material and pure cold JSON', async mode => {
    const f = fixture(mode === 'cancelled'), iterator = f.runtime.stream(f.request)[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      expect(first).toEqual({ done: false, value: text })
      canonicalJson(first.value); expect(Object.getOwnPropertySymbols(first.value!)).toEqual([])
      f.assembler.push({ time: 0, chunk: first.value! })
      if (mode === 'cancelled') await iterator.return?.()
      else for (;;) {
        const step = await iterator.next()
        if (step.done) break
        canonicalJson(step.value)
        f.assembler.push({ time: 1, chunk: step.value })
      }
      const result = f.assembler.finish(mode === 'ordinary' ? { kind: 'complete' }
        : { kind: 'cancelled', error: new Error('actual caller cancelled') }, true)
      const cold = readMaintenanceResponse(JSON.parse(canonicalJson(result.response)))
      expect(cold.assembledResponse).toEqual([{ type: 'text', text: 'real ordinary output' }])
      expect(cold.streamOutcome.usage).toEqual(mode === 'ordinary' && usage.type === 'usage' ? usage.usage : undefined)
      expect(result.endKind).toBe(mode === 'ordinary' ? 'complete' : 'cancelled')
      expect(Object.keys(cold.streamOutcome).sort()).toEqual(mode === 'ordinary' ? ['finish', 'usage'] : ['error'])
      expect(cold.replayMessage === null).toBe(mode === 'cancelled')
    } finally { await iterator.return?.(); await f.dispose() }
  })

  it.each(['shallow', 'deep', 'filter', 'rewrite'] as const)('uses public middleware %s output without occurrence tokens', async mode => {
    const f = fixture(false)
    f.ctx.on('llm/stream', (_request, next) => (async function* () {
      for await (const chunk of next()) {
        if (mode === 'filter' && chunk.type === 'usage') continue
        yield mode === 'deep' ? structuredClone(chunk) : mode === 'rewrite' && chunk.type === 'usage'
          ? { ...chunk, usage: { inputTokens: 999, outputTokens: 888 } } : { ...chunk }
      }
    })())
    try {
      for await (const chunk of f.runtime.stream(f.request)) {
        canonicalJson(chunk)
        f.assembler.push({ time: 0, chunk })
      }
      const result = f.assembler.finish({ kind: 'complete' }, true)
      const cold = readMaintenanceResponse(JSON.parse(canonicalJson(result.response)))
      expect(result.endKind).toBe('complete')
      expect(cold.assembledResponse).toEqual([{ type: 'text', text: 'real ordinary output' }])
      expect(cold.streamOutcome.usage).toEqual(mode === 'filter' ? undefined : mode === 'rewrite'
        ? { inputTokens: 999, outputTokens: 888 } : { inputTokens: 7, outputTokens: 3 })
    } finally { await f.dispose() }
  })

  it('rejects invalid public timed shells before invoking getters or publishing response', () => {
    let getters = 0
    const shells = [Object.assign({ time: 0, chunk: text }, { [Symbol('foreign-envelope')]: true }),
      Object.defineProperty({ time: 0, chunk: text }, 'hidden', { value: 1 }),
      Object.defineProperty({ time: 0, chunk: text }, 'time', { enumerable: true, get() { getters++; return 0 } }),
      Object.defineProperty({ time: 0, chunk: text }, 'chunk', { enumerable: true, get() { getters++; return text } }),
      new Proxy({ time: 0, chunk: text }, { ownKeys(target) { getters++; return Reflect.ownKeys(target) } }),
      { time: -0, chunk: text }, { time: NaN, chunk: text }]
    for (const shell of shells) expect(() => new MaintenanceResponseAssembler(route).push(shell)).toThrow()
    expect(getters).toBe(0)
  })
})
