import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { fixtureDirectory } from './fixture-directory.js'

// Each case owns a disposable Git repository. No changes to the real branch,
// configured remotes, working files or developer identity are needed.
function repository() {
  const cwd = mkdtempSync(join(fixtureDirectory, 'publish-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const check = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('scripts/check-public-release.mjs'), ...args], {
      cwd,
      env,
      encoding: 'utf8',
    })
  git('init', '-q')
  const save = (path: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), 'fixture')
    git('add', '--force', '--', path)
  }
  const commit = (...parents: string[]) => {
    const id = git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      git('write-tree'),
      ...parents.flatMap((id) => ['-p', id]),
      '-m',
      'fixture',
    )
    git('update-ref', 'refs/heads/release/public', id)
    return id
  }
  return { check, git, save, commit }
}

it('requires an explicit release target but allows ordinary checkouts without a public branch', () => {
  const { check, save, commit } = repository()
  expect(check().status).not.toBe(0)
  expect(check('--if-present').status).toBe(0)
  save('docs/current/design.md')
  const root = commit()
  save('prompt/system.md')
  save('tests/fixtures/previous-schema.json')
  const next = commit(root)
  save('docs/current/status.md')
  expect(check().stdout).toContain('Checked 2 public commit(s) through ' + next)
})

it.each([
  'docs/current/status.md',
  'docs/archive/private.md',
  'prompt/local.md',
  'data/log/run.md',
  'tests/.env',
  'tests/fixtures/previous-schema-local.json',
  'dist/index.js',
  'unexpected.txt',
])('rejects %s even when deleted before release', (path) => {
  const { check, git, save, commit } = repository()
  save('README.md')
  save(path)
  const leaked = commit()
  git('update-index', '--force-remove', '--', path)
  commit(leaked)
  const result = check('--if-present')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(leaked + ': ' + JSON.stringify(path))
})

it('rejects a merge with a clean tree and two parents', () => {
  const { check, save, commit } = repository()
  save('README.md')
  const root = commit()
  save('src/index.ts')
  const second = commit(root)
  const merge = commit(second, root)
  expect(check().stderr).toContain('Merge commit in public history: ' + merge)
})
