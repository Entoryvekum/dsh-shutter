import { fixtureDirectory } from './fixture-directory.js'
import { expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'

it.each(['distinct', 'same'] as const)('preserves released model error A with a %s later Native settlement error and independent pending facts', async mode => {
  const f = await maintenanceCallFixture(fixtureDirectory), A = new LlmError('actual lower middleware model error A', 'RATE_LIMIT'), B = mode === 'same' ? A : new Error('actual output Native exit B')
  const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'actual partial output before the model error' } }
    yield { type: 'usage', usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const stop = f.ctx.on('llm/stream', (_request, next) => (async function* () {
    for await (const chunk of next()) { yield chunk; if (chunk.type === 'usage') throw A }
  })())
  // Public Native actual Promise fault injection after this real operation has exited.
  // The result comes from real Native work; this does not claim an OS/process failure.
  const count = f.meter.countOutput.bind(f.meter)
  const reading = vi.spyOn(f.meter, 'countOutput').mockImplementation((items, signal) => {
    const issued = count(items, signal), actual = issued.actual.then(() => { throw B }); void actual.catch(() => {})
    return Object.defineProperty(issued.then(value => value), 'actual', { value: actual }) as typeof issued
  })
  try {
    const failure = await f.scope((sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
      baseCallStartActivityId: null, parts: [{ local: 'real model error followed by local settlement failure' }] }, new AbortController().signal)).then(() => null, cause => cause as unknown)
    if (mode === 'same') expect(failure).toBe(A)
    else { expect(failure).toBeInstanceOf(AggregateError); expect((failure as AggregateError).errors).toEqual([A, B]); expect((failure as AggregateError).cause).toBe(A) }
    const row = f.sql(db => db.prepare('SELECT endActivityId,endKind FROM maintenance_calls').get()!)
    expect(row.endKind).toBe('error'); expect(row.endActivityId).not.toBeNull()
    expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
    expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM provider_prefixes').get()!.n)).toBe(1)
    expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
    expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ localIncompleteCalls: 1, providerIncompleteCalls: 0 })
    expect(f.binding.signal.aborted).toBe(false)
  } finally { stop(); reading.mockRestore(); adapter.mockRestore(); await f.dispose() }
})
