import { describe, expect, it } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { FileBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { toMeterInput } from '../src/measurement/context-meter.js'
import { meterInputWithOrigins } from '../src/measurement/input.js'
import { convertedContentInput } from '../src/measurement/converted-content.js'
import { inspectionReply } from '../src/measurement/inspection-reply.js'
import type { InspectionShape, MeterContext, MeterItem } from '../src/measurement/types.js'

const text = (value: string): RequestMessage => ({
  role: 'user', content: [{ type: 'text', text: value }],
})

/** Pure immutable attachment identity fixture; this suite reads no files or Native process. */
const file = (name: string): FileBlock => ({
  type: 'file',
  attachment: {
    attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'],
    name,
    bytes: 1,
  },
})

function failure(run: () => unknown): unknown {
  try { run() } catch (cause) { return cause }
  throw new Error('Expected this malformed input to fail')
}

describe('measurement conversion phases', () => {
  it('keeps per-position provenance for repeated objects and assistant ordering barriers', () => {
    const repeated = text('same immutable message')
    const messages: RequestMessage[] = [repeated, repeated, createAssistantMessage({
      source: { provider: 'measurement-unit', model: 'fixed' }, content: [
        { type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: 'b' },
      ],
    })]
    const before = JSON.stringify(messages)
    const result = meterInputWithOrigins({ messages, tools: [] })
    expect(result.messageIndices).toEqual([0, 1, 2, 2, 2])
    expect(result.messageCount).toBe(3)
    expect(result.context.input.map(item => item.type)).toEqual([
      'message', 'message', 'message', 'reasoning', 'message',
    ])
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('fixes instructions and effort before each ordered file resolver can reenter', () => {
    const context: MeterContext = {
      messages: [{ role: 'user', content: [file('first'), { type: 'text', text: 'between' }, file('last')] }],
      tools: [], system: 'fixed control', reasoningEffort: 'low',
    }
    const calls: string[] = []
    const result = meterInputWithOrigins(context, 'context', ref => {
      calls.push(ref.name)
      context.system = 'later control'
      context.reasoningEffort = 'high'
      return `handle:${ref.name}`
    })
    expect(calls).toEqual(['first', 'last'])
    expect(result.context.instructions).toBe('fixed control')
    expect(result.context.reasoning).toEqual({ effort: 'low' })
    expect(result.context.input).toEqual([{
      type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'handle:first' },
        { type: 'input_text', text: 'between' },
        { type: 'input_text', text: 'handle:last' },
      ],
    }])
  })

  it('retains structural context objects and schema key order/negative zero without weakening JSON validation', () => {
    class StructuralContext {
      messages = [text('valid structure')]
      tools: ToolSchema[] = []
    }
    expect(toMeterInput(new StructuralContext()).input).toHaveLength(1)
    const parameters: ToolSchema['parameters'] = { z: -0, a: true }
    const tool: ToolSchema = { name: 't', description: '', parameters }
    const result = toMeterInput({ messages: [text('x')], tools: [tool] })
    expect(Object.keys(result.tools[0]!.parameters)).toEqual(['z', 'a'])
    expect(Object.is(result.tools[0]!.parameters.z, -0)).toBe(true)
    expect(result.tools[0]!.parameters).not.toBe(parameters)
    const cause = new Error('exact resolver failure')
    expect(failure(() => toMeterInput({ messages: [{ role: 'user', content: [file('x')] }], tools: [] },
      'content', () => { throw cause }))).toBe(cause)
  })
})

describe('already converted content validation', () => {
  const message: MeterItem = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }] }

  it('detaches exact current wire spelling without invoking conversion again', () => {
    const input: MeterItem[] = [{ type: 'function_call', call_id: 'a', name: 't', arguments: '{ "z": 1, "a": 2 }' },
      { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'ok' }] }]
    const result = convertedContentInput(input)
    expect(result).toEqual({ input, tools: [], scope: 'content' })
    expect(result.input).not.toBe(input)
    expect(result.input[0]).not.toBe(input[0])
  })

  it('keeps canonical density errors and structural field errors exact', () => {
    const sparse: MeterItem[] = new Array(1)
    expect(failure(() => convertedContentInput(sparse)))
      .toEqual(new TypeError('JSON arrays must be dense without extra properties'))
    expect(failure(() => convertedContentInput([{
      ...message, extra: 1,
    } as MeterItem]))).toEqual(new TypeError('unexpected inspection fields'))
    expect(convertedContentInput([{
      type: 'function_call', call_id: 'x', name: 't', arguments: '{"n":1e999}',
    }])).toMatchObject({ input: [{
      type: 'function_call', call_id: 'x', name: 't', arguments: '{"n":1e999}',
    }] })
    expect((failure(() => convertedContentInput([{
      type: 'function_call_output', call_id: 'x', output: [],
    }, { type: 'function_call', call_id: 'x', name: 't', arguments: '{}' }])) as Error).constructor).toBe(TypeError)
  })
})

describe('whole native reply decoding', () => {
  const shape: InspectionShape = {
    inputs: [{ id: 'I', blocks: ['a', 'hidden', 'overlap'] }, { id: 'other', blocks: [] }],
    comparisons: [{ id: 'p', left: 'I', right: 'other' }],
  }
  const reply = () => ({ inputs: [{
    id: 'I', inputHash: 'ab'.repeat(32), inputTokens: 4,
    blocks: [
      { id: 'a', ranges: [{ start: 0, end: 3 }], start: 0, end: 3 },
      { id: 'hidden', ranges: [], start: null, end: null },
      { id: 'overlap', ranges: [{ start: 2, end: 4 }], start: 2, end: 4 },
    ],
  }, { id: 'other', inputHash: 'cd'.repeat(32), inputTokens: 3, blocks: [] }], comparisons: [{
    id: 'p', sharedPrefixTokens: 3, firstDifferenceTokens: 3, leftIsPrefix: false, rightIsPrefix: true,
  }] })

  it('retains null hidden bounds, legal cross-block overlaps and frozen complete results', () => {
    const result = inspectionReply(reply(), shape)
    expect(result.inputs[0]!.blocks[1]).toEqual({ id: 'hidden', ranges: [], start: null, end: null })
    expect(result.inputs[0]!.blocks[2]!.start).toBe(2)
    expect(result.inputs[0]!.inputHash).toBe(Buffer.from('ab'.repeat(32), 'hex').toString('base64url'))
    expect(Object.isFrozen(result.inputs[0]!.blocks[0]!.ranges[0])).toBe(true)
    expect(Object.isFrozen(result.comparisons)).toBe(true)
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('rejects a late malformed comparison or a falsified null bound as the original TypeError', () => {
    const malformed = reply()
    malformed.comparisons[0]!.firstDifferenceTokens = 2
    expect((failure(() => inspectionReply(malformed, shape)) as Error).constructor).toBe(TypeError)
    const bounds = reply()
    bounds.inputs[0]!.blocks[1]!.start = 0
    expect(failure(() => inspectionReply(bounds, shape))).toEqual(new TypeError('inspection cover bounds differ'))
  })
})
