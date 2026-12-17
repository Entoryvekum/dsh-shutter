import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { spawnSync } from 'node:child_process'

import { expect, it } from 'vitest'

const binary = nativeArtifacts.meter.executablePath

it('exposes the built Rust scaffold version', () => {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 5_000 })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.status).toBe(0)
  expect(result.stdout).toBe('shutter-context-meter 0.0.0\n')
  expect(result.stderr).toBe('')
})

it.each([
  { args: [] },
  { args: ['--unknown'] },
  { args: ['--version', '--unknown'] },
])(
  'rejects unsupported invocation $args instead of claiming token metering', ({ args }) => {
    const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 5_000 })
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('usage: shutter-context-meter')
  },
)
