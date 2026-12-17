/** Structural record only: class and null/custom prototypes remain legal. Pure validation. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Pure legacy field predicate: enumerable count and required own membership are separate. */
export function hasOwnFieldsWithEnumerableCount(value: object, names: readonly string[]): boolean {
  return (
    Object.keys(value).length === names.length && !names.some((name) => !Object.hasOwn(value, name))
  )
}

/** Pure declared-field check: required own fields precede the enumerable allowlist read. */
export function hasDeclaredFields(
  value: object,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  return (
    !required.some((key) => !Object.hasOwn(value, key)) &&
    !Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
}

/** Compare the existing key-string encoding; do not normalize or alter the supplied object. */
export function hasSortedEnumerableKeys(value: object, expected: string): boolean {
  return Object.keys(value).sort().join(',') === expected
}

/** Pure enumerable-index check; retain both original key reads and their native exceptions. */
export function isDenseArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    Object.keys(value).length === value.length &&
    !Object.keys(value).some((key, index) => key !== String(index))
  )
}

/** Pure numeric predicate. The caller owns the minimum and original negative-zero policy. */
export function isSafeInteger(
  value: unknown,
  minimum: number,
  negativeZero: 'allow' | 'reject',
): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !(value < minimum) &&
    (negativeZero === 'allow' || !Object.is(value, -0))
  )
}

/** Existing lowercase hex regex only; no hash/source authentication or additional length gate. */
export function isLowerHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/** Existing lexical regex only. Canonical base64url bytes remain the caller's separate proof. */
export function isBase64url43(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}
