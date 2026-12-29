import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Durable producer metadata; only the short prefix appears in model text. */
export interface BlockTagSource {
  readonly kind: 'shutter-block-start' | 'shutter-block-end'
  readonly number: number
  readonly hash: string
  readonly representation: 'raw'
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'shutter-block-start': BlockTagSource & { readonly kind: 'shutter-block-start' }
    'shutter-block-end': BlockTagSource & { readonly kind: 'shutter-block-end' }
  }
}

/** Recognize producer metadata and validate its shape, without verifying its digest. */
export function readBlockTag(message: Message): BlockTagSource | undefined {
  const kind = (message.source as { kind: string }).kind
  if (!['shutter-block-start', 'shutter-block-end'].includes(kind)) {
    if (kind.startsWith('shutter-block-') && kind !== 'shutter-block-representation')
      throw new TypeError('unsupported Shutter message source')
    return undefined
  }
  const source = message.source as BlockTagSource
  if (
    message.role !== 'user' ||
    !Number.isSafeInteger(source.number) ||
    source.number < 1 ||
    source.representation !== 'raw' ||
    typeof source.hash !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(source.hash) ||
    Buffer.from(source.hash, 'base64url').toString('base64url') !== source.hash
  ) {
    throw new TypeError('invalid Shutter tag source metadata')
  }
  if (Object.hasOwn(source, 'inputSource'))
    throw new TypeError('Shutter tags must be standalone messages')
  if (
    message.content.length !== 1 ||
    message.content[0]?.type !== 'text' ||
    message.content[0].text !== tagText(source)
  ) {
    throw new TypeError('invalid Shutter tag content')
  }
  return source
}

/** Visible marker text; a copied end retains its start's full identity. */
export function tagText(source: BlockTagSource): string {
  const label = source.kind === 'shutter-block-start' ? 'start' : 'end'
  return `<shutter_block_${label}:${source.number}|${source.hash.slice(0, 8)}|raw>`
}

/** Exact UTF-8 hash header; the initial session seed and later digest link are explicit. */
export function canonicalBlockHeader(
  number: number,
  input: { sessionId: string } | { previousHash: string },
): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError('invalid tag hash number')
  if (number === 1) {
    if (
      !('sessionId' in input) ||
      typeof input.sessionId !== 'string' ||
      input.sessionId.length === 0 ||
      Object.keys(input).length !== 1
    )
      throw new TypeError('initial tag hash requires session ID')
    return `{"blockNumber":1,"sessionId":${JSON.stringify(input.sessionId)}}`
  }
  if (!('previousHash' in input) || Object.keys(input).length !== 1)
    throw new TypeError('tag hash requires previous full hash')
  if (
    typeof input.previousHash !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(input.previousHash) ||
    Buffer.from(input.previousHash, 'base64url').toString('base64url') !== input.previousHash
  ) {
    throw new TypeError('tag hash requires previous full hash')
  }
  return `{"blockNumber":${number},"previousHash":${JSON.stringify(input.previousHash)}}`
}

/** Build an independent start message; accepting it later advances the session's numbering. */
export function createBlockStart(number: number, hash: string): UserMessage {
  const source = {
    kind: 'shutter-block-start' as const,
    number,
    hash,
    representation: 'raw' as const,
  }
  const message = createUserMessage({ source, content: [{ type: 'text', text: tagText(source) }] })
  readBlockTag(message)
  return message
}

/** Copy the corresponding current-format start, without hashing. */
export function createBlockEnd(start: BlockTagSource): UserMessage {
  if (start.kind !== 'shutter-block-start') throw new TypeError('end tag requires a start')
  const source = {
    kind: 'shutter-block-end' as const,
    number: start.number,
    hash: start.hash,
    representation: 'raw' as const,
  }
  const message = createUserMessage({ source, content: [{ type: 'text', text: tagText(source) }] })
  readBlockTag(message)
  return message
}

/** Serialize JSON deterministically, rejecting values JSON would silently discard. */
function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))
    return JSON.stringify(value)
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('canonical content must be acyclic JSON')
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('canonical content must contain plain JSON objects')
  }
  ancestors.add(value)
  let result: string
  if (Array.isArray(value)) {
    if (
      Object.keys(value).length !== value.length ||
      Object.keys(value).some((key, index) => key !== String(index))
    ) {
      throw new TypeError('canonical content arrays must be dense')
    }
    result = `[${Array.from(value, (item) => canonicalJson(item, ancestors)).join(',')}]`
  } else {
    result = `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key], ancestors)}`,
      )
      .join(',')}}`
  }
  ancestors.delete(value)
  return result
}

/** Canonical original-message bytes; independent manager tags are never hash input. */
export function canonicalRawMessage(event: SessionEvent, message: Message): string {
  if (
    !Number.isSafeInteger(event.seq) ||
    event.seq < 0 ||
    typeof event.type !== 'string' ||
    !['user', 'system', 'developer', 'assistant', 'tool'].includes(message.role) ||
    typeof message.source.kind !== 'string' ||
    !Array.isArray(message.content)
  ) {
    throw new TypeError('invalid canonical message fields')
  }
  if (readBlockTag(message) !== undefined) throw new TypeError('Shutter tags cannot be hash input')
  const fields = [
    `"seq":${event.seq}`,
    `"type":${JSON.stringify(event.type)}`,
    `"role":${JSON.stringify(message.role)}`,
    `"source":{"kind":${JSON.stringify(message.source.kind)}}`,
    `"content":${canonicalJson(message.content)}`,
  ]
  if (message.role === 'tool') {
    if (
      typeof message.toolCallId !== 'string' ||
      message.toolCallId.length === 0 ||
      (Object.hasOwn(message, 'isError') && typeof message.isError !== 'boolean')
    ) {
      throw new TypeError('invalid canonical tool result fields')
    }
    fields.push(`"toolCallId":${JSON.stringify(message.toolCallId)}`)
    if (Object.hasOwn(message, 'isError'))
      fields.push(`"isError":${JSON.stringify(message.isError)}`)
  }
  return `{${fields.join(',')}}`
}

/** Pure original-content projection for the clock and open-span length; manager text has no age. */
export function originalContent(message: Message): Message | undefined {
  return readBlockTag(message) === undefined ? message : undefined
}
