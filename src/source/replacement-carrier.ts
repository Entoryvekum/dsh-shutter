import {
  isRecord,
  hasOwnFieldsWithEnumerableCount,
  isSafeInteger,
  isBase64url43,
} from '../validation.js'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, SystemMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { canonicalJson } from '../storage/core/canonical-json.js'

/** The current durable producer marker. Authorization/rating/clock/economic facts stay in
 * their own accepted rows; decisionKey survives fork while owner names the actual writer. */
export interface ReplacementCarrierMarker {
  readonly kind: 'shutter-block-representation'
  readonly decisionKey: string
  readonly ownerSessionId: string
  readonly number: number
  readonly hash: string
  readonly representation: 'reduced' | 'minimal' | 'distilled' | 'hidden'
}
export interface ReplacementCarrier {
  readonly marker: ReplacementCarrierMarker
  /** Exact prepared text without the model-facing wrapper; hidden has no body. */
  readonly text: string | null
}
export interface ShutterReplacement extends ReplacementCarrier {
  readonly startSeq: number
  readonly endSeq: number
  /** Actual surface order, which need not be numeric seq order after replacements. */
  readonly sourceEventSeqs: readonly number[]
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** Only current visible receipts use the user-message producer marker. */
    'shutter-block-representation': ReplacementCarrierMarker & {
      readonly representation: 'reduced' | 'minimal' | 'distilled'
    }
  }
}
declare module '@deepseek-ai/dsh-llm/message' {
  interface SystemPromptMessageSource {
    /** SystemMessage's public role contract requires the system-prompt outer producer.
     * The explicit nested Shutter marker, not that outer kind, identifies a hidden receipt. */
    readonly shutter?: ReplacementCarrierMarker
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Invalid Shutter carrier object')
  return value as Record<string, unknown>
}
function fields(value: Record<string, unknown>, names: readonly string[]): void {
  if (!hasOwnFieldsWithEnumerableCount(value, names))
    throw new TypeError('Unexpected or missing Shutter carrier fields')
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed())
    throw new TypeError('Shutter carrier text must be a well-formed string')
  return value
}
function nonempty(value: unknown): string {
  const result = text(value)
  if (result.length === 0) throw new TypeError('Shutter carrier identity must not be empty')
  return result
}
function sequence(value: unknown): number {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Invalid Shutter replacement sequence')
  return value as number
}
function marker(value: unknown): ReplacementCarrierMarker {
  canonicalJson(value) // Validate lossless data before reading or retaining producer fields.
  const input = object(value)
  fields(input, ['kind', 'decisionKey', 'ownerSessionId', 'number', 'hash', 'representation'])
  if (input.kind !== 'shutter-block-representation')
    throw new TypeError('Invalid Shutter carrier kind')
  const number = sequence(input.number)
  const hash = text(input.hash)
  if (
    number === 0 ||
    !isBase64url43(hash) ||
    Buffer.from(hash, 'base64url').toString('base64url') !== hash
  )
    throw new TypeError('Invalid Shutter carrier full block identity')
  if (
    input.representation !== 'reduced' &&
    input.representation !== 'minimal' &&
    input.representation !== 'distilled' &&
    input.representation !== 'hidden'
  )
    throw new TypeError('Invalid Shutter carrier representation')
  return Object.freeze({
    kind: 'shutter-block-representation',
    decisionKey: nonempty(input.decisionKey),
    ownerSessionId: nonempty(input.ownerSessionId),
    number,
    hash,
    representation: input.representation,
  })
}
function wrappers(source: ReplacementCarrierMarker): readonly [string, string] {
  const identity = `${source.number}|${source.hash.slice(0, 8)}|${source.representation}`
  return [`<shutter_block_start:${identity}>\n`, `\n<shutter_block_end:${identity}>`]
}

/** Pure one-message construction; the new DSH message ID is not a receipt or SQL completion.
 * The external owner sends this identified carrier once; actual raw/receipt acceptance supplies
 * durable idempotence. Hypothetical native RequestMessages never call this constructor and do
 * not invent authorization keys or owners. Visible sources use this codec's exact producer
 * marker; hidden sources retain the public system-prompt outer role. */
export function buildReplacementCarrier(input: {
  readonly decisionKey: string
  readonly ownerSessionId: string
  readonly choice: {
    readonly blockNumber: number
    readonly hash: string
    readonly targetRepresentation: ReplacementCarrierMarker['representation']
  }
  readonly text: string | null
}): UserMessage | SystemMessage {
  const source = marker({
    kind: 'shutter-block-representation',
    decisionKey: input.decisionKey,
    ownerSessionId: input.ownerSessionId,
    number: input.choice.blockNumber,
    hash: input.choice.hash,
    representation: input.choice.targetRepresentation,
  })
  if (source.representation === 'hidden') {
    if (input.text !== null)
      throw new TypeError('Hidden Shutter carrier cannot contain prepared text')
    return createMessage({
      role: 'system',
      source: { kind: 'system-prompt', shutter: source },
      content: [],
    })
  }
  const body = text(input.text)
  if (source.representation === 'distilled' && !body.trim())
    throw new Error('Distilled text cannot be blank')
  if (source.representation === 'minimal' && body.length === 0)
    throw new TypeError('Minimal Shutter carrier requires its accepted nonempty body')
  const [start, end] = wrappers(source)
  const visible: ReplacementCarrierMarker & {
    readonly representation: 'reduced' | 'minimal' | 'distilled'
  } = {
    ...source,
    representation: source.representation,
  }
  return createUserMessage({
    source: visible,
    content: [{ type: 'text', text: start + body + end }],
  })
}

/** Pure classification of the actual persisted Message. Missing marker means ordinary SDK
 * content; a present damaged marker is corruption, never an unmarked/unknown fallback. */
export function readShutterCarrier(message: Message): ReplacementCarrier | undefined {
  const input = object(message)
  const source = object(input.source)
  if (Object.hasOwn(source, 'shutterTransition'))
    throw new TypeError('Obsolete Shutter transition carrier is not the current format')
  const nested = Object.hasOwn(source, 'shutter')
  if (source.kind !== 'shutter-block-representation' && !nested) return undefined
  canonicalJson(message)
  fields(input, ['id', 'role', 'source', 'content'])
  nonempty(input.id)
  let parsed: ReplacementCarrierMarker
  if (nested) {
    fields(source, ['kind', 'shutter'])
    if (source.kind !== 'system-prompt')
      throw new TypeError('Hidden Shutter carrier requires the public system-prompt outer source')
    parsed = marker(source.shutter)
    if (
      parsed.representation !== 'hidden' ||
      input.role !== 'system' ||
      !Array.isArray(input.content) ||
      input.content.length !== 0
    )
      throw new TypeError('Hidden Shutter carrier must be an empty system message')
    return Object.freeze({ marker: parsed, text: null })
  }
  parsed = marker(source)
  if (
    parsed.representation === 'hidden' ||
    input.role !== 'user' ||
    !Array.isArray(input.content) ||
    input.content.length !== 1
  )
    throw new TypeError('Visible Shutter carrier must contain one user text block')
  const block = object(input.content[0])
  fields(block, ['type', 'text'])
  const body = text(block.text)
  const [start, end] = wrappers(parsed)
  if (
    block.type !== 'text' ||
    body.length < start.length + end.length ||
    !body.startsWith(start) ||
    !body.endsWith(end)
  )
    throw new TypeError('Shutter carrier body differs from its exact block wrapper')
  const result = body.slice(start.length, body.length - end.length)
  if (parsed.representation === 'distilled' && !result.trim())
    throw new Error('Distilled text cannot be blank')
  if (parsed.representation === 'minimal' && result.length === 0)
    throw new TypeError('Minimal Shutter carrier requires its accepted nonempty body')
  return Object.freeze({ marker: parsed, text: result })
}

/** Pure event-local carrier validation. Full raw-envelope hash, accepted authorization/owner,
 * immutable payload and the exact pre-event public surface are separate caller/writer proofs.
 * No IO/state is changed and numeric seq order never stands in for actual surface order. */
export function readShutterReplacement(event: SessionEvent): ShutterReplacement | undefined {
  const message =
    event.type === 'user/message'
      ? event.data
      : event.type === 'system/message' ||
          event.type === 'developer/message' ||
          event.type === 'assistant/message' ||
          event.type === 'tool/result'
        ? event.data.message
        : undefined
  if (message === undefined) return undefined
  const carrier = readShutterCarrier(message)
  if (carrier === undefined) return undefined
  const seq = sequence(event.seq)
  const op = object(event.surfaceOp)
  fields(op, ['op', 'startSeq', 'endSeq'])
  if (op.op !== 'replace')
    throw new TypeError('Shutter carrier requires its actual replacement operation')
  const startSeq = sequence(op.startSeq)
  const endSeq = sequence(op.endSeq)
  const sources = event.sourceEventSeqs
  if (
    !Array.isArray(sources) ||
    sources.length === 0 ||
    Object.keys(sources).length !== sources.length ||
    Object.keys(sources).some((key, index) => key !== String(index))
  )
    throw new TypeError('Shutter replacement requires its dense actual source members')
  const seen = new Set<number>()
  for (const value of sources) {
    const source = sequence(value)
    if (source >= seq || seen.has(source))
      throw new TypeError('Shutter replacement requires unique earlier actual sources')
    seen.add(source)
  }
  if (startSeq !== sources[0] || endSeq !== sources.at(-1))
    throw new TypeError('Shutter replacement endpoints differ from its actual source order')
  return Object.freeze({
    ...carrier,
    startSeq,
    endSeq,
    sourceEventSeqs: Object.freeze([...sources]),
  })
}
