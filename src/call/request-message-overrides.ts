import { isRecord, hasDeclaredFields, isSafeInteger } from '../validation.js'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { fixRequestMessages } from './request-message.js'
import {
  partitionRequestControlOverrides,
  readCallRequestControlOverrides,
} from './request-controls.js'
import type { RequestControlOverrides } from './request-controls.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type { JsonValue } from '../storage/primitives.js'

/** The one necessary changed middle at message boundaries; common prefix/suffix come from the
 * real historical source. Order inside insert remains actual data, not canonicalized render text. */
export interface RequestMessageDifference {
  readonly start: number
  readonly deleteCount: number
  readonly insert: readonly RequestMessage[]
}
export type RequestMessageOverrides = string | null
export interface ForegroundInputDifference {
  readonly messages: RequestMessageOverrides
  readonly controlOverrides: RequestControlOverrides
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Input difference requires an object')
  return value as Record<string, unknown>
}
function fields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (!hasDeclaredFields(value, required, optional)) {
    throw new TypeError('Unexpected or missing input-difference fields')
  }
}
function position(value: unknown): number {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid message-difference position')
  return value
}

/** Pure value comparison for the CURRENT strict RequestMessage domain. Canonical encoding is
 * used only for equality, never to rebuild actual messages: array order and raw arguments strings
 * remain exact. Control/tool schema equality has its separate order-preserving codec. */
function difference(
  base: readonly RequestMessage[],
  actual: readonly RequestMessage[],
): RequestMessageDifference | null {
  const left = base.map(canonicalJson)
  const right = actual.map(canonicalJson)
  let start = 0
  let suffix = 0
  while (start < left.length && start < right.length && left[start] === right[start]) start++
  while (
    suffix < left.length - start &&
    suffix < right.length - start &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]
  )
    suffix++
  if (start === left.length && start === right.length) return null
  return Object.freeze({
    start,
    deleteCount: left.length - start - suffix,
    insert: Object.freeze(actual.slice(start, actual.length - suffix)),
  })
}

/** Pure synchronous external ingress; no IDs, IO, accepted source, or completion is allocated.
 * Cost is both message vectors and their bytes; only the necessary changed middle is retained. */
export function createRequestMessageOverrides(
  base: unknown,
  actual: unknown,
): RequestMessageOverrides {
  const delta = difference(fixRequestMessages(base), fixRequestMessages(actual))
  return delta === null ? null : JSON.stringify(delta)
}

/** The sole current-format decoder. Alternate object forms, duplicate JSON keys, whitespace
 * encodings and empty no-op deltas are rejected rather than becoming compatibility branches. */
export function parseRequestMessageOverrides(value: unknown): RequestMessageDifference | null {
  if (value === null) return null
  if (typeof value !== 'string' || !value.isWellFormed())
    throw new TypeError('Message overrides require current JSON text or null')
  const source = object(JSON.parse(value) as unknown)
  fields(source, ['start', 'deleteCount', 'insert'])
  const start = position(source.start)
  const deleteCount = position(source.deleteCount)
  const insert = fixRequestMessages(source.insert)
  if (deleteCount === 0 && insert.length === 0)
    throw new TypeError('Message difference cannot be an empty no-op')
  const result = Object.freeze({ start, deleteCount, insert })
  if (JSON.stringify(result) !== value)
    throw new TypeError('Message overrides are not in the current lossless encoding')
  return result
}

/** Pure reconstruction against the promised real base. Necessity uses the SAME value comparison
 * as construction; a redundant/different cut cannot disguise a full recoverable request copy.
 * Append in order without argument spread, so long legal histories have no V8 argument limit. */
export function restoreRequestMessages(
  base: unknown,
  overrides: RequestMessageOverrides,
): readonly RequestMessage[] {
  const fixed = fixRequestMessages(base)
  const delta = parseRequestMessageOverrides(overrides)
  if (delta === null) return fixed
  if (delta.start > fixed.length || delta.deleteCount > fixed.length - delta.start)
    throw new Error('Message difference escapes its real historical input')
  const result = fixed.slice(0, delta.start)
  for (const message of delta.insert) result.push(message)
  for (let index = delta.start + delta.deleteCount; index < fixed.length; index++)
    result.push(fixed[index]!)
  const needed = difference(fixed, result)
  if (
    needed === null ||
    needed.start !== delta.start ||
    needed.deleteCount !== delta.deleteCount ||
    canonicalJson(needed.insert) !== canonicalJson(delta.insert)
  )
    throw new Error('Message difference redundantly copies recoverable historical input')
  return Object.freeze(result)
}

/** Pure foreground slot construction from the ONE actual-vs-historical control delta. Scalar
 * differences stay in generationOptions; only tools/history join the necessary message delta. */
export function createForegroundInputOverride(
  base: unknown,
  actual: unknown,
  controls: RequestControlOverrides,
): JsonValue {
  const messages = createRequestMessageOverrides(base, actual)
  const { controlOverrides } = partitionRequestControlOverrides(controls)
  const result: { [key: string]: JsonValue } = {}
  if (messages !== null) result.messages = messages
  if (controlOverrides !== null) result.controlOverrides = controlOverrides
  return Object.keys(result).length === 0 ? null : Object.freeze(result)
}

/** Pure foreground input-override container ingress. Controls keep the sole existing parser;
 * arbitrary strings/objects cannot be interpreted as messages or full request bodies. Necessity
 * against historical defaults/source belongs to restoreRequestControls/restoreRequestMessages. */
export function readForegroundInputOverride(value: unknown): ForegroundInputDifference {
  if (value === null) return Object.freeze({ messages: null, controlOverrides: null })
  canonicalJson(value)
  const source = object(structuredClone(value))
  fields(source, [], ['messages', 'controlOverrides'])
  if (Object.keys(source).length === 0)
    throw new TypeError('An unchanged foreground input override must be null')
  if (Object.hasOwn(source, 'messages') && typeof source.messages !== 'string')
    throw new TypeError('A present messages slot requires necessary codec text')
  const messages = Object.hasOwn(source, 'messages') ? (source.messages as string) : null
  parseRequestMessageOverrides(messages)
  const controlOverrides = readCallRequestControlOverrides({
    kind: 'foreground',
    generationOptions: {},
    inputOverride: source,
  })
  return Object.freeze({ messages, controlOverrides })
}
