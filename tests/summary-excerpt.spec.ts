import { readPreparationExcerpts } from '../src/maintenance/preparation-source.js'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, Message } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { createBlockEnd, createBlockStart, readBlockTag } from '../src/source/block-tag.js'

const hash = Buffer.alloc(32).toString('base64url')
const text = (value: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] })
const assistant = (content: Parameters<typeof createAssistantMessage>[0]['content']) => createAssistantMessage({ source: { provider: 'test', model: 'fixed' }, content })

/** Pure bounded-source projection; no model request is required for excerpt behavior. */
async function hints(bodies: readonly Message[], first = createBlockStart(1, hash), last = createBlockEnd(readBlockTag(first)!)) {
  const originals = [first, ...bodies, last], before = JSON.stringify(originals)
  const value = readPreparationExcerpts(originals, first.content[0]!.type === 'text' ? first.content[0]!.text : '',
    last.content[0]!.type === 'text' ? last.content[0]!.text : '')
  expect(JSON.stringify(originals)).toBe(before)
  return { start_excerpt: value.startExcerpt, end_excerpt: value.endExcerpt }
}

async function excerpt(...args: Parameters<typeof hints>) {
  return (await hints(...args)).start_excerpt.replace(/^<shutter_block_start:[^>]+>\n?/, '')
}

describe('continuous source prefix in the reduced locating hint', () => {
  it.each(['text', 'reasoning', 'tool-call'] as const)('bounds a long first %s item at 50 Unicode characters', async type => {
    const value = '原文🙂'.repeat(30) + '\n"quoted"'
    const content = type === 'tool-call'
      ? [{ type, id: ToolCallId('original'), name: 'business', arguments: value }]
      : [{ type, text: value }]
    expect(await excerpt([assistant(content)])).toBe(Array.from(type === 'tool-call' ? 'business\n' + value : value).slice(0, 50).join(''))
  })
  it('continues after a short Fix. reasoning item into the following tool arguments', async () => {
    const command = JSON.stringify({ command: 'sed -i replace-name source.py && python -m py_compile source.py' })
    expect(await excerpt([assistant([
      { type: 'reasoning', text: 'Fix.' },
      { type: 'tool-call', id: ToolCallId('work'), name: 'bash', arguments: command },
    ])])).toBe(Array.from('Fix.\nbash\n' + command).slice(0, 50).join(''))
  })
  it('continues across messages and roles into the actual tool output', async () => {
    const output = 'Original tool evidence with enough characters to fill the remaining prefix.'
    expect(await excerpt([
      assistant([{ type: 'reasoning', text: 'Run.' }, { type: 'tool-call', id: ToolCallId('work'), name: 'bash', arguments: '{}' }]),
      createToolResultMessage({ callId: ToolCallId('work'), isError: false, content: [{ type: 'text', text: output }] }),
    ])).toBe(Array.from('Run.\nbash\n{}\n' + output).slice(0, 50).join(''))
  })
  it.each([49, 50, 51])('respects a %i-character first item and counts the joining newline', async length => {
    const first = '字'.repeat(length)
    expect(await excerpt([text(first), text('remaining content')])).toBe(Array.from(first + '\nremaining content').slice(0, 50).join(''))
  })
  it('counts astral Unicode characters once across content boundaries', async () => {
    const value = await excerpt([text('🙂'.repeat(24)), text('🌟'.repeat(40))])
    expect(value).toBe('🙂'.repeat(24) + '\n' + '🌟'.repeat(25))
    expect(Array.from(value)).toHaveLength(50)
  })
  it('collects all short fragments without borrowing from outside the target block', async () => {
    expect(await excerpt([text('Fix.'), text('done')])).toBe('Fix.\ndone')
  })
  it('continues from the first independent input into subsequent source content', async () => {
    expect(await excerpt([text('Short input.'), text('following original content '.repeat(5))])).toBe(
      Array.from('Short input.\n' + 'following original content '.repeat(5)).slice(0, 50).join(''))
  })
  it('skips real internal manager tags rather than spending the prefix on them', async () => {
    const start2 = createBlockStart(2, hash), last = createBlockEnd(readBlockTag(createBlockStart(1, hash))!)
    expect(await excerpt([text('Fix.'), createBlockEnd(readBlockTag(createBlockStart(1, hash))!), start2, text('following evidence '.repeat(5))], undefined, last)).toBe(
      Array.from('Fix.\n' + 'following evidence '.repeat(5)).slice(0, 50).join(''))
  })
  it('preserves tag-shaped quotations in ordinary source text', async () => {
    const quoted = '<shutter_block_start:99|abcdefgh|raw>'
    expect(await excerpt([text('Quoted:'), text(quoted)])).toBe('Quoted:\n' + quoted)
  })
  it('preserves real source whitespace while ignoring zero-length items', async () => {
    expect(await excerpt([text(''), text(' \t'), text('Fix.'), text('')])).toBe(' \t\nFix.')
  })
  it('does not invent attachment text or spend the prefix on file names', async () => {
    const attachment: FileBlock = { type: 'file', attachment: { attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'], name: 'not source text.txt', bytes: 123 } }
    const message = createUserMessage({ source: { kind: 'user' }, content: [attachment, { type: 'text', text: 'Actual evidence.' }] })
    expect(await excerpt([text('Fix.'), message])).toBe('Fix.\nActual evidence.')
  })
  it('returns an empty hint when the bounded source has no textual content', async () => {
    expect(await excerpt([])).toBe('')
  })
})

describe('paired boundary hints and last tool-call context', () => {
  const endTag = `<shutter_block_end:1|${hash.slice(0, 8)}|raw>`

  it('keeps the real end marker and last 50 Unicode characters across messages', async () => {
    const result = await hints([text('earlier '.repeat(20)), text('🙂'.repeat(30)), text('🌟'.repeat(30))])
    expect(result.end_excerpt).toBe('🙂'.repeat(19) + '\n' + '🌟'.repeat(30) + '\n' + endTag)
    expect(result).not.toHaveProperty('tool_excerpt')
  })

  it('keeps a short entire suffix and source quotes/newlines without borrowing prior context', async () => {
    const result = await hints([text('"quoted"\nline'), text('尾🙂')])
    expect(result.end_excerpt).toBe('"quoted"\nline\n尾🙂\n' + endTag)
    expect(result.start_excerpt).toBe(`<shutter_block_start:1|${hash.slice(0, 8)}|raw>\n"quoted"\nline\n尾🙂`)
    expect(result).not.toHaveProperty('tool_excerpt')
  })

  it('includes the actual final return in the block suffix; per-call locators belong to source units', async () => {
    const result = await hints([
      assistant([{ type: 'tool-call', id: ToolCallId('only'), name: 'bash', arguments: '{}' }]),
      createToolResultMessage({ callId: ToolCallId('only'), isError: false,
        content: [{ type: 'text', text: 'result body\n[exit code: 0; signal: null; timed out: false]' }] }),
    ])
    expect(result.end_excerpt).toContain('[exit code: 0; signal: null; timed out: false]')
    expect(result.end_excerpt.endsWith(endTag)).toBe(true)
    expect(Object.keys(result)).toEqual(['start_excerpt', 'end_excerpt'])
  })
})
