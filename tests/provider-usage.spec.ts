import { describe, expect, it } from 'vitest'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { parseTokenUsage, providerQuantities } from '../src/call/provider-usage.js'
import { piAiUsageResponse } from './pi-ai-usage-fixture.js'

describe('DSH provider usage interpretation', () => {
  it.each([
    [0, 0],
    [2, 0],
    [0, 3],
    [2, 3],
  ])(
    'accepts official pi-ai cache mapping (%s, %s) without changing evidence',
    async (read, write) => {
      const chunks = await piAiUsageResponse(read!, write!)
      const usage = chunks.find((chunk) => chunk.type === 'usage')
      if (usage?.type !== 'usage') throw new Error('Official adapter returned no usage')
      expect(Object.hasOwn(usage.usage, 'cacheReadTokens')).toBe(read! > 0)
      expect(Object.hasOwn(usage.usage, 'cacheWriteTokens')).toBe(write! > 0)
      const before = structuredClone(usage.usage)
      expect(providerQuantities(usage.usage)).toEqual({
        uncachedInput: 17,
        cacheRead: read,
        cacheWrite: write,
        output: 11,
      })
      expect(usage.usage).toEqual(before)
    },
  )

  it('separates missing whole usage, known zero and output already containing reasoning', () => {
    expect(providerQuantities(undefined)).toBeNull()
    expect(providerQuantities(null)).toBeNull()
    expect(providerQuantities({ inputTokens: 0, outputTokens: 0 })).toEqual({
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    })
    expect(providerQuantities({ inputTokens: 7, outputTokens: 5, reasoningTokens: 3 })).toEqual({
      uncachedInput: 7,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    })
  })

  it('retains actual all-zero provider usage when the official mapper omits both caches', async () => {
    const chunks = await piAiUsageResponse(0, 0, true)
    const usage = chunks.find((chunk) => chunk.type === 'usage')
    if (usage?.type !== 'usage') throw new Error('Official adapter returned no usage')
    expect(usage.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
    expect(providerQuantities(usage.usage)).toEqual({
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    })
  })

  it.each([null, -1, NaN, Infinity, '0'])(
    'rejects an explicitly invalid cache field (%s)',
    (value) => {
      expect(() =>
        providerQuantities({
          inputTokens: 7,
          outputTokens: 5,
          cacheReadTokens: value,
        } as TokenUsage),
      ).toThrow()
      expect(() =>
        providerQuantities({
          inputTokens: 7,
          outputTokens: 5,
          cacheWriteTokens: value,
        } as TokenUsage),
      ).toThrow()
    },
  )

  it('detaches validated evidence while retaining absent optional fields', () => {
    const raw = { inputTokens: 7, outputTokens: 5 }
    const fixed = parseTokenUsage(raw)
    raw.inputTokens = 99
    expect(fixed).toEqual({ inputTokens: 7, outputTokens: 5 })
    expect(Object.isFrozen(fixed)).toBe(true)
  })
})
