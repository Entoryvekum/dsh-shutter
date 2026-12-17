import { writeMeterScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'
import type { MeterContext } from '../src/measurement/context-meter.js'

const options = nativeArtifacts.meter
const tool = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })

async function controlled() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-prefix-'))
  const executablePath = join(directory, 'meter.mjs'), tokenizerPath = join(directory, 'config.json')
  const log = join(directory, 'inputs.jsonl'), permit = join(directory, 'permit'), pid = join(directory, 'pid')
  await writeMeterScript(executablePath)

  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(pid, '0')])
  await writeFile(tokenizerPath, JSON.stringify({ mode: 'controlled', log, permit, pid }))
  const meter = new ContextMeter({ executablePath, tokenizerPath })
  return { meter, async inputs(): Promise<unknown[]> {
    const text = (await readFile(log, 'utf8')).trim()
    return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as unknown)
  }, async allow(value: number) { await writeFile(permit, String(value)) }, async dispose() {
    try { await meter.dispose() } finally { await rm(directory, { recursive: true, force: true }) }
  } }
}

describe('independent full-recipe prefixes', () => {
  it.each([false, true])('retains the actual scaffold and fixed controls with tools=%s', async withTools => {
    const meter = new ContextMeter(options)
    try {
      for (const reasoningEffort of [undefined, 'none', 'high', 'max'] as const) {
        const prefix: MeterContext = { messages: [], tools: withTools ? [tool] : [],
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
        const empty = await meter.countPrefix(prefix)
        expect(empty).toBeGreaterThan(0)
        expect(empty).not.toBe(await meter.countRange([]))
        const nonempty = { ...prefix, messages: [user('你好\n\nactual prefix')] }
        expect(await meter.countPrefix(nonempty)).toBe(await meter.countRequest(nonempty))
        await expect(meter.countRequest(prefix)).rejects.toThrow('nonempty array')
        await expect(meter.inspect({ inputs: [{ id: 'not-an-actual-empty-request', context: prefix, blocks: [] }], comparisons: [] }))
          .rejects.toThrow('nonempty array')
      }
    } finally { await meter.dispose() }
  })

  it('does not equate an empty prefix or independent prefix length with B coverage and actual plan p', async () => {
    const meter = new ContextMeter(options)
    try {
      const prefix: MeterContext = { messages: [], tools: [tool], reasoningEffort: 'none' }
      const current = { ...prefix, messages: [user('unchanged words '.repeat(24) + 'long tail')] }
      const plan = { ...prefix, messages: [user('unchanged words '.repeat(24) + 'short')] }
      const result = await meter.inspect({ inputs: [
        { id: 'I', context: current, blocks: [{ id: 'first', messageIndices: [0] }] },
        { id: 'plan', context: plan, blocks: [] },
      ], comparisons: [{ id: 'actual-p', left: 'I', right: 'plan' }] })
      const independent = await meter.countPrefix(prefix), blockStart = result.inputs[0]!.blocks[0]!.start
      expect(independent).toBeGreaterThan(0)
      expect(independent).not.toBe(blockStart)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeGreaterThan(independent)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBeGreaterThan(blockStart!)
      expect(await meter.countPrefix({ messages: [], tools: [] })).toBeLessThan(independent)
    } finally { await meter.dispose() }
  })

  it('keeps a sent cancelled prefix in the same FIFO until the actual response arrives', async () => {
    const f = await controlled()
    try {
      const controller = new AbortController(), prefix = f.meter.countPrefix({ messages: [], tools: [] }, controller.signal)
      const cancelled = expect(prefix).rejects.toBe('cancel-prefix')
      const hash = f.meter.hash(['next'])
      await expect.poll(() => f.inputs()).toHaveLength(1)
      expect((await f.inputs())[0]).toEqual({ op: 'prefix', context: { input: [], tools: [] } })
      controller.abort('cancel-prefix'); await cancelled
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1)
      await expect.poll(() => f.inputs()).toHaveLength(2)
      expect((await f.inputs())[1]).toMatchObject({ op: 'blake3' })
      await f.allow(2); expect(await hash).toMatch(/^[A-Za-z0-9_-]{43}$/)
    } finally { await f.dispose() }
  })

  it('never sends a prefix cancelled while queued behind another actual input', async () => {
    const f = await controlled()
    try {
      const first = f.meter.countRequest({ messages: [user('11')], tools: [] }), controller = new AbortController()
      const prefix = f.meter.countPrefix({ messages: [], tools: [] }, controller.signal)
      const cancelled = expect(prefix).rejects.toBe('cancel-queued-prefix')
      const last = f.meter.countRequest({ messages: [user('22')], tools: [] })
      controller.abort('cancel-queued-prefix'); await cancelled
      await expect.poll(() => f.inputs()).toHaveLength(1)
      await f.allow(1); expect(await first).toBe(11)
      await expect.poll(() => f.inputs()).toHaveLength(2)
      expect((await f.inputs())[1]).toMatchObject({ input: [{ content: [{ text: '22' }] }] })
      await f.allow(2); expect(await last).toBe(22)
    } finally { await f.dispose() }
  })
})
