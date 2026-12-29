import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const resolveFromHere = createRequire(import.meta.url)
const version = '0.4.0-rc.1'
// Entry bytes from the original npm artifacts already recorded in the upstream baseline.
// These are project dependencies, not a machine-local DSH directory or ignored hash baseline.
const entries = {
  'dsh-agent': 'e233ddc25a2a04da302c31cdbfdc008a2e0ec32149305203b0a4befd0e7d2d06',
  'dsh-agent-loop': 'cdaa75fcde86dc1e6b7380862b8d38257114bef24338096434b9c570e4058b6c',
  'dsh-session-store': '2b8945fa340e3b22fe29b2c28d9786affc3d1a2cfef283b4affa6ca627f2e2c6',
  'dsh-session-data': 'e855af0d462880a939c00ac4d70b073e7dd3ec09da9bf535d7f89b5a341a10a0',
  'dsh-session': '4fd9e351238c1493a1adbdb7f714f8094a333c8e8e57464f271e3a75b7acd0f8',
  'dsh-llm': 'b23434626938745477f239bec0910eacf9fc935853a08340fd0f5ba4014a9614',
  'dsh-session-format-v3-to-v4': '9e643199d522a4fb729fe512fe60216c49cc9066ac7829590ddf27d2264e4817',
}

describe('unmodified project SDK packages and the actual module graph', () => {
  it.each(Object.entries(entries))(
    'loads original %s version and bytes without withdrawn exports',
    async (name, hash) => {
      const key = '@deepseek-ai/' + name,
        manifest = resolveFromHere(key + '/package.json') as { version: string }
      expect(manifest.version).toBe(version)
      expect(
        createHash('sha256')
          .update(readFileSync(resolveFromHere.resolve(key)))
          .digest('hex'),
      ).toBe(hash)
      const actual = await import(key)
      expect(
        Object.keys(actual).filter((key) =>
          /STORAGE_CONTRACT|SESSION_MODEL_CONTEXT_CONTRACT|LlmStreamCleanup|LLM_STREAM_CLEANUP|copyLlmStreamChunk|observeLlmStreamCleanup|projectAgentModelContext|systemSurfaceReplacementProtocol/.test(
            key,
          ),
        ),
      ).toEqual([])
    },
  )

  it.each([
    ['dsh-agent-loop', 'dsh-agent'],
    ['dsh-agent-loop', 'dsh-session'],
    ['dsh-agent-loop', 'dsh-llm'],
    ['dsh-agent', 'dsh-session'],
    ['dsh-agent', 'dsh-llm'],
    ['dsh-session', 'dsh-llm'],
    ['dsh-session-store', 'dsh-session'],
    ['dsh-session-store', 'dsh-session-data'],
    ['dsh-session-data-persisted', 'dsh-session-data'],
    ['dsh-agent-loop', 'dsh-session-store'],
    ['dsh-session-persistence-jsonl', 'dsh-session-format-v3-to-v4'],
    ['dsh-session-persistence-jsonl', 'dsh-session'],
  ])('resolves %s → %s to the same installed module', (consumer, dependency) => {
    const fromConsumer = createRequire(resolveFromHere.resolve('@deepseek-ai/' + consumer))
    const name = '@deepseek-ai/' + dependency
    expect(realpathSync(fromConsumer.resolve(name))).toBe(
      realpathSync(resolveFromHere.resolve(name)),
    )
  })

  it('locks original registry artifacts and ships no SDK vendor assembly', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
    for (const name of Object.keys(entries)) {
      const key = '@deepseek-ai/' + name,
        installed = lock.packages['node_modules/' + key]
      expect(manifest.peerDependencies[key]).toBe(version)
      expect(manifest.devDependencies[key]).toBe(version)
      expect(manifest.overrides[key]).toBeUndefined()
      expect(installed.version).toBe(version)
      expect(installed.resolved).toBe(`https://registry.npmjs.org/${key}/-/${name}-${version}.tgz`)
      expect(installed.integrity).toMatch(/^sha512-/)
    }
    expect(
      manifest.files.some(
        (path: string) => path.startsWith('vendor/') || path === 'NOTICE-DSH.txt',
      ),
    ).toBe(false)
  })
})
