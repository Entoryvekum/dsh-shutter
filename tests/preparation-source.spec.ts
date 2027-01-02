import {
  createAssistantMessage,
  createUserMessage,
  createToolResultMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { FileBlock } from '@deepseek-ai/dsh-llm'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { afterAll, describe, expect, it } from 'vitest'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import { readPreparationSources as indexSources } from '../src/maintenance/preparation-source.js'
import { preparationPrompt } from '../src/maintenance/preparation-prompt.js'

const user = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (content: Parameters<typeof createAssistantMessage>[0]['content']) =>
  createAssistantMessage({ source: { provider: 'test', model: 'fixed' }, content })
const hash = Buffer.alloc(32).toString('base64url')
const meter = new ContextMeter(defaultArtifactPaths().meter)
afterAll(() => meter.dispose())
const readPreparationSources = (
  messages: Parameters<typeof indexSources>[0],
  preceding: Parameters<typeof indexSources>[1] = [],
) => indexSources(messages, preceding, (value, split) => meter.sourceWindows(value, split))

describe('source units from immutable DSH history', () => {
  it('strips only real manager metadata while preserving original input and quoted tags', async () => {
    const start = createBlockStart(1, hash)
    const quotation = '<shutter_block_start:9|FAKEHASH|raw>'
    const messages = [
        start,
        user('Actual input'),
        user(quotation),
        createBlockEnd(readBlockTag(start)!),
      ],
      before = JSON.stringify(messages)
    const units = await readPreparationSources(messages)
    expect(units.map((unit) => unit.excerpts)).toEqual([['Actual input'], [quotation]])
    expect(units.map((unit) => unit.source)).toEqual([1, 2])
    expect(JSON.stringify(messages)).toBe(before)
  })
  it('keeps text, reasoning, call arguments and returns in source order with hard tool boundaries', async () => {
    const messages = [
      assistant([
        { type: 'reasoning', text: 'Check the premise.' },
        {
          type: 'tool-call',
          id: ToolCallId('first'),
          name: 'read',
          arguments: '{"cmd":"first\\nline"}',
        },
        { type: 'tool-call', id: ToolCallId('second'), name: 'read', arguments: '{}' },
      ]),
      createToolResultMessage({
        callId: ToolCallId('first'),
        isError: false,
        content: [{ type: 'text', text: 'return must not become next prefix' }],
      }),
      assistant([
        { type: 'text', text: 'Next.' },
        { type: 'tool-call', id: ToolCallId('third'), name: 'read', arguments: '{}' },
      ]),
    ]
    const units = await readPreparationSources(messages)
    expect(units.map((unit) => unit.kind)).toEqual([
      'assistant_reasoning',
      'tool_call',
      'tool_call',
      'tool_return',
      'assistant_text',
      'tool_call',
    ])
    expect(units[1]!.before_excerpt).toBe('Check the premise.')
    expect(units[1]!.arguments_excerpt).toBe('{"cmd":"first\\nline"}')
    expect(units[1]!).not.toHaveProperty('start_excerpt')
    expect(units[1]!).not.toHaveProperty('end_excerpt')
    expect(units[2]!.before_excerpt).toBe('')
    expect(units[5]!.before_excerpt).toBe('Next.')
    expect(units[3]!.tool).toBe('read')
  })
  it('keeps malformed historical arguments and empty returns as source material', async () => {
    const messages = [
      assistant([{ type: 'tool-call', id: ToolCallId('bad'), name: 'read', arguments: '{broken' }]),
      createToolResultMessage({ callId: ToolCallId('bad'), isError: true, content: [] }),
    ]
    const units = await readPreparationSources(messages)
    expect(units[0]!.arguments_excerpt).toBe('{broken')
    expect(JSON.parse(units[1]!.original_content!)).toMatchObject({ isError: true, content: [] })
  })
  it('indexes deeply nested tool arguments without recursing into or injecting their contents', async () => {
    const argumentsText =
      '{"first":"before","nested":' +
      '['.repeat(10000) +
      '"inside"' +
      ']'.repeat(10000) +
      ',"last":"after"}'
    const units = await readPreparationSources([
      assistant([
        { type: 'tool-call', id: ToolCallId('deep'), name: 'inspect', arguments: argumentsText },
      ]),
    ])
    expect(argumentsText.startsWith(units[0]!.arguments_excerpt!)).toBe(true)
    expect(await meter.countOutput(units[0]!.arguments_excerpt!)).toBe(8)
  })
  it('groups decoded long strings in written order and keeps consecutive calls distinct', async () => {
    const first = ' token'.repeat(513)
    const second = '中文🙂、\n'.repeat(200)
    const raw =
      '{"body":' +
      JSON.stringify(first) +
      ',"path":"out","1":' +
      JSON.stringify(second) +
      ',"flag":true}'
    const messages = [
      assistant([
        { type: 'text', text: 'Write.' },
        { type: 'tool-call', id: ToolCallId('a'), name: 'write', arguments: raw },
        {
          type: 'tool-call',
          id: ToolCallId('b'),
          name: 'write',
          arguments: JSON.stringify({ body: first }),
        },
        { type: 'text', text: 'Next.' },
      ]),
    ]
    const before = JSON.stringify(messages)
    const sources = await readPreparationSources(messages)
    const prompt = preparationPrompt([
      { number: 7, hash, startExcerpt: 'start', endExcerpt: 'end', sources },
    ])
    const index = JSON.parse(
      prompt
        .split('\n')
        .find((line) => line.startsWith('`[{"id":'))!
        .slice(1, -1),
    )
    const rows = (await meter.sourceWindows(second, true)).map((p, i) => [
      '7.' + (i + 4),
      ...p.excerpts,
    ])
    expect(rows.length).toBeGreaterThan(1)
    const edge = 'token' + ' token'.repeat(7)
    const body = (i: number) => [
      'body',
      ['7.' + i, edge, ' ' + edge],
      ['7.' + (i + 1), edge, ' ' + edge],
    ]
    const next = 4 + rows.length
    expect(index[0].source_units).toEqual([
      ['assistant_text', ['7.1', 'Write.']],
      {
        kind: 'tool_call',
        tool: 'write',
        before_excerpt: 'Write.',
        arguments: [body(2), ['1', ...rows]],
      },
      { kind: 'tool_call', tool: 'write', before_excerpt: '', arguments: [body(next)] },
      ['assistant_text', ['7.' + (next + 2), 'Next.']],
    ])
    expect(sources.map((s) => s.source)).toEqual(Array.from({ length: next + 2 }, (_, i) => i + 1))
    expect(JSON.stringify(messages)).toBe(before)
  })
  it('retains one literal locator for unsplit or ambiguous arguments', async () => {
    const long = ' token'.repeat(513)
    const cases = [
      JSON.stringify({ text: ' token'.repeat(512), other: '  ', nested: [long] }),
      JSON.stringify([long]),
      '{"x":"short","\\u0078":"' + long + '"}',
      JSON.stringify({ a: long, b: '\ud800' }),
      '{"a":"' + long + '"',
    ]
    for (const raw of cases) {
      const units = await readPreparationSources([
        assistant([{ type: 'tool-call', id: ToolCallId('one'), name: 'write', arguments: raw }]),
      ])
      expect(units).toEqual([
        {
          source: 1,
          kind: 'tool_call',
          tool: 'write',
          before_excerpt: '',
          arguments_excerpt: (await meter.sourceWindows(raw, false))[0]!.excerpts[0],
        },
      ])
    }
  })
  it('keeps nontext attachment references explicit without opening or inventing their contents', async () => {
    const file: FileBlock = {
      type: 'file',
      attachment: {
        attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'],
        name: 'source.txt',
        bytes: 20,
      },
    }
    const units = await readPreparationSources([
      createUserMessage({ source: { kind: 'user' }, content: [file] }),
    ])
    expect(units).toHaveLength(1)
    expect(units[0]!.kind).toBe('file')
    expect(units[0]!.original_content).toBe(JSON.stringify(file))
    const call = {
      type: 'tool-call' as const,
      id: ToolCallId('attachment'),
      name: 'read',
      arguments: '{}',
    }
    const returned = await readPreparationSources([
      assistant([call]),
      createToolResultMessage({
        callId: call.id,
        content: [{ type: 'text', text: 'Attached evidence' }, file],
        isError: false,
      }),
    ])
    expect(JSON.parse(returned[2]!.original_content!).content).toEqual([file])
    expect(returned[1]!.excerpts).toContain('Attached evidence')
    const text = 'First paragraph. '.repeat(130) + '\n\n' + 'Second paragraph. '.repeat(130)
    const long = (
      await readPreparationSources([
        assistant([call]),
        createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text }, file],
          isError: false,
        }),
      ])
    ).slice(1)
    expect(long.length).toBeGreaterThan(1)
    expect(long.filter((u) => u.excerpts).length).toBeGreaterThan(1)
    expect(long.filter((unit) => unit.original_content !== undefined)).toHaveLength(1)
    expect(JSON.parse(long.at(-1)!.original_content!).content).toEqual([file])
    expect(long.every((unit) => unit.tool === 'read')).toBe(true)
  })
  it('rejects unmatched returns and duplicate call identities as internal range failures', async () => {
    await expect(
      readPreparationSources([
        createToolResultMessage({ callId: ToolCallId('missing'), isError: false, content: [] }),
      ]),
    ).rejects.toThrow('unmatched')
    const call = {
      type: 'tool-call' as const,
      id: ToolCallId('same'),
      name: 'read',
      arguments: '{}',
    }
    await expect(readPreparationSources([assistant([call, call])])).rejects.toThrow('repeats')
    const result = createToolResultMessage({ callId: call.id, content: [], isError: false })
    await expect(readPreparationSources([assistant([call]), result, result])).rejects.toThrow(
      'repeats a tool return',
    )
  })
  it('resolves a prior-block call by identity without importing its arguments or reasoning into the current source', async () => {
    const call = {
      type: 'tool-call' as const,
      id: ToolCallId('earlier'),
      name: 'read',
      arguments: '{"path":"prior-only"}',
    }
    const preceding = [assistant([{ type: 'reasoning', text: 'Earlier private reasoning.' }, call])]
    const result = createToolResultMessage({
      callId: call.id,
      content: [{ type: 'text', text: 'Current result.' }],
      isError: false,
    })
    const units = await readPreparationSources([result], preceding)
    expect(units).toHaveLength(1)
    expect(units[0]!.tool).toBe('read')
    expect(units[0]!.excerpts).toEqual(['Current result.'])
    expect(JSON.stringify(units)).not.toContain('prior-only')
    expect(JSON.stringify(units)).not.toContain('Earlier private reasoning.')
    await expect(readPreparationSources([result], [...preceding, result])).rejects.toThrow(
      'repeats a tool return',
    )
  })
})

describe('literal source token windows', () => {
  // A one-byte prefix breaks the alignment between the original and later
  // units. Without it, reading at a unit-relative offset can look correct.
  it.each([
    ['emoji', '🙂数学原文。'.repeat(310)],
    ['shifted emoji', 'a' + '🙂数学原文。'.repeat(310)],
    ['mixed punctuation', 'Lean 数学、证明 → x'.repeat(310)],
    ['code', 'function test() { return { value: 42 } }\n'.repeat(310)],
    ['paragraphs', 'one two three four five six seven eight nine ten\n\n'.repeat(310)],
    ['CRLF', '  𐐷\t中\r\n'.repeat(310)],
    ['shifted CRLF', 'a' + '  𐐷\t中\r\n'.repeat(310)],
  ])('partitions %s without losing bytes or splitting Unicode', async (_, original) => {
    const units = await meter.sourceWindows(original, true)
    expect(units.length).toBeGreaterThanOrEqual(3)
    expect(units.map((u) => u.text).join('')).toBe(original)
    for (const { text, excerpts } of units) {
      expect(text.isWellFormed()).toBe(true)
      const tokens = await meter.countOutput(text)
      expect(tokens).toBeLessThanOrEqual(516)
      expect(tokens).toBeGreaterThanOrEqual(252)
      expect(excerpts).toHaveLength(2)
      for (const excerpt of excerpts)
        expect(await meter.countOutput(excerpt)).toBeLessThanOrEqual(8)
      expect(text.trim().startsWith(excerpts[0]!)).toBe(true)
      expect(text.trim().endsWith(excerpts[1]!)).toBe(true)
    }
  })
  it('splits only above 512 tokens and leaves at least 256 for the tail', async () => {
    for (const count of [512, 513]) {
      const original = ' token'.repeat(count)
      expect(await meter.countOutput(original)).toBe(count)
      const units = await meter.sourceWindows(original, true)
      expect(units).toHaveLength(count === 512 ? 1 : 2)
      expect(units.map((unit) => unit.text).join('')).toBe(original)
      for (const unit of units)
        expect(await meter.countOutput(unit.text)).toBeGreaterThanOrEqual(256)
    }
  })
  it('keeps short strings intact and bounds locator-only reads', async () => {
    expect(await meter.sourceWindows('  One.  ', true)).toEqual([
      { text: '  One.  ', excerpts: ['One.'] },
    ])
    expect((await meter.sourceWindows('\ufeffhello\u0085', true))[0]!.excerpts).toEqual([
      'hello\u0085',
    ])
    const [unit] = await meter.sourceWindows(' token'.repeat(900), false)
    expect(unit!.text).toBe(' token'.repeat(900))
    expect(await meter.countOutput(unit!.excerpts[0]!)).toBe(8)
  })
})
