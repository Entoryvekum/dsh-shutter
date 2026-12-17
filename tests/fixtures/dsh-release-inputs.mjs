import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Exact Cargo executable names for this running platform, not a suffix wildcard
// that could admit debug sidecars. No executable is launched by this declaration.
export const nativeExecutableFiles = Object.freeze(
  ['shutter-context-meter', 'shutter-search'].map(
    (name) =>
      'native/context-meter/target/release/' + name + (process.platform === 'win32' ? '.exe' : ''),
  ),
)

const licenseFiles = [
  'LICENSE',
  'NOTICE-RECIPE.txt',
  'native/context-meter/data/LICENSE',
  'native/recipe-encoding/LICENSE',
]

/** Check npm's file list at pack time and before reusing a saved artifact. */
export function assertReleaseFiles(files) {
  const paths = new Set(files.map((file) => file.path))
  for (const path of [...nativeExecutableFiles, ...licenseFiles])
    assert.ok(paths.has(path), 'Package lost required release file: ' + path)
}

/** Formal artifact provenance only. These completed reads allocate no production
 * resource or business fact; the caller keeps the build checkout fixed throughout. */
export async function readReleaseInputs(root) {
  const files = {}
  async function file(relative) {
    files[relative] = createHash('sha256')
      .update(await readFile(join(root, relative)))
      .digest('hex')
  }
  async function directory(relative) {
    for (const entry of (await readdir(join(root, relative), { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const child = relative + '/' + entry.name
      if (entry.isDirectory()) await directory(child)
      else {
        assert.equal(entry.isFile(), true, `Unexpected release input link: ${child}`)
        await file(child)
      }
    }
  }
  for (const relative of [
    'package.json',
    'package-lock.json',
    '.npmrc',
    'cordis.patch.yml',
    'README.md',
    'icon.svg',
    ...licenseFiles,
    'rust-toolchain.toml',
    'scripts/cargo.mjs',
    'scripts/test-rust.mjs',
    'native/context-meter/Cargo.toml',
    'native/context-meter/Cargo.lock',
    ...nativeExecutableFiles,
    'native/context-meter/data/deepseek-v41-tokenizer.json',
  ])
    await file(relative)
  for (const relative of ['src', 'dist', 'native/context-meter/src', 'native/recipe-encoding'])
    await directory(relative)
  return {
    sourceHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    files,
  }
}

/** Reuse is restricted to a formal package produced from this exact built checkout.
 * Comparing actual bytes rejects an old tar even when its version is unchanged. */
export async function readReleaseArtifact(root, artifact) {
  const metadata = JSON.parse(await readFile(artifact + '.json', 'utf8'))
  assert.deepEqual(
    metadata.inputs,
    await readReleaseInputs(root),
    'Artifact source/build inputs differ from this checkout',
  )
  const bytes = await readFile(artifact)
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    metadata.sha256,
    'Artifact SHA256 differs',
  )
  assert.equal(
    'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    metadata.integrity,
    'Artifact integrity differs',
  )
  assert.equal(metadata.packed.integrity, metadata.integrity)
  assert.equal(Array.isArray(metadata.packed.files), true)
  assertReleaseFiles(metadata.packed.files)
  return metadata
}
