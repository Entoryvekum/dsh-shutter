import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cargoRunner = resolve(repoRoot, 'scripts/cargo.mjs')
const manifest = resolve(repoRoot, 'native/context-meter/Cargo.toml')
const recipeManifest = resolve(repoRoot, 'native/recipe-encoding/Cargo.toml')
const recipe = `path+${pathToFileURL(resolve(repoRoot, 'native/recipe-encoding')).href}#deepseek-recipe-encoding@0.2.0`

const checking = process.argv.length === 3 && process.argv[2] === '--check'
if (process.argv.length !== 2 && !checking) throw new Error('usage: test-rust.mjs [--check]')
const releaseArguments = ['--release', '--locked', '--manifest-path', manifest]
const packages = ['--package', 'shutter-context-meter', '--package', recipe]
const commands = checking
  ? [
      ['fmt', '--manifest-path', manifest, '--', '--check'],
      ['fmt', '--manifest-path', recipeManifest, '--', '--check'],
      ['clippy', ...releaseArguments, ...packages, '--all-targets', '--', '-D', 'warnings'],
    ]
  : [
      // Prepare the independent oracle once; individual specs never invoke Cargo.
      ['build', ...releaseArguments, '--example', 'text_reference'],
      ['test', ...releaseArguments, ...packages],
    ]

// Only transient subprocess ownership: the first real exit failure stops the
// suite. Check includes both packages' tests/oracle, rather than linting just
// the default production target. All commands use the same consuming lock.
for (const command of commands) {
  const result = spawnSync(process.execPath, [cargoRunner, ...command], {
    cwd: repoRoot,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error !== undefined) throw result.error
  if (result.status === null) throw new Error('Rust checks terminated without an exit status')
  if (result.status !== 0) process.exit(result.status)
}
