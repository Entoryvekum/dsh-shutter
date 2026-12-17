import { createAssistantMessage, createUserMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { readPreparationSources as indexSources, splitPreparationText } from '../src/maintenance/preparation-source.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (content: Parameters<typeof createAssistantMessage>[0]['content']) => createAssistantMessage({ source: { provider: 'test', model: 'fixed' }, content })
const hash = Buffer.alloc(32).toString('base64url')
const readPreparationSources = (messages: Parameters<typeof indexSources>[0]) => indexSources(messages, [])

describe('source units from immutable DSH history', () => {
  it('strips only real manager metadata while preserving original input and quoted tags', () => {
    const start = createBlockStart(1, hash)
    const quotation = '<shutter_block_start:9|FAKEHASH|raw>'
    const messages = [start, user('Actual input'), user(quotation), createBlockEnd(readBlockTag(start)!)], before = JSON.stringify(messages)
    const units = readPreparationSources(messages)
    expect(units.map(unit => unit.texts)).toEqual([['Actual input'], [quotation]])
    expect(units.map(unit => unit.source)).toEqual([1, 2])
    expect(JSON.stringify(messages)).toBe(before)
  })
  it('keeps text, reasoning, call arguments and returns in source order with hard tool boundaries', () => {
    const messages = [assistant([{ type: 'reasoning', text: 'Check the premise.' },
      { type: 'tool-call', id: ToolCallId('first'), name: 'read', arguments: '{"cmd":"first\\nline"}' },
      { type: 'tool-call', id: ToolCallId('second'), name: 'read', arguments: '{}' }]),
      createToolResultMessage({ callId: ToolCallId('first'), isError: false, content: [{ type: 'text', text: 'return must not become next prefix' }] }),
      assistant([{ type: 'text', text: 'Next.' }, { type: 'tool-call', id: ToolCallId('third'), name: 'read', arguments: '{}' }])]
    const units = readPreparationSources(messages)
    expect(units.map(unit => unit.hint.kind)).toEqual(['assistant_reasoning', 'tool_call', 'tool_call', 'tool_return', 'assistant_text', 'tool_call'])
    expect(units[1]!.texts).toContain('first\nline')
    expect(units[1]!.hint.before_excerpt).toBe('Check the premise.\n')
    expect(units[1]!.hint.arguments_excerpt).toBe('{"cmd":"first\\nline"}')
    expect(units[1]!.hint).not.toHaveProperty('start_excerpt')
    expect(units[1]!.hint).not.toHaveProperty('end_excerpt')
    expect(units[2]!.hint.before_excerpt).toBe('')
    expect(units[5]!.hint.before_excerpt).toBe('Next.\n')
    expect(units[3]!.hint.tool).toBe('read')
  })
  it('keeps malformed historical arguments and empty returns as source material', () => {
    const messages = [assistant([{ type: 'tool-call', id: ToolCallId('bad'), name: 'read', arguments: '{broken' }]),
      createToolResultMessage({ callId: ToolCallId('bad'), isError: true, content: [] })]
    const units = readPreparationSources(messages)
    expect(units[0]!.texts).toContain('{broken')
    expect(JSON.parse(units[1]!.hint.original_content!)).toMatchObject({ isError: true, content: [] })
  })
  it('reads string arguments in their original order even inside deeply nested historical JSON', () => {
    const argumentsText = '{"first":"before","nested":' + '['.repeat(10000) + '"inside"' + ']'.repeat(10000) + ',"last":"after"}'
    const units = readPreparationSources([assistant([{ type: 'tool-call', id: ToolCallId('deep'), name: 'inspect', arguments: argumentsText }])])
    expect(units[0]!.texts).toEqual([argumentsText, 'before', 'inside', 'after', 'inspect'])
  })
  it('keeps nontext attachment references explicit without opening or inventing their contents', () => {
    const file: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'], name: 'source.txt', bytes: 20 } }
    const units = readPreparationSources([createUserMessage({ source: { kind: 'user' }, content: [file] })])
    expect(units).toHaveLength(1)
    expect(units[0]!.hint.kind).toBe('file')
    expect(units[0]!.hint.original_content).toBe(JSON.stringify(file))
    const call = { type: 'tool-call' as const, id: ToolCallId('attachment'), name: 'read', arguments: '{}' }
    const returned = readPreparationSources([assistant([call]), createToolResultMessage({ callId: call.id,
      content: [{ type: 'text', text: 'Attached evidence' }, file], isError: false })])
    expect(JSON.parse(returned[1]!.hint.original_content!).content).toEqual([file])
    expect(returned[1]!.texts).toContain('Attached evidence')
    const text='First paragraph. '.repeat(130)+'\n\n'+'Second paragraph. '.repeat(130)
    const long=readPreparationSources([assistant([call]),createToolResultMessage({callId:call.id,
      content:[{type:'text',text},file],isError:false})]).slice(1)
    expect(long.length).toBeGreaterThan(1)
    expect(long.map(unit=>unit.texts[0]).join('')).toBe(text)
    expect(long.filter(unit=>unit.hint.original_content!==undefined)).toHaveLength(1)
    expect(JSON.parse(long[0]!.hint.original_content!).content).toEqual([file])
    expect(long.every(unit=>unit.hint.tool==='read'&&unit.hint.parent_source===2)).toBe(true)
  })
  it('rejects unmatched returns and duplicate call identities as internal range failures', () => {
    expect(() => readPreparationSources([createToolResultMessage({ callId: ToolCallId('missing'), isError: false, content: [] })])).toThrow('unmatched')
    const call = { type: 'tool-call' as const, id: ToolCallId('same'), name: 'read', arguments: '{}' }
    expect(() => readPreparationSources([assistant([call, call])])).toThrow('repeats')
    const result = createToolResultMessage({ callId: call.id, content: [], isError: false })
    expect(() => readPreparationSources([assistant([call]), result, result])).toThrow('repeats a tool return')
  })
  it('resolves a prior-block call by identity without importing its arguments or reasoning into the current source', () => {
    const call = { type: 'tool-call' as const, id: ToolCallId('earlier'), name: 'read', arguments: '{"path":"prior-only"}' }
    const preceding = [assistant([{ type: 'reasoning', text: 'Earlier private reasoning.' }, call])]
    const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'Current result.' }], isError: false })
    const units = indexSources([result], preceding)
    expect(units).toHaveLength(1)
    expect(units[0]!.hint.tool).toBe('read')
    expect(units[0]!.texts).toEqual(['Current result.'])
    expect(JSON.stringify(units)).not.toContain('prior-only')
    expect(JSON.stringify(units)).not.toContain('Earlier private reasoning.')
    expect(() => indexSources([result], [...preceding, result])).toThrow('repeats a tool return')
  })
})

describe('long source partitioning', () => {
  it('partitions at natural paragraphs, preserving exact whitespace and Unicode', () => {
    const original = Array.from({ length: 6 }, (_, i) => `${i}: ${'🙂数学原文'.repeat(180)}\n\n`).join('')
    const pieces = splitPreparationText(original)
    expect(pieces.length).toBeGreaterThan(1); expect(pieces.join('')).toBe(original)
    const units = readPreparationSources([user(original)])
    expect(units.map(unit => unit.texts[0]).join('')).toBe(original)
    expect(units.every(unit => unit.hint.parent_source === 1 && unit.hint.parts === pieces.length)).toBe(true)
  })
  it.each([
    ['```python\n', '\n```'], ['$$\n', '\n$$'], ['\\[\n', '\n\\]'], ['\\begin{align}\n', '\n\\end{align}'],
  ])('keeps protected spans together: %s', (open, close) => {
    const span = open + ('x=y\n\n'.repeat(700)) + close
    const text = 'prefix\n\n' + span + '\n\n' + 'tail '.repeat(500)
    const pieces = splitPreparationText(text)
    expect(pieces.join('')).toBe(text); expect(pieces.some(piece => piece.includes(span))).toBe(true)
  })
  it('keeps an unfinished protected span through EOF instead of guessing a closing delimiter', () => {
    const text = 'x '.repeat(1700) + '\n\n```\n' + 'code\n\n'.repeat(800)
    expect(splitPreparationText(text).at(-1)).toContain('```\n' + 'code\n\n'.repeat(800))
  })
})
