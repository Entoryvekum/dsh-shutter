import {
  hasOwnFieldsWithEnumerableCount,
  isDenseArray,
  isRecord,
  isSafeInteger,
} from '../validation.js'
import type { JsonValue } from './types.js'

/** Validate a structural object at the public content boundary. */
export function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError('expected an object')
  }
  return value as Record<string, unknown>
}

/** Require an actual string instead of coercing missing content or identities. */
export function string(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed())
    throw new TypeError('expected a well-formed string')
  return value
}

/** Detach a schema, rejecting values JSON would silently discard or rewrite. */
export function copyJson(value: unknown, ancestors = new Set<object>()): JsonValue {
  if (typeof value === 'string') return string(value)
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('schema must contain acyclic JSON values')
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('schema must contain plain JSON objects')
  }
  // serde_json rejects 128 nested containers. The deepest wire path (inspect,
  // inputs[], input, context, input[], developer, tools[], declaration) owns eight.
  if (ancestors.size >= 128 - 8 - 1) throw new TypeError('schema exceeds native JSON depth')
  ancestors.add(value)
  const copied = Array.isArray(value)
    ? Array.from(value, (item) => copyJson(item, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [string(key), copyJson(item, ancestors)]),
      )
  ancestors.delete(value)
  return copied
}

export function array(value: unknown): unknown[] {
  if (!isDenseArray(value)) {
    throw new TypeError('expected a dense array')
  }
  return value as unknown[]
}

export function identifier(value: unknown): string {
  const result = string(value)
  if (result.length === 0) throw new TypeError('inspection identifiers must not be empty')
  return result
}

export function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = object(value)
  if (!hasOwnFieldsWithEnumerableCount(result, keys))
    throw new TypeError('unexpected inspection fields')
  return result
}

export function integer(value: unknown): number {
  if (!isSafeInteger(value, 0, 'allow')) throw new TypeError('expected a nonnegative safe integer')
  return value
}
