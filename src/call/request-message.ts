import { isRecord, hasDeclaredFields, isSafeInteger } from '../validation.js'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { canonicalJson } from '../storage/core/canonical-json.js'

/** One local input part is one actual message, or plain text sent as one request-only user
 * input. This is the current parts value domain, not an arbitrary JSON/full-request wrapper. */
export type LocalRequestPart = string | RequestMessage

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Expected a request-message object')
  return value as Record<string, unknown>
}
function fields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (!hasDeclaredFields(value, required, optional)) {
    throw new TypeError('Unexpected or missing request-message fields')
  }
}
function text(value: unknown, nonempty = false): string {
  if (typeof value !== 'string' || !value.isWellFormed() || (nonempty && value.length === 0))
    throw new TypeError('Expected well-formed request-message text')
  return value
}
function count(value: unknown, minimum = 0): void {
  if (!isSafeInteger(value, minimum, 'reject'))
    throw new TypeError('Invalid request attachment count')
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const member of Object.values(value)) freeze(member)
    Object.freeze(value)
  }
  return value
}
function attachment(value: unknown, image: boolean): void {
  const ref = object(value)
  fields(
    ref,
    image
      ? ['attachmentId', 'mediaType', 'bytes', 'width', 'height']
      : ['attachmentId', 'name', 'bytes'],
    image ? ['name', 'originalDimensions'] : [],
  )
  text(ref.attachmentId, true)
  count(ref.bytes)
  if (Object.hasOwn(ref, 'name')) text(ref.name)
  if (image) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(text(ref.mediaType)))
      throw new TypeError('Unsupported request image media type')
    count(ref.width, 1)
    count(ref.height, 1)
    if (Object.hasOwn(ref, 'originalDimensions')) {
      const original = object(ref.originalDimensions)
      fields(original, ['width', 'height'])
      count(original.width, 1)
      count(original.height, 1)
    }
  }
}
function content(value: unknown): void {
  if (!Array.isArray(value)) throw new TypeError('Request-message content must be an array')
  for (const item of value) {
    const block = object(item)
    switch (block.type) {
      case 'text':
      case 'reasoning':
        fields(block, ['type', 'text'])
        text(block.text)
        break
      case 'tool-call':
        fields(block, ['type', 'id', 'name', 'arguments'])
        text(block.id, true)
        text(block.name)
        text(block.arguments)
        break
      case 'tool-addition':
      case 'tool-removal':
        fields(block, ['type', 'toolName'])
        text(block.toolName)
        break
      case 'file':
        fields(block, ['type', 'attachment'])
        attachment(block.attachment, false)
        break
      case 'image':
        fields(block, ['type', 'attachment'], ['offloaded'])
        attachment(block.attachment, true)
        if (Object.hasOwn(block, 'offloaded') && block.offloaded !== true)
          throw new TypeError('Request image offloaded must be true when present')
        break
      default:
        throw new TypeError('Unsupported request-message content block')
    }
  }
}
/** Pure structural validation after lossless-JSON admission. Producer-specific source members
 * and model replayState remain opaque JSON: neither is rendered as message body. No role, ID,
 * source, field, attachment bytes or tool argument is invented or normalized by this boundary. */
function message(value: unknown): RequestMessage {
  const input = object(value)
  const role = input.role
  if (
    typeof role !== 'string' ||
    !['system', 'developer', 'user', 'assistant', 'tool'].includes(role)
  )
    throw new TypeError('Unsupported request-message role')
  const identified = Object.hasOwn(input, 'id') || Object.hasOwn(input, 'source')
  if (!identified && role !== 'user')
    throw new TypeError('Only request-only user inputs may omit message identity')
  fields(
    input,
    identified
      ? ['role', 'id', 'source', 'content', ...(role === 'tool' ? ['toolCallId'] : [])]
      : ['role', 'content'],
    role === 'tool' ? ['isError'] : [],
  )
  content(input.content)
  if (identified) {
    text(input.id, true)
    const source = object(input.source)
    const kind = text(source.kind, true)
    if (!Object.hasOwn(source, 'kind'))
      throw new TypeError('Message source must carry its actual kind')
    if (role === 'system' && kind !== 'system-prompt')
      throw new TypeError('System message requires its real system-prompt source')
    if (role === 'assistant') {
      if (kind !== 'model') throw new TypeError('Assistant message requires its real model source')
      if (!Object.hasOwn(source, 'provider') || !Object.hasOwn(source, 'model'))
        throw new TypeError('Model source must carry its actual route')
      text(source.provider, true)
      text(source.model, true)
    }
    if (role === 'tool') {
      if (
        kind !== 'tool' ||
        !Object.hasOwn(source, 'callId') ||
        text(source.callId, true) !== text(input.toolCallId, true)
      )
        throw new TypeError('Tool message lost its matching real call source')
      if (Object.hasOwn(input, 'isError') && typeof input.isError !== 'boolean')
        throw new TypeError('Tool isError must be boolean when present')
    }
  }
  return input as unknown as RequestMessage // The entire closed message vocabulary was checked above.
}

/** Pure ingress: validate before cloning, so getters/toJSON/proxies never execute. Detachment
 * preserves observable nested order; canonicalJson's string is never used as rendered content. */
export function fixRequestMessages(value: unknown): readonly RequestMessage[] {
  canonicalJson(value)
  const input: unknown = structuredClone(value)
  if (!Array.isArray(input)) throw new TypeError('Request messages must be an array')
  return freeze(input.map(message))
}

/** Pure local-part ingress shared by the writer and actual input builder. No IO or fact is
 * accepted here. Plain text stays text in the dictionary; objects must be complete real messages. */
export function fixLocalRequestPart(value: unknown): LocalRequestPart {
  canonicalJson(value)
  return typeof value === 'string' ? text(value) : freeze(message(structuredClone(value)))
}

/** The ONLY builder for one local row. A string produces this exact request-only user input,
 * without allocating a Message ID/source/raw seq. Senders must use this same value rather than
 * adding an identity that a later replay could only guess. Actual Message objects retain theirs. */
export function localRequestPartMessage(value: unknown): RequestMessage {
  const part = fixLocalRequestPart(value)
  return typeof part === 'string'
    ? freeze({ role: 'user', content: [{ type: 'text', text: part }] } as const)
    : part
}
