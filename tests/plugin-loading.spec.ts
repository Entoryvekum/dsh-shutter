import { fileURLToPath } from 'node:url'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runProfileSmoke } from './run-profile-smoke.js'

const builtPlugin = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const profilePatch = fileURLToPath(new URL('../profiles/shutter-smoke.patch.yml', import.meta.url))

it('loads the built package through a real DSH profile and shuts down cleanly', async () => {
  const result = await runProfileSmoke(builtPlugin, profilePatch)
  expect(result.exitCode).toBe(0)
  expect(result.reply).toEqual({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } } })
  expect(result.stdout.trim()).toBe(JSON.stringify(result.reply))
  expect(result.stderr).toBe('')
  expect(result).toMatchObject({ actualClose: true, stdoutEOF: true, stderrEOF: true })
  expect(result.adapter.streamCalls).toBe(0)
  await expect(stat(join(result.logs, 'home', 'shutter'))).rejects.toMatchObject({ code: 'ENOENT' })
  const runtime = JSON.parse(await readFile(join(result.logs, 'runtime.json'), 'utf8'))
  expect(Object.keys(runtime.graph)).toEqual(['dsh-agent', 'dsh-agent-loop', 'dsh-session', 'dsh-llm', 'dsh-session-format-v3-to-v4'])
  expect(fileURLToPath(result.adapter.llm)).toContain(runtime.graph['dsh-llm'])
})

it('propagates an invalid profile error instead of reporting successful startup', async () => {
  const invalidPatch = fileURLToPath(new URL('./fixtures/invalid-profile.patch.yml', import.meta.url))
  await expect(runProfileSmoke(builtPlugin, invalidPatch)).rejects.toMatchObject({ code: 1, actualClose: true,
    stderr: expect.stringMatching(/failed to parse overlay .*cordis\.patch\.yml: YAMLParseError: Flow sequence/) })
})

it.each([
  { reason: 'disabled Shutter', patch: '- id: shutter\n  disabled: true\n', linkPlugin: true, error: /sdk-jsonrpc-server \(required\)\s+shutter|agent-loop \(required\)\s+shutter/ },
  { reason: 'missing Shutter module', patch: undefined, linkPlugin: false, error: /failed to import: ModuleNotFoundError: Cannot find package 'dsh-shutter'/ },
  { reason: 'missing persistent Session source', patch: '- id: sessions\n  disabled: true\n', linkPlugin: true, error: /shutter[^\n]*\s+sessionPersistence/ },
  { reason: 'missing system prompt', patch: '- id: system-prompt\n  disabled: true\n', linkPlugin: true, error: /shutter[^\n]*\s+systemPrompt/ },
  { reason: 'invalid current tier shape', patch: '- id: shutter\n  config:\n    ui: false\n    rolloverPrices:\n      models:\n        fixed:\n          fixedCost: 3\n          tiers: []\n', linkPlugin: true, error: /TypeError: Price rule requires a complete dense tier array/ },
])('fails real CLI startup with $reason instead of activating the driver', async ({ patch, linkPlugin, error }) => {
  await expect(runProfileSmoke(builtPlugin, profilePatch, patch, linkPlugin)).rejects.toMatchObject({
    code: 1,
    actualClose: true,
    stdout: '',
    stderr: expect.stringMatching(error),
  })
})
