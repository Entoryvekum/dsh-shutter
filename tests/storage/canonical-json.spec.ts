import { describe, expect, it } from 'vitest'
import { canonicalJson, canonicalJsonHash } from '../../src/storage/core/canonical-json.js'

describe('lossless canonical JSON', () => {
  it('writes UTF-16 key order directly, including numeric-looking and supplementary keys', () => {
    expect(canonicalJson({ '2': 2, '10': 10, '\ue000': 'private', '😀': 'pair', a: 1.25 }))
      .toBe('{"10":10,"2":2,"a":1.25,"😀":"pair","":"private"}')
    expect(canonicalJson({ z: [{ b: 2, a: 1 }, false, null, 0] })).toBe('{"z":[{"a":1,"b":2},false,null,0]}')
  })

  it('hashes every persisted field, independently of object insertion order', () => {
    const event = { type: 'message', seq: 0, time: 1.5, data: { content: 'body' }, plugin: { owner: 'x' } }
    expect(canonicalJsonHash(event)).toEqual(canonicalJsonHash({ plugin: { owner: 'x' }, data: { content: 'body' }, time: 1.5, seq: 0, type: 'message' }))
    for (const changed of [{ ...event, type: 'other' }, { ...event, seq: 1 }, { ...event, time: 2 },
      { ...event, data: { content: 'changed' } }, { ...event, plugin: { owner: 'y' } }]) {
      expect(canonicalJsonHash(changed).hash).not.toBe(canonicalJsonHash(event).hash)
    }
    const shared = { value: 1 }
    expect(canonicalJson([shared, shared])).toBe('[{"value":1},{"value":1}]')
  })

  it('rejects omissions, conversions, accessors and cycles without executing user code', () => {
    let touched = false
    const getter = Object.defineProperty({}, 'value', { enumerable: true, get() { touched = true; return 1 } })
    const cycle: unknown[] = []; cycle.push(cycle)
    const proxy = new Proxy({}, { ownKeys() { touched = true; return [] } })
    for (const value of [undefined, NaN, Infinity, -Infinity, -0, 1n, Symbol('x'), () => 1, new Date(), new Number(1),
      { value: undefined }, { [Symbol('key')]: 1 }, Object.defineProperty({}, 'secret', { value: 1 }),
      { toJSON() { touched = true; return {} } }, getter, proxy, [, 1], Object.assign([1], { extra: 2 }), cycle]) {
      expect(() => canonicalJson(value)).toThrow(TypeError)
    }
    expect(touched).toBe(false)
  })
})
