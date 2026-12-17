import { isRecord, isSafeInteger } from '../validation.js'
import { AssistantStreamAccumulator, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type { JsonValue } from '../storage/primitives.js'
import { hasForegroundResponseEvidence, readForegroundUsage } from './foreground-billing.js'

/** Exact differences from the public expanded raw stream. Positions are before raw chunk indices,
 * including its exclusive end; the chunks themselves are actual observed response material. */
export interface ForegroundResponseDifference {
  readonly removedRawChunkIndices: readonly number[]
  readonly insertions: readonly {
    readonly beforeRawChunkIndex: number
    readonly chunks: readonly JsonValue[]
  }[]
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Response difference requires objects')
  return value as Record<string, unknown>
}
function fields(value: Record<string, unknown>, names: readonly string[]): void {
  const keys = Object.keys(value)
  if (keys.length !== names.length || keys.some((key) => !names.includes(key)))
    throw new TypeError('Unexpected response difference fields')
}
function index(value: unknown): number {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid response chunk position')
  return value
}

/** Pure boundary validation; counting/provider completeness remain separate domain decisions. */
function chunk(value: JsonValue): StreamChunk {
  const source = record(value)
  const type = source.type
  if (typeof type !== 'string') throw new TypeError('Response chunk requires its actual type')
  if (
    type === 'text-delta' ||
    type === 'reasoning-delta' ||
    type === 'tool-call-delta' ||
    type === 'block-start' ||
    type === 'block-end'
  )
    index(source.index)
  switch (type) {
    case 'text-delta':
    case 'reasoning-delta':
      if (typeof source.text !== 'string') throw new TypeError('Response delta requires text')
      break
    case 'tool-call-delta':
      if (
        typeof source.id !== 'string' ||
        typeof source.argumentsDelta !== 'string' ||
        (source.name !== undefined && typeof source.name !== 'string')
      )
        throw new TypeError('Invalid actual tool delta')
      break
    case 'block-start':
      if (typeof source.blockType !== 'string' || source.blockType.length === 0)
        throw new TypeError('Response start requires a block type')
      break
    case 'block-end': {
      const block = record(source.block)
      if (typeof block.type !== 'string' || block.type.length === 0)
        throw new TypeError('Response end requires a block')
      if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text !== 'string')
        throw new TypeError('Response block requires text')
      if (
        block.type === 'tool-call' &&
        (typeof block.id !== 'string' ||
          typeof block.name !== 'string' ||
          typeof block.arguments !== 'string')
      )
        throw new TypeError('Invalid response tool-call block')
      break
    }
    case 'usage':
      record(source.usage)
      break
    case 'finish':
      if (typeof record(source.reason).kind !== 'string')
        throw new TypeError('Response finish requires its real reason')
      break
    default:
      throw new TypeError('Unsupported response chunk')
  }
  // Public accumulator snapshots/freezes the same lossless protocol without inventing a response.
  return new AssistantStreamAccumulator().push({ time: 0, chunk: value as unknown as StreamChunk })
    .chunk
}

/** Pure actual public response reconstruction; provider usage is separately read from raw.
 * Response differences retain only observations missing from the genuine DSH stream. */
function readResponseMaterial(
  raw: SessionEvent | null,
  payload: JsonValue | null,
): readonly StreamChunk[] {
  if (raw !== null && raw.type !== 'assistant/message' && raw.type !== 'assistant/attempt')
    throw new TypeError('Foreground response requires an assistant settlement')
  const base =
    raw === null ||
    (raw.type !== 'assistant/message' && raw.type !== 'assistant/attempt') ||
    raw.data.stream === undefined
      ? []
      : expandAssistantStream(raw.data.stream).map((value) => value.chunk)
  const fixed = payload === null ? null : (JSON.parse(canonicalJson(payload)) as JsonValue)
  const material = fixed === null ? null : record(fixed)
  if (
    material !== null &&
    (Object.hasOwn(material, 'responseEvidence') ||
      Object.hasOwn(material, 'providerUsageDifference'))
  )
    throw new TypeError('Unsupported private foreground response evidence')
  if (material === null || !Object.hasOwn(material, 'responseDifference'))
    return Object.freeze(base)
  const difference = record(material.responseDifference)
  fields(difference, ['removedRawChunkIndices', 'insertions'])
  if (!Array.isArray(difference.removedRawChunkIndices) || !Array.isArray(difference.insertions))
    throw new TypeError('Response difference requires arrays')
  const removed = new Set<number>()
  let previous = -1
  for (const value of difference.removedRawChunkIndices) {
    const position = index(value)
    if (position <= previous || position >= base.length)
      throw new TypeError('Response removal indices must be ordered, unique and in range')
    removed.add(position)
    previous = position
  }
  const insertions = new Map<number, readonly StreamChunk[]>()
  previous = -1
  for (const value of difference.insertions) {
    const insertion = record(value)
    fields(insertion, ['beforeRawChunkIndex', 'chunks'])
    const position = index(insertion.beforeRawChunkIndex)
    if (
      position <= previous ||
      position > base.length ||
      !Array.isArray(insertion.chunks) ||
      insertion.chunks.length === 0
    ) {
      throw new TypeError('Response insertions must be ordered, unique and within the raw boundary')
    }
    insertions.set(
      position,
      insertion.chunks.map((value) => chunk(value as JsonValue)),
    )
    previous = position
  }
  const result: StreamChunk[] = []
  for (let position = 0; position <= base.length; position++) {
    for (const value of insertions.get(position) ?? []) result.push(value)
    if (position < base.length && !removed.has(position)) result.push(base[position]!)
  }
  return Object.freeze(result)
}

export interface ActualForegroundResponse {
  readonly chunks: readonly StreamChunk[]
  /** DSH's settled raw usage only; absent raw/sample remains unknown. */
  readonly usage: TokenUsage | undefined
  /** Actual response evidence alone; foreground H additionally requires real raw. */
  readonly hasBillingEvidence: boolean
}

/** Pure authority shared by live acceptance, cold reads and fork. Public differences can
 * restore local output and response qualification, but never invent a raw provider sample. */
export function readActualForegroundResponse(
  raw: SessionEvent | null,
  payload: JsonValue | null,
): ActualForegroundResponse {
  const chunks = readResponseMaterial(raw, payload)
  const usage = raw === null ? undefined : readForegroundUsage(raw)
  return Object.freeze({
    chunks,
    usage,
    hasBillingEvidence: hasForegroundResponseEvidence(chunks, usage),
  })
}

/** Pure consistency over the sole actual decoder result. Observation and H remain separate:
 * the caller still needs a real raw endpoint for H, and historical NULL is never rewritten. */
export function validateForegroundTermination(
  actual: ActualForegroundResponse,
  pullObserved: boolean | null,
): boolean {
  if (pullObserved !== true && pullObserved !== false && pullObserved !== null)
    throw new TypeError('Actual pull observation must be explicit')
  const observed =
    actual.hasBillingEvidence ||
    actual.usage !== undefined ||
    actual.chunks.some((chunk) => chunk.type === 'usage')
  if (pullObserved === false && observed)
    throw new TypeError('Observed provider response contradicts a no-pull termination')
  return observed
}
