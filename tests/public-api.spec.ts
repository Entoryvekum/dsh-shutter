import { createRequire } from 'node:module'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import type { CurrentBlock, ShutterService } from '../src/index.js'
import { readBlockTag } from '../src/source/block-tag.js'
import { createStartupTestContext } from './startup-context.js'

const api = createRequire(import.meta.url)('../dist/index.js') as typeof import('../src/index.js')

/** Compile-time regression for the supported product contract; never executed. */
function contract(service: ShutterService, block: CurrentBlock): void {
  // @ts-expect-error specified-cut sealing is not a product command
  service.scheduleBlockSeal
  // @ts-expect-error arbitrary maintenance jobs are internal
  service.scheduleContextChange
  // @ts-expect-error direct result writes are internal
  service.saveBlockRating
  // @ts-expect-error direct result writes are internal
  service.saveBlockRepresentation
  // @ts-expect-error lifecycle steps are internal
  service.executeRollover
  // @ts-expect-error preparation admission is internal, not a manual product command
  service.startPreparation
  // @ts-expect-error preparation execution ownership is internal
  service.waitPreparation
  // @ts-expect-error blocks expose observation fields only
  block.publishExpiry
  // @ts-expect-error blocks expose observation fields only
  block.publishState
}
void contract

describe('supported product API and strict formats', () => {
  it('exports commands through the service contract and retains metering/statistics utilities', () => {
    for (const name of ['ShutterStartup', 'Block', 'BlockStore', 'BlockDomain', 'BranchRunner', 'BackgroundPreparation', 'prepareBatch', 'BlockSummaryQueue', 'RolloverScheduler', 'createTagMessage', 'readBranchSnapshot']) {
      expect(api).not.toHaveProperty(name)
    }
    expect(api.ContextMeter).toBeTypeOf('function'); expect(api.toMeterInput).toBeTypeOf('function')
    expect(api.readBillingRoute).toBeTypeOf('function'); expect(api.readForegroundUsage).toBeTypeOf('function')
    for (const name of ['countBillingMarksSince', 'readBillingModel', 'ForegroundBillingMarkSchema']) expect(api).not.toHaveProperty(name)
  })
  it('has no specified-cut sealing method and keeps real-session statistics available', async () => {
    const f = await createStartupTestContext()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('public-statistics'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
      expect('scheduleBlockSeal' in f.ctx.shutter).toBe(false)
      expect('startPreparation' in f.ctx.shutter).toBe(false)
      expect('waitPreparation' in f.ctx.shutter).toBe(false)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary input' }] }))
      await agent.whenIdle()
      const overview = await f.ctx.shutter.readOverview(agent.id)
      expect(overview.foregroundHistory!.reading.tokens).toBeGreaterThan(0)
      expect(overview.counts.filter(row => row.purpose === 'foreground').reduce((sum, row) => sum + row.calls, 0)).toBe(1)
      expect((await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks.filter(block => block.sealActivityId !== null)).toEqual([])
    } finally { await f.dispose() }
  })
  it.each(['shutter-block-tag', 'shutter-block-other'])('rejects unsupported manager source %s rather than interpreting it as ordinary content', kind => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'old content' }] })
    expect(() => readBlockTag({ ...message, source: { kind, number: 1, hash: Buffer.alloc(32).toString('base64url') } } as unknown as Message)).toThrow('unsupported Shutter')
  })
})
