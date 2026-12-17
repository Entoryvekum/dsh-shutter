import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { createAssistantMessage, createDeveloperMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { ContextMeter, toMeterInput } from '../src/measurement/context-meter.js'
import { fixLocalRequestPart, fixRequestMessages, localRequestPartMessage } from '../src/call/request-message.js'
import { canonicalJson, canonicalJsonHash } from '../src/storage/core/canonical-json.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

describe('one current local input-part and request-message boundary', () => {
  it('uses plain text as the exact request-only user value without allocating durable identity', () => {
    expect(fixLocalRequestPart('instruction 😀')).toBe('instruction 😀')
    const built = localRequestPartMessage('instruction 😀')
    expect(built).toEqual({ role: 'user', content: [{ type: 'text', text: 'instruction 😀' }] })
    expect(Object.keys(built)).toEqual(['role', 'content'])
    expect(Object.isFrozen(built)).toBe(true); expect(Object.isFrozen(built.content)).toBe(true)
    expect(localRequestPartMessage('')).toEqual({ role: 'user', content: [{ type: 'text', text: '' }] })
  })

  it('preserves actual identities, source/replay values, exact tool-argument spelling and input ownership', () => {
    const callId = ToolCallId('real-part-call')
    const assistant = createAssistantMessage({ source: { provider: 'p', model: 'm', replayState: { private: { zeta: 1, alpha: 2 } } }, content: [
      { type: 'reasoning', text: 'reason 😀' }, { type: 'text', text: 'answer' },
      { type: 'tool-call', id: callId, name: 'read', arguments: '{ "zeta": 1, "alpha": 2 }' },
    ] })
    const originalContent = assistant.content.map(block => structuredClone(block))
    const original = { ...assistant, content: originalContent }, fixed = fixLocalRequestPart(original)
    expect(fixed).toEqual(assistant); expect(fixed).not.toBe(original)
    expect(JSON.stringify(fixed)).toBe(JSON.stringify(assistant))
    expect(Object.isFrozen(original)).toBe(false)
    originalContent[0] = { type: 'text', text: 'changed after capture' }
    expect(fixed).toEqual(assistant)
    const result = createToolResultMessage({ callId, content: [{ type: 'text', text: 'result' }], isError: true })
    expect(localRequestPartMessage(result)).toEqual(result)
    expect(fixRequestMessages([assistant, result, { role: 'user', content: [] }])).toEqual([assistant, result, { role: 'user', content: [] }])
  })

  it.each([
    null, 1, false, [], { messages: [] }, { role: 'user' }, { role: 'system', content: [] },
    { role: 'user', id: 'lost-source', content: [] }, { role: 'assistant', id: 'a', source: { kind: 'user' }, content: [] },
    { role: 'user', content: [{ type: 'text', text: '\ud800' }] }, { role: 'user', content: [], signal: {} },
    { role: 'user', content: [{ type: 'future-content' }] },
    { role: 'user', content: [{ type: 'tool-addition', toolName: 'x', tool: {} }] },
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'same-size-is-not-an-identity', width: 2, height: 2 } }] },
  ])('rejects a noncurrent or incomplete local input part %#', value => {
    expect(() => fixLocalRequestPart(value)).toThrow()
    expect(() => localRequestPartMessage(value)).toThrow()
  })

  it('rejects contradictory tool result identity and invalid present option values', () => {
    const result = createToolResultMessage({ callId: ToolCallId('real-call'), content: [], isError: false })
    for (const changed of [{ ...result, toolCallId: 'another-call' }, { ...result, isError: undefined },
      { ...result, source: { kind: 'tool' } }, { ...result, id: '' }]) expect(() => fixLocalRequestPart(changed)).toThrow()
  })

  it('validates lossless data without executing getters/toJSON and rejects sparse or cyclic arrays', () => {
    let evaluated = false
    const getter = { get role() { evaluated = true; return 'user' }, content: [] }
    const json = { role: 'user', content: [], toJSON() { evaluated = true; return {} } }
    const sparse: unknown[] = []; sparse.length = 1
    const cyclic: unknown[] = []; cyclic.push(cyclic)
    for (const value of [getter, json, { role: 'user', content: sparse }, { role: 'user', content: cyclic }, '\udfff']) {
      expect(() => fixLocalRequestPart(value)).toThrow()
    }
    expect(evaluated).toBe(false)
    expect(() => fixRequestMessages(sparse)).toThrow()
  })

  it('rebuilds dictionary-canonical local messages with the same actual native wire/hash/length/first difference', async () => {
    const meter = new ContextMeter(nativeArtifacts.meter, ref => `fixed file ${ref.name} (${ref.bytes} bytes)`)
    const image: ImageBlock = { type: 'image', attachment: { name: 'visual', height: 32, width: 32, bytes: 100,
      mediaType: 'image/png', attachmentId: 'visual-content-identity' as ImageBlock['attachment']['attachmentId'] } }
    const file: FileBlock = { type: 'file', attachment: { name: 'report.txt', bytes: 24,
      attachmentId: 'immutable-file-identity' as FileBlock['attachment']['attachmentId'] } }
    const callId = ToolCallId('preserved-call'), parts = [
      'instruction text',
      createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [
        { type: 'reasoning', text: 'reason' }, { type: 'text', text: 'visible' },
        { type: 'tool-call', id: callId, name: 'ordered', arguments: '{ "zeta": {"right": 1, "left": 2}, "alpha": 3 }' },
      ] }),
      createToolResultMessage({ callId, content: [{ type: 'text', text: 'result' }, image], isError: false }),
      createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'active-only excludes this text' }] }),
      createUserMessage({ source: { kind: 'user' }, content: [file, image] }),
    ]
    try {
      const messages = parts.map(localRequestPartMessage), stored = parts.map(part => JSON.parse(canonicalJsonHash(fixLocalRequestPart(part)).json) as unknown)
      const restored = stored.map(localRequestPartMessage)
      expect(restored).toEqual(messages)
      expect(JSON.stringify(stored[1])).not.toBe(JSON.stringify(parts[1])) // The actual dictionary does sort message fields.
      const context = { messages, tools: [] }, rebuilt = { messages: restored, tools: [] }
      const fileText = (ref: FileBlock['attachment']) => `fixed file ${ref.name} (${ref.bytes} bytes)`
      expect(JSON.stringify(toMeterInput(context, 'context', fileText))).toBe(JSON.stringify(toMeterInput(rebuilt, 'context', fileText)))
      const result = await meter.inspect({ inputs: [{ id: 'actual', context, blocks: [] }, { id: 'stored', context: rebuilt, blocks: [] }],
        comparisons: [{ id: 'same', left: 'actual', right: 'stored' }] })
      expect(result.inputs[1]!.inputHash).toBe(result.inputs[0]!.inputHash)
      expect(result.inputs[1]!.inputTokens).toBe(result.inputs[0]!.inputTokens)
      expect(result.comparisons[0]).toEqual({ id: 'same', leftIsPrefix: true, rightIsPrefix: true,
        sharedPrefixTokens: result.inputs[0]!.inputTokens, firstDifferenceTokens: result.inputs[0]!.inputTokens })
      expect(canonicalJson(stored)).toBe(canonicalJson(parts))
    } finally { await meter.dispose() }
  })
})
