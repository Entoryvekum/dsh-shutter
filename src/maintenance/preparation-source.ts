import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import { readBlockTag } from '../source/block-tag.js'
import { isRecord } from '../validation.js'
import { scanIssue, strictValue } from './maintenance-json.js'

import type { SourceWindow } from '../measurement/context-meter.js'

export type ReadWindows = (text: string, split: boolean) => Promise<readonly SourceWindow[]>
export interface PreparationSource {
  readonly source: number
  readonly kind: string
  readonly tool?: string
  readonly excerpts?: readonly string[]
  readonly continuation?: boolean
  readonly before_excerpt?: string
  readonly argument?: string
  readonly arguments_excerpt?: string
  readonly original_content?: string
}

/** Only build transient locators. A failed historical call can contain malformed
 * arguments. Without an unambiguous object, keep its literal call as one unit. */
async function argumentGroups(raw: string, windows: ReadWindows) {
  const values = strictValue(raw)
  const names = new Set<string>()
  const groups: { name: string; parts: SourceWindow[] }[] = []
  if (!isRecord(values) || scanIssue(raw, names)) return groups
  for (const name of names) {
    const value = values[name]
    if (typeof value !== 'string' || !value.trim()) continue
    if (!name.isWellFormed() || !value.isWellFormed()) return []
    const parts = (await windows(value, true)).filter((part) => part.text.trim())
    if (parts.length > 1) groups.push({ name, parts })
  }
  return groups
}

/** A call has one header, even when several parameters split. Only the first
 * unit owns the preceding locator. Numbering belongs to the enclosing block. */
async function indexCall(
  tool: string,
  raw: string,
  before: string,
  windows: ReadWindows,
  add: (unit: Omit<PreparationSource, 'source'>) => void,
) {
  const before_excerpt = (await windows(before, false))[0]!.excerpts.at(-1)!
  const groups = await argumentGroups(raw, windows)
  if (!groups.length) {
    add({
      kind: 'tool_call',
      tool,
      before_excerpt,
      arguments_excerpt: (await windows(raw, false))[0]!.excerpts[0]!,
    })
    return
  }
  let first = true
  for (const { name, parts } of groups) {
    for (const [i, part] of parts.entries()) {
      add({
        kind: 'tool_call',
        tool,
        ...(first ? { before_excerpt } : {}),
        argument: name,
        continuation: i > 0,
        excerpts: part.excerpts,
      })
      first = false
    }
  }
}

/** Populate only this invocation's existing tool indices from the prior original source.
 * This is transient calculation state; no source or tool-execution fact is changed. */
function indexPriorCalls(
  preceding: readonly RequestMessage[],
  calls: Map<string, string>,
  returned: Set<string>,
): void {
  for (const message of preceding) {
    for (const part of message.content)
      if (part.type === 'tool-call') {
        if (calls.has(part.id)) throw new Error('Preparation source repeats a tool call identity')
        calls.set(part.id, part.name)
      }
    if (message.role === 'tool') {
      if (!calls.has(message.toolCallId) || returned.has(message.toolCallId))
        throw new Error('Preparation prefix has an unmatched or repeated tool return')
      returned.add(message.toolCallId)
    }
  }
}

/** Index only this immutable target. Prior messages resolve tool names, never excerpts.
 * Native operations read literal strings. All indices are local to this invocation. */
export async function readPreparationSources(
  messages: readonly RequestMessage[],
  preceding: readonly RequestMessage[],
  windows: ReadWindows,
): Promise<readonly PreparationSource[]> {
  const units: PreparationSource[] = []
  const calls = new Map<string, string>()
  const returned = new Set<string>()
  indexPriorCalls(preceding, calls, returned)
  let beforeCall = ''
  const add = (unit: Omit<PreparationSource, 'source'>) => {
    units.push(Object.freeze({ source: units.length + 1, ...unit }))
  }
  const text = async (kind: string, body: string, tool?: string) => {
    if (!body.trim()) return
    let continuation = false
    for (const piece of await windows(body, true)) {
      if (!piece.text.trim()) continue
      add({ kind, ...(tool === undefined ? {} : { tool }), continuation, excerpts: piece.excerpts })
      continuation = true
    }
  }
  for (const message of messages) {
    if ('source' in message && readBlockTag(message as Message) !== undefined) continue
    if (message.role === 'tool') {
      const tool = calls.get(message.toolCallId)
      if (tool === undefined) throw new Error('Preparation source has an unmatched tool return')
      if (returned.has(message.toolCallId))
        throw new Error('Preparation source repeats a tool return identity')
      returned.add(message.toolCallId)
      const body = message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
      const attachments = message.content.filter((part) => part.type !== 'text')
      await text('tool_return', body, tool)
      if (attachments.length || !body.trim())
        add({
          kind: 'tool_return',
          tool,
          original_content: JSON.stringify({
            toolCallId: message.toolCallId,
            isError: message.isError,
            content: body.trim() ? attachments : message.content,
          }),
        })
      beforeCall = ''
      continue
    }
    for (const part of message.content) {
      if (part.type === 'text' || part.type === 'reasoning') {
        await text(
          part.type === 'reasoning' ? 'assistant_reasoning' : message.role + '_text',
          part.text,
        )
        beforeCall += part.text + '\n'
      } else if (part.type === 'tool-call') {
        if (calls.has(part.id)) throw new Error('Preparation source repeats a tool call identity')
        calls.set(part.id, part.name)
        await indexCall(part.name, part.arguments, beforeCall, windows, add)
        beforeCall = ''
      } else {
        if (!['file', 'image', 'tool-addition', 'tool-removal'].includes(part.type))
          throw new TypeError('Unsupported preparation source ' + part.type)
        add({ kind: part.type, original_content: JSON.stringify(part) })
      }
    }
  }
  return Object.freeze(units)
}

/**
 * Pure source projection, bounded by the already-validated target range. Join
 * textual parts with newlines; a call contributes its name and raw arguments.
 * Hints never mutate messages or execute calls. Windows count Unicode code points.
 */
export function readPreparationExcerpts(
  messages: readonly RequestMessage[],
  startTag: string,
  endTag: string,
) {
  let range = ''
  for (const [index, message] of messages.entries()) {
    const tag =
      'source' in message &&
      (message.source.kind === 'shutter-block-start' || message.source.kind === 'shutter-block-end')
    for (const [partIndex, part] of message.content.entries()) {
      if (tag && partIndex === 0 && index !== 0 && index !== messages.length - 1) continue
      const text =
        part.type === 'text' || part.type === 'reasoning'
          ? part.text
          : part.type === 'tool-call'
            ? part.name + '\n' + part.arguments
            : ''
      if (text.length === 0) continue
      if (range.length !== 0) range += '\n'
      range += text
    }
  }
  const body = range.slice(startTag.length, -endTag.length)
  const leading = body.startsWith('\n') ? '\n' : ''
  const trailing = body.endsWith('\n') ? '\n' : ''
  const characters = Array.from(body.slice(leading.length, body.length - trailing.length))
  return {
    startExcerpt: startTag + leading + characters.slice(0, 50).join(''),
    endExcerpt: characters.slice(-50).join('') + trailing + endTag,
  }
}
