import { testSession } from '../test-session.js'
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { createStartupTestContext } from '../startup-context.js'

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:shutter/canonical-test': { value: number; nested: { '10': string; '2': string } } }
}

describe('canonical complete persisted event', () => {
  it('matches the real public JSONL append/checkpoint/read roundtrip and rejects negative zero at both boundaries', async () => {
    const fixture = await createStartupTestContext(false)
    const session = testSession(SessionId('canonical-json-roundtrip'))
    const seq = appendPluginRecord(session, 'plugin:shutter/canonical-test', { value: 1.25, nested: { '2': 'two', '10': 'ten' } })
    const event = session.eventAt(seq)!
    const handle = await fixture.ctx.sessionPersistence.create(session.header)
    try {
      await handle.append([event])
      await handle.flush()
      const persisted = (await handle.read(0)).events
      expect(persisted).toHaveLength(1)
      expect(canonicalJsonHash(event)).toEqual(canonicalJsonHash(persisted[0]))
      expect(canonicalJsonHash(event).json).toContain('"10":"ten","2":"two"')
      expect(() => appendPluginRecord(session, 'plugin:shutter/canonical-test', { value: -0, nested: { '2': 'two', '10': 'ten' } })).toThrow()
      expect(() => canonicalJsonHash({ ...event, data: { value: -0 } })).toThrow(TypeError)
      expect((await handle.read(0)).events).toHaveLength(1)
    } finally {
      try { await handle.close() } finally { await fixture.dispose() }
    }
  })
})
