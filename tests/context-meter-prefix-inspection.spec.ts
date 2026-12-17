import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterContext, MeterInspection } from '../src/measurement/context-meter.js'

const options = nativeArtifacts.meter
const tool = { name: 'read', description: 'Read', parameters: { type: 'object' } }

describe('explicit complete-prefix inspection inputs', () => {
  it.each([false, true])('compares full I to an empty remaining plan with actual scaffold and tools=%s', async tools => {
    const meter = new ContextMeter(options)
    try {
      for (const reasoningEffort of ['none', 'high'] as const) {
        const prefix: MeterContext = { messages: [], tools: tools ? [tool] : [], reasoningEffort }
        const context: MeterContext = { ...prefix, messages: [{ role: 'user', content: [{ type: 'text', text: 'actual user input' }] }] }
        const result = await meter.inspect({ inputs: [
          { id: 'I', context, blocks: [{ id: 'source', messageIndices: [0] }] },
          { id: 'plan', prefix, blocks: [{ id: 'empty', messageIndices: [] }] },
        ], comparisons: [{ id: 'p', left: 'I', right: 'plan' }] })
        expect(result.inputs[0]!.inputTokens).toBe(await meter.countRequest(context))
        expect(result.inputs[1]!.inputTokens).toBe(await meter.countPrefix(prefix))
        expect(result.inputs[1]!.inputTokens).toBeGreaterThan(0)
        expect(result.inputs[1]!.blocks[0]).toEqual({ id: 'empty', ranges: [], start: null, end: null })
        const p = result.comparisons[0]!
        expect(p.firstDifferenceTokens).toBe(p.sharedPrefixTokens)
        expect(p.firstDifferenceTokens).toBeGreaterThan(0)
        expect(p.firstDifferenceTokens).toBeLessThan(Math.min(result.inputs[0]!.inputTokens, result.inputs[1]!.inputTokens))
        expect(p.leftIsPrefix).toBe(false)
        expect(p.rightIsPrefix).toBe(false)
        await expect(meter.countRequest(prefix)).rejects.toThrow('nonempty')
      }
    } finally { await meter.dispose() }
  })

  it('shares the pure encoding/hash across nonempty input kinds while preserving requested provenance', async () => {
    const meter = new ContextMeter(options)
    try {
      const context: MeterContext = { messages: [{ role: 'user', content: [{ type: 'text', text: '你好😀é' }] }], tools: [tool], reasoningEffort: 'high' }
      const result = await meter.inspect({ inputs: [
        { id: 'actual', context, blocks: [{ id: 'body', messageIndices: [0] }] },
        { id: 'prefix', prefix: context, blocks: [{ id: 'unselected', messageIndices: [] }] },
      ], comparisons: [{ id: 'same', left: 'actual', right: 'prefix' }] })
      expect(result.inputs[1]!.inputHash).toBe(result.inputs[0]!.inputHash)
      expect(result.inputs[1]!.inputTokens).toBe(result.inputs[0]!.inputTokens)
      expect(result.inputs[1]!.blocks[0]!.start).toBeNull()
      expect(result.inputs[0]!.blocks[0]!.start).not.toBeNull()
      expect(result.comparisons[0]).toMatchObject({ firstDifferenceTokens: result.inputs[0]!.inputTokens, leftIsPrefix: true, rightIsPrefix: true })
    } finally { await meter.dispose() }
  })

  it('rejects mixed/missing fields and illegal prefix members without poisoning healthy actual counting', async () => {
    const meter = new ContextMeter(options)
    try {
      const context: MeterContext = { messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }], tools: [] }
      const prefix: MeterContext = { messages: [], tools: [] }
      const invalid = [
        { id: 'bad', context, prefix, blocks: [] },
        { id: 'bad', context: null, prefix, blocks: [] },
        { id: 'bad', blocks: [] },
        { id: 'bad', prefix: null, blocks: [] },
        { id: 'bad', prefix, blocks: [{ id: 'missing', messageIndices: [0] }] },
        { id: 'bad', context: prefix, blocks: [] },
      ]
      for (const input of invalid) {
        const operation = meter.inspect({ inputs: [input], comparisons: [] } as unknown as MeterInspection)
        await expect(operation).rejects.toBeInstanceOf(TypeError)
        await operation.actual
      }
      expect(await meter.countRequest(context)).toBeGreaterThan(0)
    } finally { await meter.dispose() }
  })
})
