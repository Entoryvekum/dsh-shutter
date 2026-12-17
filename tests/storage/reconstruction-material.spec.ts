import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { readReconstructionFactsByIdentity, readReconstructionPayloadIds } from '../../src/storage/reconstruction/reconstruction-material.js'
import { captureReconstructionSource, readReconstructionSourceBatch } from '../../src/storage/reconstruction/target-reconstruction-sources.js'
import { beginForegroundCall } from '../../src/storage/accounting/call-starts.js'
import { finishForegroundCall } from '../../src/storage/accounting/call-ends.js'
import { createForegroundInputOverride } from '../../src/call/request-message-overrides.js'
import { localRequestPartMessage } from '../../src/call/request-message.js'
import { activityBasis, activityId, rawCut } from '../../src/storage/primitives.js'
import type { ReconstructionFact } from '../../src/storage/reconstruction/reconstruction-types.js'

/** Actual SQL source facts and dictionary addresses. Token/model input observations remain
 * the fixture's controlled counterpart; no selector, complete target or SourcePin is used. */
describe('reconstruction material identities and dictionary references', () => {
  it('enumerates exactly the six real FK kinds and never treats an inline response string as an address', async () => {
    const f = await applicationsFixture({ count: 2 })
    try {
      const boundary = captureReconstructionSource(f.db, { rawEnd: rawCut(f.session.seq) })
      const start = beginForegroundCall(f.db, { route: { provider: 'p', model: 'm' }, price: f.price,
        inputBasisActivityId: boundary.S, generationOptions: {}, actualInputTokens: 100,
        inputOverride: createForegroundInputOverride([], [localRequestPartMessage('real input difference')], null),
        cacheInput: { referenceStatus: 'none', referenceInputHash: null, sharedPrefixTokens: 0, estimationRule: 'ideal-prefix-v1' },
        normalHot: { status: 'no-prior', referenceInputHash: null, referenceInputTokens: null, normalMissTokens: null } })
      const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } })
      const raw = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
      finishForegroundCall(f.db, { startActivityId: start.startActivityId, source: 'live', inputTokens: 100, pullObserved: true,
        end: { kind: 'committed', event: raw, endPayload: { error: 'actual retained terminal diagnostic' } } })
      f.finish(f.foreground(), 100, false)
      const fixed = captureReconstructionSource(f.db, { rawEnd: rawCut(f.session.seq) }), facts: ReconstructionFact[] = []
      let afterActivityId = activityBasis(0)
      for (;;) {
        const page = readReconstructionSourceBatch(f.db, { kind: 'prefix', boundary: fixed, afterActivityId, limit: 4 })
        if (page.kind !== 'prefix') throw new Error('Wrong fixed source batch')
        facts.push(...page.facts)
        if (!page.hasMore) break
        afterActivityId = page.nextAfterActivityId
      }
      const addresses = readReconstructionPayloadIds(facts)
      expect(addresses).toEqual(f.db.prepare('SELECT payloadId FROM request_payloads ORDER BY payloadId').all().map(row => String(row.payloadId)))
      expect(readReconstructionPayloadIds([...facts, ...facts])).toEqual(addresses)
      expect(['raw-event', 'foreground-request-end', 'foreground-request-start', 'summary-batch-start', 'summary-batch-end', 'maintenance-call-start']
        .every(kind => facts.some(fact => fact.kind === kind))).toBe(true)
      const inline = 'a'.repeat(64), changed = facts.map(fact => fact.kind === 'maintenance-call-end'
        ? { ...fact, response: { ...fact.response, assembledResponse: [{ type: 'text' as const, text: inline }] } } : fact)
      // Only the narrow address read is exercised with this changed, still valid response;
      // it does not certify altered historical source material as selected/constructible.
      expect(readReconstructionPayloadIds(changed)).toEqual(addresses)
      expect(addresses).not.toContain(inline)
      expect(f.db.isTransaction).toBe(false)
    } finally { await f.close() }
  })

  it('deduplicates only identical real IDs, rejects conflicts and returns detached values before IO', () => {
    const first: ReconstructionFact = { kind: 'enrollment', activityId: activityId(1), resultOfActivityId: null }
    const second = { ...first, activityId: activityId(2) }
    const original = [first, second, structuredClone(first)], fixed = readReconstructionFactsByIdentity(original)
    expect([...fixed.keys()]).toEqual([1, 2])
    expect(fixed.get(1)).not.toBe(first)
    original.pop(); expect(fixed.size).toBe(2)
    const actual: ReconstructionFact = { kind: 'maintenance-instruction', activityId: second.activityId, resultOfActivityId: null,
      instruction: { activityId: second.activityId, kind: 'silence', resumesActivityId: null, referenceTaskStartActivityId: null, reasonJson: null } }
    expect(() => readReconstructionPayloadIds([second, actual])).toThrow('Conflicting repeated')
  })
})
