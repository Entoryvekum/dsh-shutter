import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const branch = 'refs/heads/release/public'
const files = new Set([
  '.gitignore',
  '.npmrc',
  '.prettierrc.json',
  'AGENTS.md',
  'README.md',
  'LICENSE',
  'NOTICE-RECIPE.txt',
  'icon.svg',
  'cordis.patch.yml',
  'profiles/shutter-smoke.patch.yml',
  'package.json',
  'package-lock.json',
  'rust-toolchain.toml',
  'vitest.config.ts',
  'tsconfig.json',
  'tsconfig.build.json',
  'tsconfig.client.json',
  'tsconfig.client-build.json',
  'prompt/batch.md',
  'prompt/decision.md',
  'prompt/system.md',
  'scripts/cargo.sh',
  'scripts/quality/production-reachability-baseline.json',
  'tests/browser/README.md',
  'tests/fixtures/blake3-cases.json',
  'tests/fixtures/deepseek-meter-cases.json',
  'tests/fixtures/invalid-profile.patch.yml',
  'tests/fixtures/previous-schema.json',
  'native/context-meter/Cargo.lock',
  'native/context-meter/data/LICENSE',
  'native/context-meter/data/README.md',
  'native/context-meter/data/deepseek-v41-tokenizer.json',
  'native/recipe-encoding/LICENSE',
  'native/recipe-encoding/UPSTREAM-SOURCES.json',
  'docs/README.md',
  'docs/current/design.md',
  'docs/current/boundaries.md',
  'docs/current/testing.md',
  'docs/current/test-coverage.md',
  'docs/reference/README.md',
  'docs/reference/provider-cache-scheduling-research.md',
  'docs/reference/tiered-provider-cache-scheduling-research.md',
  'docs/reference/task-success-economics.md',
])

function allowed(path) {
  if (files.has(path)) return true
  if (path.split('/').some((part) => part.startsWith('.') || part === 'node_modules')) return false
  return (
    /^src\/.+\.ts$/.test(path) ||
    /^(tests|scripts)\/.+\.(ts|mjs|d\.mts)$/.test(path) ||
    /^native\/(context-meter|recipe-encoding)\/(Cargo\.toml|README\.md|(src|tests|examples)\/.+\.rs)$/.test(
      path,
    ) ||
    /^docs\/current\/(modules|implementation)\/[a-z-]+\.md$/.test(path)
  )
}

// Read committed Git objects only. Do not trust a checkout, a replacement ref,
// or a shallow history boundary to prove that an older tree is safe to publish.
function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
}

function checkRelease(optional) {
  if (
    optional &&
    (!existsSync('.git') ||
      !git('for-each-ref', '--format=%(refname)', branch).split('\n').includes(branch))
  ) {
    console.log('No local release/public branch to inspect.')
    return
  }
  const tip = git('rev-parse', '--verify', branch + '^{commit}').trim()
  let count = 0
  for (let commit = tip; commit;) {
    const header = git('cat-file', 'commit', commit).split('\n\n', 1)[0]
    const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)]
    if (parents.length > 1) throw new Error(`Merge commit in public history: ${commit}`)
    for (const entry of git('ls-tree', '-rz', '--full-tree', commit).split('\0')) {
      if (!entry) continue
      const path = entry.slice(entry.indexOf('\t') + 1)
      if (!/^100(644|755) blob /.test(entry) || /[\x00-\x1f\\]/.test(path) || !allowed(path))
        throw new Error(`Unexpected public file at ${commit}: ${JSON.stringify(path)}`)
    }
    count++
    commit = parents[0]?.[1]
  }
  console.log(`Checked ${count} public commit(s) through ${tip}.`)
}

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && args[0] !== '--if-present'))
  throw new Error('Usage: node scripts/check-public-release.mjs [--if-present]')
checkRelease(args.length === 1)
