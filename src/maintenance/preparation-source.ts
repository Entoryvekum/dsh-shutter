import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import { readBlockTag } from '../source/block-tag.js'

export interface PreparationSource {
  readonly source: number
  readonly texts: readonly string[]
  readonly hint: {
    readonly source: number
    readonly kind: string
    readonly tool?: string
    readonly start_excerpt?: string
    readonly end_excerpt?: string
    readonly before_excerpt?: string
    readonly arguments_excerpt?: string
    readonly parent_source?: number
    readonly part?: number
    readonly parts?: number
    readonly original_content?: string
  }
}

const head = (text: string, count = 80) => Array.from(text).slice(0, count).join('')
const tail = (text: string, count = 80) => Array.from(text).slice(-count).join('')

/**
 * Pure exact partition of long text at paragraph boundaries. Code fences, display
 * math, LaTeX environments and attached lists remain whole. Thresholds count code
 * points; strings retain their original bytes/whitespace and may exceed the target.
 */
export function splitPreparationText(text: string): readonly string[] {
  if (Array.from(text).length <= 3000) return [text]
  const paragraphs: string[] = []
  const environments: string[] = []
  let start = 0
  let offset = 0
  let fence: string | undefined
  let display: string | undefined
  for (const line of text.match(/[^\n]*(?:\n|$)/g)!.filter(Boolean)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)/)
    if (fence !== undefined) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        marker[2]!.trim() === ''
      )
        fence = undefined
    } else if (marker) fence = marker[1]!
    else
      for (const match of line.matchAll(/(?<!\\)\$\$|\\\[|\\\]|\\(begin|end)\{([^}]+)\}/g)) {
        if (match[1] === 'begin') environments.push(match[2]!)
        else if (match[1] === 'end') {
          if (environments.at(-1) === match[2]) environments.pop()
        } else if (match[0] === '$$') display = display === '$$' ? undefined : (display ?? '$$')
        else if (match[0] === '\\[' && display === undefined) display = '\\['
        else if (match[0] === '\\]' && display === '\\[') display = undefined
      }
    offset += line.length
    if (
      line.trim() === '' &&
      fence === undefined &&
      display === undefined &&
      environments.length === 0 &&
      text.slice(start, offset).trim() !== ''
    ) {
      paragraphs.push(text.slice(start, offset))
      start = offset
    }
  }
  if (start < text.length) {
    const rest = text.slice(start)
    if (rest.trim() === '' && paragraphs.length > 0) paragraphs[paragraphs.length - 1] += rest
    else paragraphs.push(rest)
  }
  const chunks: string[] = []
  let current = ''
  for (const paragraph of paragraphs) {
    const attached = /:\s*$/.test(current) || /^\s*(?:[-+*]|\d+[.)])\s/.test(paragraph)
    if (current && Array.from(current).length >= 1800 && !attached) {
      chunks.push(current)
      current = ''
    }
    current += paragraph
  }
  if (current) chunks.push(current)
  if (chunks.length > 1 && Array.from(chunks.at(-1)!).length < 600) {
    const rest = chunks.pop()!
    chunks[chunks.length - 1] += rest
  }
  if (chunks.join('') !== text || chunks.some((chunk) => chunk.trim().length === 0))
    throw new Error('Source partition changed original content')
  return chunks
}

/** Pure additional views of string arguments; malformed historical calls remain raw source material. */
function argumentTexts(raw: string): readonly string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (cause: unknown) {
    if (!(cause instanceof SyntaxError)) throw cause
    return []
  }
  // Transient traversal preserves JSON value order without recursive call depth.
  const strings: string[] = []
  const pending: unknown[] = [parsed]
  while (pending.length > 0) {
    const value = pending.pop()
    if (typeof value === 'string') strings.push(value)
    else if (value !== null && typeof value === 'object') {
      const children = Object.values(value)
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index])
    }
  }
  return strings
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

/** Pure projection of a result. Its text stays in the original source. */
function toolResultParts(message: Extract<RequestMessage, { role: 'tool' }>) {
  const { content } = message
  const body = content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  const attachments = content.filter((part) => part.type !== 'text')
  const pieces = body.trim() ? splitPreparationText(body) : []
  // Only the first part carries the actual attachment references. Empty results
  // have no text excerpts to anchor them, so retain the complete original result.
  const metadata =
    attachments.length || !pieces.length
      ? JSON.stringify({
          toolCallId: message.toolCallId,
          ...(message.isError === undefined ? {} : { isError: message.isError }),
          content: pieces.length ? attachments : content,
        })
      : undefined
  return { pieces, metadata }
}

/**
 * Pure source index over a validated block range. Prior original messages only
 * resolve call identities/names for cross-block returns; they never become source
 * text or anchors. Only manager-owned tag parts are omitted. No history, registry
 * or attachment bytes are modified. Serialized nontext records remain explicit.
 */
export function readPreparationSources(
  messages: readonly RequestMessage[],
  preceding: readonly RequestMessage[],
): readonly PreparationSource[] {
  const units: PreparationSource[] = []
  const calls = new Map<string, string>()
  const returned = new Set<string>()
  indexPriorCalls(preceding, calls, returned)
  let parent = 0
  let beforeCall = ''
  const add = (
    kind: string,
    texts: readonly string[],
    extra: Omit<PreparationSource['hint'], 'source' | 'kind'> = {},
  ) => {
    const nonempty = texts.filter((text) => text.trim().length > 0)
    if (nonempty.length === 0) return
    const source = units.length + 1
    const body = nonempty.join('\n')
    units.push(
      Object.freeze({
        source,
        texts: Object.freeze([...nonempty]),
        hint: Object.freeze({
          source,
          kind,
          ...(kind === 'tool_call' ? {} : { start_excerpt: head(body), end_excerpt: tail(body) }),
          ...extra,
        }),
      }),
    )
  }
  for (const message of messages) {
    const tag = 'source' in message ? readBlockTag(message as Message) : undefined
    const content = tag === undefined ? message.content : []
    if (message.role === 'tool') {
      const tool = calls.get(message.toolCallId)
      if (tool === undefined) throw new Error('Preparation source has an unmatched tool return')
      if (returned.has(message.toolCallId))
        throw new Error('Preparation source repeats a tool return identity')
      returned.add(message.toolCallId)
      parent++
      const { pieces, metadata } = toolResultParts(message)
      if (!pieces.length) add('tool_return', [metadata!], { tool, original_content: metadata! })
      for (const [index, piece] of pieces.entries()) {
        add('tool_return', [piece], {
          tool,
          ...(pieces.length === 1
            ? {}
            : { parent_source: parent, part: index + 1, parts: pieces.length }),
          ...(index === 0 && metadata !== undefined ? { original_content: metadata } : {}),
        })
      }
      beforeCall = ''
      continue
    }
    for (const part of content) {
      parent++
      if (part.type === 'text' || part.type === 'reasoning') {
        if (part.text.trim().length === 0) {
          beforeCall += part.text
          continue
        }
        const pieces = splitPreparationText(part.text)
        for (const [index, piece] of pieces.entries())
          add(
            part.type === 'reasoning' ? 'assistant_reasoning' : `${message.role}_text`,
            [piece],
            pieces.length === 1
              ? {}
              : { parent_source: parent, part: index + 1, parts: pieces.length },
          )
        beforeCall += part.text + '\n'
      } else if (part.type === 'tool-call') {
        if (calls.has(part.id)) throw new Error('Preparation source repeats a tool call identity')
        calls.set(part.id, part.name)
        add('tool_call', [part.arguments, ...argumentTexts(part.arguments), part.name], {
          tool: part.name,
          before_excerpt: tail(beforeCall),
          arguments_excerpt: head(part.arguments),
        })
        beforeCall = ''
      } else {
        if (!['file', 'image', 'tool-addition', 'tool-removal'].includes(part.type))
          throw new TypeError(`Unsupported preparation source ${part.type}`)
        const original = JSON.stringify(part)
        add(part.type, [original], { original_content: original })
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
