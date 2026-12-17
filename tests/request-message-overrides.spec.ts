import { createAssistantMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { createForegroundInputOverride, createRequestMessageOverrides, parseRequestMessageOverrides, readForegroundInputOverride, restoreRequestMessages } from '../src/call/request-message-overrides.js'
import { partitionRequestControlOverrides } from '../src/call/request-controls.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'
import { controlOverrides } from './storage/control-overrides-fixture.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

describe('necessary current foreground input differences', () => {
  it('stores only the changed middle and recovers the fixed prefix/suffix from their real source', () => {
    const first = user('recoverable first '.repeat(1000)), previous = user('replace me'), last = user('recoverable suffix')
    const replacement = user('actual changed input'), base = [first, previous, last], actual = [first, replacement, last]
    const before = canonicalJson(base), encoded = createRequestMessageOverrides(base, actual)!, delta = parseRequestMessageOverrides(encoded)!
    expect(delta).toEqual({ start: 1, deleteCount: 1, insert: [replacement] })
    expect(encoded).not.toContain('recoverable first'); expect(encoded).not.toContain('recoverable suffix')
    expect(encoded.length).toBeLessThan(JSON.stringify(actual).length / 10)
    const rebuilt = restoreRequestMessages(base, encoded)
    expect(rebuilt).toEqual(actual)
    expect(Object.isFrozen(rebuilt)).toBe(true); expect(Object.isFrozen(rebuilt[1]!.content)).toBe(true)
    expect(canonicalJson(base)).toBe(before)
    expect(Object.isFrozen(actual)).toBe(false)
  })

  it('does not store shell key reordering while preserving real arguments order/whitespace differences', () => {
    const base = createAssistantMessage({ source: { provider: 'p', model: 'm' }, content: [
      { type: 'tool-call', id: ToolCallId('the-call'), name: 'read', arguments: '{"zeta":1,"alpha":2}' },
    ] })
    const reordered = { content: base.content, source: base.source, id: base.id, role: base.role }
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(base))
    expect(createRequestMessageOverrides([base], [reordered])).toBeNull()
    expect(restoreRequestMessages([base], null)).toEqual([reordered])
    for (const argumentsText of ['{"alpha":2,"zeta":1}', '{ "zeta": 1, "alpha": 2 }']) {
      const actual = { ...reordered, content: [{ type: 'tool-call' as const, id: ToolCallId('the-call'), name: 'read', arguments: argumentsText }] }
      const encoded = createRequestMessageOverrides([base], [actual])
      expect(encoded).not.toBeNull()
      expect(parseRequestMessageOverrides(encoded)!.insert).toEqual([actual])
      expect(JSON.stringify(parseRequestMessageOverrides(encoded)!.insert[0])).toBe(JSON.stringify(actual))
      expect(restoreRequestMessages([base], encoded)).toEqual([actual])
    }
  })

  it('handles insert/delete/empty vectors and repeated message identities positionally', () => {
    const a = user('A'), b = user('B')
    for (const [base, actual] of [
      [[], [a]], [[a], []], [[a, a, b], [a, b]], [[a, b], [a, a, b]], [[a], [a, b]],
    ]) {
      const encoded = createRequestMessageOverrides(base, actual)
      expect(restoreRequestMessages(base, encoded)).toEqual(actual)
    }
    expect(createRequestMessageOverrides([], [])).toBeNull()
    expect(createRequestMessageOverrides([a], [a])).toBeNull()
  })

  it('rejects redundant recoverable spans, escaped cuts and noncurrent delta encodings', () => {
    const a = user('A'), b = user('B')
    const redundant = JSON.stringify({ start: 0, deleteCount: 2, insert: [a, user('changed B')] })
    expect(() => restoreRequestMessages([a, b], redundant)).toThrow('redundantly')
    const valid = createRequestMessageOverrides([a], [b])!
    for (const value of [undefined, {}, [], '', '{}', valid + ' ', valid.replace('"start":0', '"start":0,"start":0'),
      JSON.stringify({ start: 0, deleteCount: 0, insert: [] }), JSON.stringify({ start: -1, deleteCount: 1, insert: [] }),
      JSON.stringify({ start: 0, deleteCount: 1, insert: ['not a message'] }), JSON.stringify({ start: 0, deleteCount: 1, insert: [], extra: true })]) {
      expect(() => parseRequestMessageOverrides(value)).toThrow()
    }
    for (const value of [JSON.stringify({ start: 2, deleteCount: 0, insert: [a] }), JSON.stringify({ start: 0, deleteCount: 2, insert: [] })]) {
      expect(() => restoreRequestMessages([a], value)).toThrow('escapes')
    }
  })

  it('uses exactly the foreground messages/tools slots and keeps scalar options in their independent partition', () => {
    const first = user('fixed'), actual = user('changed')
    const controls = controlOverrides({ system: 'one-shot system', temperature: 0.2,
      tools: [{ name: 'ordered', description: 'keep controls schema order', parameters: { zeta: 1, alpha: 2 } }] })
    const parts = partitionRequestControlOverrides(controls)
    const override = createForegroundInputOverride([first], [actual], controls)
    expect(override).toEqual({ messages: createRequestMessageOverrides([first], [actual]), controlOverrides: parts.controlOverrides })
    expect(readForegroundInputOverride(override)).toEqual({ messages: createRequestMessageOverrides([first], [actual]), controlOverrides: parts.controlOverrides })
    expect(JSON.stringify(override)).not.toContain('one-shot system')
    expect(createForegroundInputOverride([first], [first], controlOverrides({ system: 'scalar only' }))).toBeNull()
    expect(readForegroundInputOverride(null)).toEqual({ messages: null, controlOverrides: null })
    const stored = JSON.parse(canonicalJson(override)) as unknown
    expect(readForegroundInputOverride(stored)).toEqual(readForegroundInputOverride(override))
    for (const invalid of ['arbitrary input', {}, { messages: null }, { messages: {} }, { fullInput: [] },
      { controlOverrides: null }, { controlOverrides: parts.scalarOverrides }, { scalarOverrides: parts.scalarOverrides }]) {
      expect(() => readForegroundInputOverride(invalid)).toThrow()
    }
  })

  it('reconstructs a long legal vector without spreading it into call arguments or imposing a business count cap', () => {
    const repeated = user('same exact message at many positions'), middle = user('one necessary insertion')
    const base = Array.from({ length: 131_073 }, () => repeated), actual = [...base]
    actual.splice(65_536, 0, middle)
    const encoded = createRequestMessageOverrides(base, actual)!
    expect(parseRequestMessageOverrides(encoded)).toEqual({ start: 65_536, deleteCount: 0, insert: [middle] })
    const restored = restoreRequestMessages(base, encoded)
    expect(restored).toHaveLength(actual.length)
    expect(restored[65_535]).toEqual(repeated); expect(restored[65_536]).toEqual(middle); expect(restored[65_537]).toEqual(repeated)
    expect(restored.at(-1)).toEqual(repeated)
  })
})
