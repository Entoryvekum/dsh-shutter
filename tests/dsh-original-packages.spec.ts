import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const resolveFromHere = createRequire(import.meta.url)
const version = '0.3.0-rc.3'
// Entry bytes from the original npm artifacts already recorded in the upstream baseline.
// These are project dependencies, not a machine-local DSH directory or ignored hash baseline.
const entries = {
  'dsh-agent': '337db845f34d05255be899166299be01c56b0d92c46dddcf2b7f07eafafd6587',
  'dsh-agent-loop': '0fd3fdba8bc06c1b88e364495b93ee19809f6ea55eb9d00ab52268b2dc3c14d0',
  'dsh-session-store': '38f111e172b6cd403808462ee049be051b4a830f91070207002e509200f64451',
  'dsh-session-data': '9b8cf5a5573b11192bcbda982bb88677b44f72a306d4b573f4fbfc9da640bed7',
  'dsh-session': 'ccaca187d20608386bd1d1d0e6b6dbff0b34d78350d99f53abd126e551cc43f1',
  'dsh-llm': '12f852f21227ccd1fdff34d7bbb88a689a3a6cb513507449cc64fbb1b49848ac',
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
