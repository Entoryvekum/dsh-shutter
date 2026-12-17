import { createHash } from 'node:crypto'
import { types } from 'node:util'

/** Pure, lossless JSON validation and encoding; no getter, toJSON or implicit omission is evaluated. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>()
  function encode(item: unknown): string {
    if (item === null) return 'null'
    if (typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item)
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || Object.is(item, -0))
        throw new TypeError('JSON numbers must be finite and lossless')
      return JSON.stringify(item)
    }
    if (typeof item !== 'object') throw new TypeError('Value is not lossless JSON')
    if (types.isProxy(item)) throw new TypeError('JSON containers cannot be proxies')
    if (ancestors.has(item)) throw new TypeError('Cyclic JSON value')
    const array = Array.isArray(item)
    if (
      Object.getPrototypeOf(item) !== (array ? Array.prototype : Object.prototype) &&
      !(Object.getPrototypeOf(item) === null && !array)
    )
      throw new TypeError('JSON containers must be plain')
    ancestors.add(item)
    try {
      const keys = Reflect.ownKeys(item)
      if (keys.some((key) => typeof key !== 'string'))
        throw new TypeError('JSON cannot preserve symbol keys')
      const entries = Object.getOwnPropertyDescriptors(item)
      if (array) {
        const values = item as unknown[]
        if (keys.length !== values.length + 1)
          throw new TypeError('JSON arrays must be dense without extra properties')
        const encoded: string[] = []
        for (let index = 0; index < values.length; index++) {
          const descriptor = entries[String(index)]
          if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
            throw new TypeError('JSON arrays must contain enumerable data entries')
          }
          encoded.push(encode(descriptor.value))
        }
        return '[' + encoded.join(',') + ']'
      }
      // Direct member serialization is required: normal objects re-enumerate integer-like keys numerically.
      return (
        '{' +
        (keys as string[])
          .sort()
          .map((key) => {
            const descriptor = entries[key]!
            if (!descriptor.enumerable || !('value' in descriptor))
              throw new TypeError('JSON objects must contain enumerable data properties')
            return JSON.stringify(key) + ':' + encode(descriptor.value)
          })
          .join(',') +
        '}'
      )
    } finally {
      ancestors.delete(item)
    }
  }
  return encode(value)
}

/** Pure content identity for the complete validated event or payload, never a substitute for its source. */
export function canonicalJsonHash(value: unknown): {
  readonly json: string
  readonly hash: string
} {
  const json = canonicalJson(value)
  return Object.freeze({ json, hash: createHash('sha256').update(json, 'utf8').digest('hex') })
}
