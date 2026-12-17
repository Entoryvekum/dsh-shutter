import { describe, expect, it } from 'vitest'
import {
  hasDeclaredFields,
  hasOwnFieldsWithEnumerableCount,
  hasSortedEnumerableKeys,
  isBase64url43,
  isDenseArray,
  isLowerHex64,
  isRecord,
  isSafeInteger,
} from '../src/validation.js'

/** Catch even a thrown undefined without converting it into a missing-error sentinel. */
function caught(work: () => unknown): { thrown: boolean; cause?: unknown } {
  try { work(); return { thrown: false } }
  catch (cause: unknown) { return { thrown: true, cause } }
}

describe('structural objects and distinct own-field rules', () => {
  it('accepts structural class/null-prototype records without reading their contents', () => {
    class Row { get body(): never { throw new Error('body is not part of the shape check') } }
    expect(isRecord(new Row())).toBe(true)
    expect(isRecord(Object.create(null))).toBe(true)
    expect(isRecord(new Date(0))).toBe(true)
    for (const value of [null, undefined, [], 'record', 0, true, () => {}]) {
      expect(isRecord(value)).toBe(false)
    }
  })

  it('keeps K1 count-plus-own semantics distinct from K2 enumerable allowlisting', () => {
    const row = Object.defineProperty({ extra: 1 }, 'required', { value: 2, enumerable: false })
    expect(hasOwnFieldsWithEnumerableCount(row, ['required'])).toBe(true)
    expect(hasDeclaredFields(row, ['required'], [])).toBe(false)
    expect(hasDeclaredFields(row, ['required'], ['extra'])).toBe(true)
    expect(hasOwnFieldsWithEnumerableCount([1], ['0'])).toBe(true)
    expect(hasOwnFieldsWithEnumerableCount(row, ['required', 'extra'])).toBe(false)
  })

  it('does not substitute inherited fields for required own fields or reject ignored own metadata', () => {
    const inherited: object = Object.create({ required: true })
    expect(hasDeclaredFields(inherited, ['required'], [])).toBe(false)
    expect(hasOwnFieldsWithEnumerableCount(inherited, ['required'])).toBe(false)
    const row = Object.defineProperty({ required: null }, 'metadata', { value: undefined })
    Object.defineProperty(row, Symbol('metadata'), { value: false, enumerable: true })
    expect(hasDeclaredFields(row, ['required'], [])).toBe(true)
    expect(hasOwnFieldsWithEnumerableCount(row, ['required'])).toBe(true)
  })

  it('retains K1 count-before-own and K2 required-before-enumeration ordering', () => {
    const reads: string[] = []
    const row = new Proxy({}, {
      ownKeys() { reads.push('keys'); return [] },
      getOwnPropertyDescriptor(_target, name) { reads.push(`own:${String(name)}`); return undefined },
    })
    expect(hasOwnFieldsWithEnumerableCount(row, ['required'])).toBe(false)
    expect(reads).toEqual(['keys'])
    reads.length = 0
    expect(hasDeclaredFields(row, ['required'], [])).toBe(false)
    expect(reads).toEqual(['own:required'])
  })

  it('retains K3 sorted key-string behavior, including its existing delimiter ambiguity', () => {
    expect(hasSortedEnumerableKeys({ b: 1, a: 2 }, 'a,b')).toBe(true)
    expect(hasSortedEnumerableKeys({ 'a,b': 1 }, 'a,b')).toBe(true)
    expect(hasSortedEnumerableKeys({ a: 1, b: 2 }, 'b,a')).toBe(false)
    const row = Object.defineProperty({ a: 1 }, 'hidden', { value: 2 })
    Object.defineProperty(row, Symbol('hidden'), { value: 3 })
    expect(hasSortedEnumerableKeys(row, 'a')).toBe(true)
  })
})

describe('enumerable dense arrays without a stronger JSON contract', () => {
  it('accepts arrays independently of value types, prototype, index accessors and ignored metadata', () => {
    class ArrayRow extends Array<unknown> {}
    const row = new ArrayRow(1, undefined)
    let valueReads = 0
    Object.defineProperty(row, '0', { enumerable: true, get() { valueReads++; return 1 } })
    Object.defineProperty(row, 'hidden', { value: true })
    Object.defineProperty(row, Symbol('hidden'), { value: true, enumerable: true })
    expect(isDenseArray(row)).toBe(true)
    expect(valueReads).toBe(0)
    expect(isDenseArray([])).toBe(true)
  })

  it('rejects holes, missing enumerable indices, enumerable extra keys and array-like records', () => {
    const hidden = [1]
    Object.defineProperty(hidden, '0', { value: 1, enumerable: false })
    const extra = Object.assign([1], { extra: true })
    for (const value of [new Array(1), hidden, extra, { 0: 1, length: 1 }, null]) {
      expect(isDenseArray(value)).toBe(false)
    }
  })

  it('performs the original two key reads, and short-circuits after a bad first count', () => {
    let reads = 0
    const row = new Proxy([1], { ownKeys: target => { reads++; return Reflect.ownKeys(target) } })
    expect(isDenseArray(row)).toBe(true)
    expect(reads).toBe(2)
    reads = 0
    const extra = new Proxy(Object.assign([1], { extra: 2 }), {
      ownKeys: target => { reads++; return Reflect.ownKeys(target) },
    })
    expect(isDenseArray(extra)).toBe(false)
    expect(reads).toBe(1)
  })
})

describe('safe integer minimum and negative-zero policy', () => {
  it.each([0, -0])('leaves the exact zero value unchanged under the allow policy: %s', value => {
    expect(isSafeInteger(value, 0, 'allow')).toBe(true)
    expect(isSafeInteger(value, 0, 'reject')).toBe(!Object.is(value, -0))
    expect(isSafeInteger(value, 1, 'allow')).toBe(false)
  })

  it('preserves positive/signed minima and the existing comparison with a NaN minimum', () => {
    expect(isSafeInteger(1, 1, 'allow')).toBe(true)
    expect(isSafeInteger(-7, -Number.MAX_SAFE_INTEGER, 'reject')).toBe(true)
    expect(isSafeInteger(-Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 'reject')).toBe(true)
    expect(isSafeInteger(-1, 0, 'allow')).toBe(false)
    expect(isSafeInteger(3, NaN, 'reject')).toBe(true)
    expect(isSafeInteger(3, Infinity, 'reject')).toBe(false)
  })

  it.each([undefined, null, true, '1', 1n, NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'does not coerce unsafe or non-number input %#', value => {
      expect(isSafeInteger(value, -Number.MAX_SAFE_INTEGER, 'allow')).toBe(false)
    },
  )
})

describe('lexical digest formats without new source or canonical-byte authority', () => {
  it('keeps lowercase hex64 and base64url43 separate from hints and other encodings', () => {
    expect(isLowerHex64('abcdef0123456789'.repeat(4))).toBe(true)
    expect(isLowerHex64('A'.repeat(64))).toBe(false)
    expect(isLowerHex64('f'.repeat(63))).toBe(false)
    expect(isBase64url43('A_-'.repeat(14) + 'A')).toBe(true)
    expect(isBase64url43('A'.repeat(8))).toBe(false)
    expect(isBase64url43('A'.repeat(42) + '=')).toBe(false)
    expect(isBase64url43('界'.repeat(43))).toBe(false)
    expect(isLowerHex64(['a'.repeat(64)])).toBe(false)
    expect(isBase64url43(['A'.repeat(43)])).toBe(false)
  })

  it('keeps canonical padding-bit authority separate and rejects line terminators lexically', () => {
    const noncanonical = 'A'.repeat(42) + 'B'
    expect(isBase64url43(noncanonical)).toBe(true)
    expect(Buffer.from(noncanonical, 'base64url').toString('base64url')).not.toBe(noncanonical)
    expect(isBase64url43('A'.repeat(43) + '\n')).toBe(false)
    expect(isLowerHex64('f'.repeat(64) + '\n')).toBe(false)
  })
})

describe('native reflection failures remain the original failures', () => {
  it.each([new Error('ownKeys failed'), undefined])('does not swallow or replace a throwing trap %#', cause => {
    const row = new Proxy({}, { ownKeys(): never { throw cause } })
    const array = new Proxy([], { ownKeys(): never { throw cause } })
    for (const work of [
      () => hasOwnFieldsWithEnumerableCount(row, []),
      () => hasDeclaredFields(row, [], []),
      () => hasSortedEnumerableKeys(row, ''),
      () => isDenseArray(array),
    ]) {
      const result = caught(work)
      expect(result.thrown).toBe(true)
      expect(result.cause).toBe(cause)
    }
  })

  it('allows the native revoked-proxy TypeError to escape structural and dense checks', () => {
    const record = Proxy.revocable({}, {})
    const array = Proxy.revocable([], {})
    record.revoke()
    array.revoke()
    expect(() => isRecord(record.proxy)).toThrow(TypeError)
    expect(() => isDenseArray(array.proxy)).toThrow(TypeError)
  })
})
