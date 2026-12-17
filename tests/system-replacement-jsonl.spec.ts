import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as format from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { expect, it } from 'vitest'
import { createStartupTestContext } from './startup-context.js'

const { verifyJsonlSystemReplacementColdRead } = (await import(
  new URL('./fixtures/dsh-format-cold-contract.mjs', import.meta.url).href
)) as {
  verifyJsonlSystemReplacementColdRead(
    ctx: Context,
  ): Promise<
    readonly {
      mode: string
      eventCount: number
      carrierSeq: number
      inheritedEventCount: number
      stepStartCount: number
    }[]
  >
}

it('uses the same installed validator namespace through official JSONL and genuinely reopens materialized replacement histories', async () => {
  const requireFromHere = createRequire(import.meta.url)
  const fromJsonl = createRequire(
    requireFromHere.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
  )
  const specifier = '@deepseek-ai/dsh-session-format-v3-to-v4'
  expect(realpathSync(fromJsonl.resolve(specifier))).toBe(
    realpathSync(requireFromHere.resolve(specifier)),
  )
  const anchored = await import(pathToFileURL(fromJsonl.resolve(specifier)).href)
  expect(anchored.assertReleasedV4Relationships).toBe(format.assertReleasedV4Relationships)
  const fixture = await createStartupTestContext(false)
  try {
    const actual = await verifyJsonlSystemReplacementColdRead(fixture.ctx)
    expect(actual.map((item) => item.mode)).toEqual([
      'active-tail',
      'active-complete',
      'inherited-active',
    ])
    expect(actual.find((item) => item.mode === 'active-tail')!.stepStartCount).toBe(1)
    expect(actual.at(-1)!.inheritedEventCount).toBeGreaterThan(0)
  } finally {
    await fixture.dispose()
  }
})
