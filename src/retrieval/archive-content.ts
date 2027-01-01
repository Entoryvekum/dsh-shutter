import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message } from '@deepseek-ai/dsh-llm'
import { readBlockTag } from '../source/block-tag.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'
import type { ArchiveBlock, ArchiveSelection } from '../storage/reads/archive-types.js'
import type { SearchDocument } from './search-index.js'

export interface ArchiveMessage {
  readonly seq: number
  readonly role: Message['role']
  readonly content: Message['content']
  readonly toolCallId?: string
  readonly isError?: boolean
}
export interface ArchiveIdentity {
  readonly sessionId: string
  readonly kind: 'block'
  readonly number: number
  readonly hash: string
  readonly startTag: string
  readonly endTag: string
}
/** Pure complete-envelope proof. Model projections/replacements cannot stand in for originals;
 * the true start/end bound the complete originals, including model-invisible members. */
export function validateArchiveOriginals(
  selection: ArchiveSelection,
  events: readonly SessionEvent[],
): void {
  if (events.length !== selection.rawEnd)
    throw new Error('Archive originals do not match the fixed source cut')
  const blocks =
    selection.kind === 'fetch'
      ? selection.block === null
        ? []
        : [selection.block]
      : selection.blocks
  const assigned = new Set<number>()
  for (const block of blocks) {
    if (block.sources.kind === 'not-requested') continue
    let previous = -1
    for (const ref of block.sources.refs) {
      if (ref.seq <= previous || ref.seq >= selection.rawEnd)
        throw new Error('Archive original members are not a fixed ordered source')
      previous = ref.seq
      if (assigned.has(ref.seq))
        throw new Error('Archive original is assigned to more than one block')
      assigned.add(ref.seq)
      const event = events[ref.seq]
      if (
        event === undefined ||
        Number(event.seq) !== ref.seq ||
        event.type !== ref.eventType ||
        !isAppendSurfaceEvent(event) ||
        canonicalJsonHash(event).hash !== ref.eventHash
      )
        throw new Error('Archive original differs from its complete accepted envelope')
    }
    for (const [ref, kind] of [
      [block.startRaw, 'shutter-block-start'],
      [block.endRaw, 'shutter-block-end'],
    ] as const) {
      const member = block.sources.refs.find((item) => item.seq === ref.seq)
      const event = events[ref.seq]
      if (
        member === undefined ||
        member.activityId !== ref.activityId ||
        member.eventHash !== ref.eventHash ||
        member.eventType !== ref.eventType ||
        event === undefined
      )
        throw new Error('Archive boundary is missing from its original members')
      const message = deriveEventMessage(event)
      const tag = message === null ? undefined : readBlockTag(message)
      if (tag?.kind !== kind || tag.number !== block.blockNumber || tag.hash !== block.hash)
        throw new Error('Archive boundary does not match its actual full block identity')
    }
    if (
      block.sources.refs[0]?.seq !== block.startRaw.seq ||
      block.sources.refs.at(-1)?.seq !== block.endRaw.seq
    )
      throw new Error('Archive original range is not bounded by its actual start/end')
  }
}

/** Pure source display. These quoted tags remain data and do not append manager messages. */
export function archiveIdentity(
  sessionId: string,
  block: ArchiveBlock,
  detail: 'raw' | 'reduced' | 'minimal' | 'distilled',
): ArchiveIdentity {
  const suffix = `${block.blockNumber}|${block.hash.slice(0, 8)}|${detail}`
  return {
    sessionId,
    kind: 'block',
    number: block.blockNumber,
    hash: block.hash,
    startTag: `<shutter_block_start:${suffix}>`,
    endTag: `<shutter_block_end:${suffix}>`,
  }
}

/** Pure originals after SSI's full-envelope/boundary proof. Null model messages do not fabricate
 * content; explicit seq membership and original unprojected append bodies remain authoritative. */
export function archiveMessages(
  block: ArchiveBlock,
  events: readonly SessionEvent[],
): readonly ArchiveMessage[] {
  if (block.sources.kind !== 'raw')
    throw new Error('Archive originals were not requested for this block')
  const result: ArchiveMessage[] = []
  for (const ref of block.sources.refs) {
    const event = events[ref.seq]
    if (event === undefined) throw new Error('Archive lost its fixed original member')
    const message = deriveEventMessage(event)
    if (message === null || readBlockTag(message) !== undefined) continue
    result.push({
      seq: ref.seq,
      role: message.role,
      content: message.content,
      ...(message.role === 'tool'
        ? {
            toolCallId: message.toolCallId,
            ...(message.isError === undefined ? {} : { isError: message.isError }),
          }
        : {}),
    })
  }
  return result
}

/** Pure search text/Unicode offsets from the same original members. Attachment bytes are never
 * opened and historical tool calls stay recorded data, not executable replay messages. */
export function archiveSearchDocument(
  block: ArchiveBlock,
  events: readonly SessionEvent[],
): SearchDocument {
  const parts: string[] = []
  const spans: SearchDocument['spans'][number][] = []
  let offset = 0
  for (const message of archiveMessages(block, events)) {
    const body =
      message.content
        .map((part) => {
          const type = part.type
          if (part.type === 'text' || part.type === 'reasoning') return part.text
          if (part.type === 'tool-call') return `${part.name}\n${part.arguments}`
          if (part.type === 'tool-addition' || part.type === 'tool-removal')
            return `${part.type} ${part.toolName}`
          if (part.type === 'file')
            return `File ${part.attachment.name}\n${part.attachment.bytes} bytes\n${part.attachment.attachmentId}`
          if (part.type === 'image')
            return `Image ${part.attachment.name ?? ''}
${part.attachment.width}x${part.attachment.height}
${part.attachment.attachmentId}`
          throw new TypeError(`Unsupported archived content: ${type}`)
        })
        .join('\n') + '\n'
    const end = offset + [...body].length
    spans.push({ seq: message.seq, start: offset, end })
    parts.push(body)
    offset = end
  }
  return { number: block.blockNumber, text: parts.join(''), spans }
}
