import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const execute = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/check-local-dsh-integrity.mjs', import.meta.url))
const packages = [
  'dsh',
  'dsh-agent',
  'dsh-agent-loop',
  'dsh-session',
  'dsh-session-data',
  'dsh-session-store',
  'dsh-session-data-persisted',
  'dsh-llm',
  'dsh-session-format-v3-to-v4',
]

/** Self-contained CLI fixture. No developer installation, ignored directory or network is required. */
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-local-hash-'))
  for (const name of packages) {
    const root = join(directory, 'node_modules', '@deepseek-ai', name)
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: `@deepseek-ai/${name}`,
        version: '0.3.0-rc.3',
        exports: { './package.json': './package.json' },
      }),
    )
    await writeFile(join(root, 'lib', 'index.js'), `// self-contained ${name} fixture\n`)
  }
  const root = join(directory, 'node_modules', '@deepseek-ai', 'dsh')
  const baseline = join(directory, 'local-state', 'baseline.json')
  const run = (...args: string[]) => execute(process.execPath, [script, ...args])
  return {
    directory,
    root,
    baseline,
    run,
    async dispose() {
      await rm(directory, { recursive: true, force: true })
    },
  }
}

describe('local DSH integrity command without a local DSH installation', () => {
  it.each(['dsh', 'dsh-agent'])('rejects a baseline through a directory alias into protected %s before making missing directories', async name => {
    const f = await fixture()
    const protectedRoot = join(dirname(f.root), name)
    const alias = join(f.directory, 'protected-alias')
    try {
      await symlink(protectedRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
      const before = await readdir(protectedRoot)
      await expect(f.run('capture', '--directory', f.root, '--baseline', join(alias, 'missing', 'baseline.json')))
        .rejects.toThrow('outside')
      expect(await readdir(protectedRoot)).toEqual(before)
    } finally { await f.dispose() }
  })

  it('creates an exclusive baseline through an outside alias using its real existing ancestor', async () => {
    const f = await fixture(), outside = join(f.directory, 'outside'), alias = join(f.directory, 'outside-alias')
    try {
      await mkdir(outside)
      await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir')
      const baseline = join(alias, 'new', 'nested', 'baseline.json')
      const result = JSON.parse((await f.run('capture', '--directory', f.root, '--baseline', baseline)).stdout)
      expect(result.baseline).toBe(join(await realpath(outside), 'new', 'nested', 'baseline.json'))
      expect(JSON.parse((await f.run('verify', '--baseline', baseline)).stdout).status).toBe('unchanged')
      await expect(f.run('capture', '--directory', f.root, '--baseline', baseline)).rejects.toThrow('EEXIST')
    } finally { await f.dispose() }
  })

  it('checks bytes across the actual resolved roots and ignores timestamp-only changes', async () => {
    const f = await fixture()
    try {
      await f.run('capture', '--directory', f.root, '--baseline', f.baseline)
      const contents = await readFile(join(f.root, 'lib', 'index.js'), 'utf8')
      await utimes(join(f.root, 'lib', 'index.js'), 1, 1)
      expect(JSON.parse((await f.run('verify', '--baseline', f.baseline)).stdout).status).toBe(
        'unchanged',
      )
      const hoisted = join(dirname(f.root), 'dsh-agent', 'lib', 'index.js')
      await writeFile(hoisted, 'unexpected SDK modification\n')
      const failure = await f
        .run('verify', '--baseline', f.baseline)
        .catch((cause) => cause as { code: number; stdout: string })
      expect(failure).toMatchObject({ code: 1 })
      expect(JSON.parse(failure.stdout).changes).toContainEqual({
        root: 'dsh-agent',
        path: 'lib/index.js',
        kind: 'modified',
      })
      expect(await readFile(join(f.root, 'lib', 'index.js'), 'utf8')).toBe(contents)
    } finally {
      await f.dispose()
    }
  })

  it('detects additions/removals and refuses to rebaseline or write into the protected tree', async () => {
    const f = await fixture()
    try {
      await expect(
        f.run('capture', '--directory', f.root, '--baseline', join(f.root, 'baseline.json')),
      ).rejects.toThrow('outside')
      await f.run('capture', '--directory', f.root, '--baseline', f.baseline)
      await expect(
        f.run('capture', '--directory', f.root, '--baseline', f.baseline),
      ).rejects.toThrow('EEXIST')
      await rm(join(f.root, 'lib', 'index.js'))
      await writeFile(join(f.root, 'lib', 'unexpected.js'), 'added code')
      const failure = await f
        .run('verify', '--baseline', f.baseline)
        .catch((cause) => cause as { stdout: string })
      expect(JSON.parse(failure.stdout).changes).toEqual(
        expect.arrayContaining([
          { root: 'dsh', path: 'lib/index.js', kind: 'removed' },
          { root: 'dsh', path: 'lib/unexpected.js', kind: 'added' },
        ]),
      )
    } finally {
      await f.dispose()
    }
  })
})
