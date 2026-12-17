import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defaultArtifactPaths } from '../src/artifacts.js'

describe('installed artifact defaults', () => {
  it('resolves native tools and tokenizer relative to the package entry point', () => {
    const root =
      process.platform === 'win32'
        ? 'C:\\test packages\\dsh-shutter'
        : '/opt/test packages/dsh-shutter'
    const suffix = process.platform === 'win32' ? '.exe' : ''
    const paths = defaultArtifactPaths(pathToFileURL(join(root, 'dist', 'index.js')).href)

    expect(paths.meter).toEqual({
      executablePath: join(
        root,
        'native/context-meter/target/release/shutter-context-meter' + suffix,
      ),
      tokenizerPath: join(root, 'native/context-meter/data/deepseek-v41-tokenizer.json'),
    })
    expect(paths.search).toEqual({
      executablePath: join(root, 'native/context-meter/target/release/shutter-search' + suffix),
    })
    expect(Object.isFrozen(paths)).toBe(true)
    expect(Object.isFrozen(paths.meter)).toBe(true)
    expect(Object.isFrozen(paths.search)).toBe(true)
  })
})
