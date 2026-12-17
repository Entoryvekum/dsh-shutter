import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { assertReleaseFiles, nativeExecutableFiles } from './fixtures/dsh-release-inputs.mjs'

const licenses = [
  'LICENSE',
  'NOTICE-RECIPE.txt',
  'native/recipe-encoding/LICENSE',
  'native/context-meter/data/LICENSE',
]

test('release metadata and npm file selection preserve the project and third-party licenses', () => {
  const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.license, 'Apache-2.0')
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, manifest.license)
  for (const path of licenses) {
    assert.ok(read(path).trim().length > 0)
    assert.ok(manifest.files.some((file) => path === file || path.startsWith(file + '/')), path)
  }
})

test('a missing notice or native program invalidates a packed release', () => {
  const files = [...licenses, ...nativeExecutableFiles].map((path) => ({ path }))
  assertReleaseFiles(files)
  for (const missing of files)
    assert.throws(() => assertReleaseFiles(files.filter((file) => file !== missing)), {
      message: 'Package lost required release file: ' + missing.path,
    })
})
