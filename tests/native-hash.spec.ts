import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'

const options = nativeArtifacts.meter
const vectors = JSON.parse(await readFile(new URL('./fixtures/blake3-cases.json', import.meta.url), 'utf8')) as {
  cases: { input_len: number; hash: string }[]
}
let meter: ContextMeter
beforeAll(() => { meter = new ContextMeter(options) })
afterAll(async () => { await meter.dispose() })

describe('Rust BLAKE3 through the shared JSONL process', () => {
  // The official i % 251 byte inputs are valid UTF-8 through length 128.
  it.each(vectors.cases.filter(item => item.input_len <= 128))('matches official unkeyed vector $input_len', async item => {
    const input = String.fromCharCode(...Array.from({ length: item.input_len }, (_, i) => i % 251))
    const hash = await meter.hash([input.slice(0, 32), input.slice(32, 64), input.slice(64)])
    expect(Buffer.from(hash, 'base64url').toString('hex')).toBe(item.hash)
    expect(hash).toHaveLength(43)
    expect(hash).not.toContain('=')
  })

  it('concatenates UTF-8 parts across blocks and tree chunks without inheriting earlier requests', async () => {
    const text = '中文é👩🏽‍💻\n'.repeat(3000)
    const points = Array.from(text)
    const parts = Array.from({ length: Math.ceil(points.length / 97) }, (_, i) => points.slice(i * 97, (i + 1) * 97).join(''))
    const whole = await meter.hash([text])
    // Independently prepared with the pinned official Rust crate on raw stdin,
    // outside Shutter's JSONL parser and serialization (reference kept in /tmp).
    expect(Buffer.from(whole, 'base64url').toString('hex')).toBe('d7fac966f0d94a526aab030f09782eeec9d7f3ac78b504071327763658f25a57')
    expect(await meter.hash(parts)).toBe(whole)
    expect(await meter.hash(['abc'])).toBe(Buffer.from('6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85', 'hex').toString('base64url'))
    expect(await meter.hash([text])).toBe(whole)
    expect(await meter.hash([])).toBe(Buffer.from(vectors.cases[0]!.hash, 'hex').toString('base64url'))
  })

  it('interleaves full counts, hashes and content counts in one process', async () => {
    const context = { messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }] }], tools: [] }
    const results = await Promise.all([meter.countRequest(context), meter.hash(['a', 'bc']), meter.countRange(context.messages)])
    expect(results).toEqual([31, Buffer.from('6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85', 'hex').toString('base64url'), 2])
  })

  it.each([null, {}, ['a', 1], ['\ud800'], new Array(1), Object.assign(new Array(1), { extra: 'a' })])('rejects malformed hash arguments %# before native dispatch', async parts => {
    await expect(meter.hash(parts as string[])).rejects.toThrow('hash parts')
    expect(await meter.hash(['abc'])).toHaveLength(43)
  })

  it.each([
    { op: 'sha256', parts: [] }, { op: 'blake3' }, { op: 'blake3', parts: 'abc' },
    { op: 'blake3', parts: [1] }, { op: 'blake3', parts: [null] },
    { op: 'blake3', parts: [], extra: true }, { op: 'blake3', parts: [], input: 'Hello' },
  ])('native rejects malformed operation %# and stops before later work', input => {
    const result = spawnSync(options.executablePath, ['--tokenizer', options.tokenizerPath], {
      input: `${JSON.stringify(input)}\n{"input":"Hello"}\n`, encoding: 'utf8', timeout: 10_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toBe('')
  })
})
