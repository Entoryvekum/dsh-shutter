import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { expect, it } from 'vitest'

const binary = nativeArtifacts.meter.executablePath
const tokenizer = nativeArtifacts.meter.tokenizerPath
const fixture = JSON.parse(await readFile(new URL('./fixtures/deepseek-meter-cases.json', import.meta.url), 'utf8')) as {
  recipe_revision: string
  tokenizer_sha256: string
  cases: { name: string; input: unknown; tokens: number; token_ids_sha256: string }[]
}

it('pins the documented tokenizer bytes used to generate the official reference', async () => {
  expect(createHash('sha256').update(await readFile(tokenizer)).digest('hex')).toBe(fixture.tokenizer_sha256)
})

it.each(fixture.cases)('matches the official recipe token count for $name', ({ input, tokens }) => {
  const source = JSON.stringify(input)
  const result = spawnSync(binary, ['--tokenizer', tokenizer], { input: source + '\n', encoding: 'utf8', timeout: 10_000 })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  expect(result.stdout).toBe(JSON.stringify({ tokens }) + '\n')
  expect(JSON.stringify(input)).toBe(source)
})

it('processes successive contexts independently and returns a result before stdin closes', async () => {
  const child = spawn(binary, ['--tokenizer', tokenizer], { stdio: 'pipe' })
  const lines = createInterface({ input: child.stdout })
  const iterator = lines[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  try {
    const first = fixture.cases[0]
    const tools = fixture.cases.find(context => context.name === 'reasoning tool call and result')
    if (first === undefined || tools === undefined) throw new Error('Missing reference contexts')
    for (const context of [first, tools, first]) {
      child.stdin.write(JSON.stringify(context.input) + '\n')
      expect(await iterator.next()).toMatchObject({ done: false, value: JSON.stringify({ tokens: context.tokens }) })
    }
    child.stdin.end()
    expect(await exit).toBe(0)
    expect(stderr).toBe('')
  } finally { lines.close(); if (child.exitCode === null) child.kill(); await exit }
})

it('reports identity conflicts per line without losing subsequent readings', () => {
  const call = { type: 'function_call', call_id: 'x', name: 'read', arguments: '{}' }
  const output = { type: 'function_call_output', call_id: 'x', output: [] }
  const input = [[call], [call, call], [{ ...call, call_id: '' }], [output, output],
    [{ ...call, arguments: '{' }], [{ ...call, arguments: '[]' }], [call]]
  const result = spawnSync(binary, ['--tokenizer', tokenizer], {
    input: input.map(items => JSON.stringify({ input: items }) + '\n').join(''), encoding: 'utf8', timeout: 10_000,
  })
  expect(result.status).toBe(0)
  expect(result.stderr).toBe('')
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line) as unknown)
  const success = { tokens: expect.any(Number) }
  const failure = { inputError: expect.stringContaining('call_id') }
  expect(replies).toEqual([success, failure, failure, failure, success, success, replies[0]])
})

it('keeps prior results but exits at the first invalid line without measuring later input', () => {
  const context = fixture.cases[0]
  if (context === undefined) throw new Error('Missing reference context')
  const source = JSON.stringify(context.input)
  const result = spawnSync(binary, ['--tokenizer', tokenizer], {
    input: source + '\n{"input":[],"provider":"other"}\n' + source + '\n', encoding: 'utf8', timeout: 10_000,
  })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe(JSON.stringify({ tokens: context.tokens }) + '\n')
  expect(result.stderr).toContain('unsupported field: provider')
})

it.each([
  { name: 'missing input', input: {} },
  { name: 'null input', input: { input: null } },
  { name: 'empty input item array', input: { input: [] } },
  { name: 'provider routing', input: { input: 'hello', provider: 'other' } },
  { name: 'provider model selection', input: { input: 'hello', model: 'another-model' } },
  { name: 'remote conversation', input: { input: [], previous_response_id: 'remote' } },
  { name: 'unknown message role', input: { input: [{ role: 'unknown', content: 'hello' }] } },
  { name: 'unrecognized input item', input: { input: [{ type: 'web_search_call' }] } },
  { name: 'encrypted reasoning', input: { input: [{ type: 'reasoning', encrypted_content: 'opaque' }] } },
  { name: 'incomplete plaintext reasoning', input: { input: [{ type: 'reasoning' }] } },
  { name: 'image', input: { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.invalid/image.png' }] }] } },
  { name: 'file placeholder', input: { input: [{ role: 'user', content: [{ type: 'input_file' }] }] } },
  { name: 'unknown content block', input: { input: [{ role: 'user', content: [{ type: 'new-block', text: 'must not vanish' }] }] } },
  { name: 'unknown reasoning field', input: { input: 'hello', reasoning: { wrong_effort: 'max' } } },
  { name: 'unknown tool field', input: { input: 'hello', tools: [{ type: 'function', name: 'read', parameters: {}, unknown: true }] } },
  { name: 'missing tool parameter schema', input: { input: 'hello', tools: [{ type: 'function', name: 'read' }] } },
  { name: 'server-side tools', input: { input: 'hello', tools: [{ type: 'web_search' }] } },
  { name: 'non-string tool arguments', input: { input: [{ type: 'function_call', call_id: 'c', name: 'read', arguments: [] }] } },
  { name: 'silently ignored output schema', input: { input: 'hello', text: { format: { type: 'json_schema' } } } },
  { name: 'required tool choice while thinking', input: { input: 'read', tools: [{ type: 'function', name: 'read', parameters: {} }], tool_choice: 'required' } },
])('rejects $name instead of returning an incomplete count', ({ input }) => {
  const result = spawnSync(binary, ['--tokenizer', tokenizer], { input: JSON.stringify(input) + '\n', encoding: 'utf8', timeout: 10_000 })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
  expect(result.stderr.length).toBeGreaterThan(0)
})

it.each(['\n', 'not-json\n', '[]\n', '{"input":\n'])('rejects malformed JSONL %j', (input) => {
  const result = spawnSync(binary, ['--tokenizer', tokenizer], { input, encoding: 'utf8', timeout: 10_000 })
  expect(result.status).toBe(2)
  expect(result.stdout).toBe('')
})

it('rejects missing or modified tokenizer files before consuming any input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-tokenizer-'))
  try {
    const changed = join(directory, 'changed.json')
    await writeFile(changed, Buffer.concat([await readFile(tokenizer), Buffer.from(' ')]))
    for (const path of [join(directory, 'missing.json'), changed]) {
      const result = spawnSync(binary, ['--tokenizer', path], { input: '{"input":"hello"}\n', encoding: 'utf8', timeout: 10_000 })
      expect(result.status).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr.length).toBeGreaterThan(0)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
