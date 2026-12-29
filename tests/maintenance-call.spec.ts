import { fixtureDirectory } from './fixture-directory.js'
import { describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmError, ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { activityId, rawCut } from '../src/storage/primitives.js'
import { createBlockStart } from '../src/source/block-tag.js'
import type { MeterOperation } from '../src/measurement/types.js'
import { maintenanceCallFixture } from './maintenance-call-fixture.js'
import { readMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { piAiUsageResponse } from './pi-ai-usage-fixture.js'

function normal(text = 'actual summary output'): StreamChunk[] {
  return [{ type: 'block-end', index: 7, block: { type: 'reasoning', text: 'actual reasoning' } },
    { type: 'block-end', index: 2, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 11, reasoningTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } }]
}

describe('task-bound actual maintenance calls', () => {
  it.for(['ordinary', 'settlement'] as const)('accepts %s raw and revalidates references while actual start calculation leaves Ordered free', async (mode, test) => {
    const f = await maintenanceCallFixture(fixtureDirectory),
      entered = Promise.withResolvers<void>(),
      permit = Promise.withResolvers<void>()
    const inspect = f.meter.inspect.bind(f.meter)
    const inspection = vi.spyOn(f.meter, 'inspect').mockImplementation((...args) => {
      const operation = inspect(...args)
      return Object.assign(
        operation.then(async (value) => {
          entered.resolve()
          await permit.promise
          return value
        }),
        { actual: operation.actual },
      )
    })
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield* normal()
    })
    try {
      await f.scope(async (sender, controls) => {
        const sending = sender.send(
          {
            route: { provider: 'startup-test', model: 'fixed' },
            price: f.price,
            controls,
            baseCallStartActivityId: null,
            parts: [{ local: 'fixed original maintenance input' }],
          },
          new AbortController().signal,
        )
        void sending.catch(() => undefined)
        try {
          await waitForExecution(entered.promise, test.signal)
          const lateInput = createUserMessage({ source: { kind: 'user' },
            content: [{ type: 'text', text: 'LATER RAW DOES NOT ALTER THIS SEND' }] })
          let rawEnd: number
          if (mode === 'ordinary') {
            f.handle.agent.session.append('user/message', createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')), { surfaceOp: 'append' })
            const late = f.handle.agent.session.append('user/message', lateInput, { surfaceOp: 'append' })
            rawEnd = late.seq + 1
          } else {
            // Genuine SDK response without a Shutter start is an R02 settlement, never an
            // invented priced call. It changes the next cache reference while I stays fixed.
            const steps: Promise<void>[] = []
            const stop = f.ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
              const decision = await next()
              if (agent !== f.handle.agent || decision.kind === 'reject') return decision
              const actual = f.intake.admitStep(turn, step); steps.push(actual); void actual.catch(() => undefined)
              return { ...decision, messages: [createBlockStart(2, Buffer.alloc(32, 2).toString('base64url')), ...decision.messages] }
            })
            try {
              f.handle.agent.followup(lateInput)
              await waitForExecution(f.handle.agent.whenIdle(), test.signal)
              await waitForExecution(Promise.all(steps), test.signal)
            } finally { await stop() }
            rawEnd = f.handle.agent.session.seq
            expect(f.failures).toEqual([])
          }
          await waitForExecution(f.intake.receivedRaw, test.signal)
          const current = await waitForExecution(
            f.binding.ordered.captureCurrent(() =>
              f.binding.store.captureContext({ rawEnd: rawCut(rawEnd), blockNumbers: [] }),
            ),
            test.signal,
          )
          expect(current.rawEnd).toBe(rawEnd)
          expect(
            f.sql((db) => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n),
          ).toBe(0)
          expect(adapter).toHaveBeenCalledTimes(mode === 'ordinary' ? 0 : 1)
          permit.resolve()
          const result = await sending
          expect(result.outcome.kind).toBe('complete')
          expect(JSON.stringify(result.input.messages)).toContain(
            'fixed original maintenance input',
          )
          expect(JSON.stringify(result.input.messages)).not.toContain('LATER RAW')
          expect(inspection).toHaveBeenCalledTimes(mode === 'ordinary' ? 1 : 2)
          expect(f.sql(db => db.prepare('SELECT referenceStatus,sharedPrefixTokens FROM call_cache_inputs WHERE callStartActivityId=?').get(result.call.startActivityId)))
            .toEqual({ referenceStatus: mode === 'ordinary' ? 'none' : 'intent-assumed', sharedPrefixTokens: mode === 'ordinary' ? 0 : null })
          expect(
            f.sql((db) => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n),
          ).toBe(1)
        } finally {
          permit.resolve()
          await Promise.allSettled([sending])
        }
      })
    } finally {
      permit.resolve()
      inspection.mockRestore()
      adapter.mockRestore()
      await f.dispose()
    }
  })

  it.each([[0, 0], [2, 0], [0, 3], [2, 3]])('bills real official mapped cache omission (%s, %s) through the actual end transaction', async (read, write) => {
    const chunks = await piAiUsageResponse(read!, write!)
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* chunks })
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
          baseCallStartActivityId: null, parts: [{ local: 'Actual official provider cache mapping' }] }, new AbortController().signal)
        expect(result.outcome.kind).toBe('complete')
        expect(f.sql(db => db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get()))
          .toEqual({ uncachedInput: 17, cacheRead: read, cacheWrite: write, output: 11 })
        expect(f.sql(db => db.prepare("SELECT providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()!.providerIncompleteCalls)).toBe(0)
        const details = await f.binding.store.readCallDetails({ kind: 'call', startActivityId: result.call.startActivityId })
        expect(details.calls[0]!.providerBill.status).toBe('known')
        expect(details.calls[0]!.providerBill.amount).toBeCloseTo(17 * 0.2 + read! * 0.1 + write! * 0.2 + 11 * 0.3)
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it.each(['input', 'output'] as const)('preserves distinct %s measurement result and actual-exit failures', async stage => {
    const f = await maintenanceCallFixture(fixtureDirectory), resultFailure = new Error(`${stage} result failed`), exitFailure = new Error(`${stage} actual failed`)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* normal() })
    const failed = <T>(): MeterOperation<T> => {
      const result = Promise.reject<T>(resultFailure), actual = Promise.reject<void>(exitFailure)
      void result.catch(() => {}); void actual.catch(() => {})
      return Object.defineProperty(result, 'actual', { value: actual }) as MeterOperation<T>
    }
    let reads = 0
    const reading = stage === 'input' ? vi.spyOn(f.meter, 'inspect').mockImplementation(() => failed())
      : vi.spyOn(f.meter, 'countOutput').mockImplementation(() => reads++ === 0 ? failed()
        : Object.defineProperty(Promise.resolve(1), 'actual', { value: Promise.resolve() }) as MeterOperation<number>)
    try {
      const rejected = await f.scope(async (sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
        baseCallStartActivityId: null, parts: [{ local: 'two independent measurement failures' }] }, new AbortController().signal)).then(() => null, cause => cause as unknown)
      expect(rejected).toBeInstanceOf(AggregateError)
      expect((rejected as AggregateError).errors).toEqual([resultFailure, exitFailure])
      expect((rejected as AggregateError).cause).toBe(resultFailure)
      if (stage === 'input') {
        expect(adapter).not.toHaveBeenCalled()
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n)).toBe(0)
      } else {
        expect(f.sql(db => db.prepare('SELECT endKind FROM maintenance_calls').get()!.endKind)).toBe('complete')
        expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
        expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
      }
    } finally { reading.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it('retains the consumer cause when lexical sender close also rejects from its actual call', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), consumerFailure = new Error('consumer failed before actual call exit'), nativeFailure = new Error('actual call failed during close')
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<number>()
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* normal() })
    const reading = vi.spyOn(f.meter, 'countOutput').mockImplementation(() => {
      entered.resolve()
      return Object.defineProperty(finish.promise.then(value => value), 'actual', { value: Promise.resolve() }) as MeterOperation<number>
    })
    let execution: Promise<unknown> | undefined
    try {
      execution = f.scope(async (sender, controls) => {
        const actual = sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
          baseCallStartActivityId: null, parts: [{ local: 'close still joins this actual call' }] }, new AbortController().signal)
        void actual.catch(() => {})
        await entered.promise
        throw consumerFailure
      })
      void execution.catch(() => {})
      await entered.promise
      finish.reject(nativeFailure)
      const rejected = await execution.then(() => null, cause => cause as unknown)
      expect(rejected).toBeInstanceOf(AggregateError)
      expect((rejected as AggregateError).errors).toEqual([consumerFailure, nativeFailure])
      expect((rejected as AggregateError).cause).toBe(consumerFailure)
    } finally { finish.reject(nativeFailure); await Promise.allSettled([execution]); reading.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it.each(['zero', 'missing-cache', 'missing-usage'] as const)('distinguishes real %s provider evidence from no-pull or invented zeros', async mode => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      if (mode !== 'missing-usage') yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, ...(mode === 'zero' ? { cacheWriteTokens: 0 } : {}) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'zero is still actual response evidence' }] }, new AbortController().signal)
        expect(result.outcome.kind).toBe('complete')
        expect(f.sql(db => db.prepare('SELECT endPullObserved FROM maintenance_calls').get()!.endPullObserved)).toBe(1)
        expect(f.sql(db => db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get())).toEqual(mode !== 'missing-usage'
          ? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } : { uncachedInput: null, cacheRead: null, cacheWrite: null, output: null })
        expect(f.sql(db => db.prepare("SELECT reasoningTokens,visibleOutputTokens FROM local_measurements WHERE kind='call'").get())).toEqual({ reasoningTokens: 0, visibleOutputTokens: 0 })
        expect(f.sql(db => db.prepare("SELECT providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get()!.providerIncompleteCalls)).toBe(mode === 'missing-usage' ? 1 : 0)
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('does not swallow a real native actual rejection equal to the Binding cancellation reason', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), failure = new Error('actual native output failure')
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* normal() })
    let closing: ReturnType<typeof f.binding.drain> | undefined, reads = 0
    const count = vi.spyOn(f.meter, 'countOutput').mockImplementation(() => {
      const result = Promise.reject<number>(failure)
      // First output operation actually failed. The second is cancelled before issue.
      const actual = reads++ === 0 ? Promise.reject<void>(failure) : Promise.resolve()
      void result.catch(() => {}); void actual.catch(() => {})
      closing = f.binding.drain(failure)
      return Object.defineProperty(result, 'actual', { value: actual }) as MeterOperation<number>
    })
    try {
      await expect(f.scope(async (sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
        baseCallStartActivityId: null, parts: [{ local: 'native failure after actual model end' }] }, new AbortController().signal))).rejects.toBe(failure)
      const closure = await closing!
      expect(closure.release).toBe('released'); expect(closure.errors).toContain(failure)
      expect(f.sql(db => db.prepare('SELECT endKind FROM maintenance_calls').get()!.endKind)).toBe('complete')
      expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
      expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
    } finally { count.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it.each(['rewrite', 'filter', 'synthetic'] as const)('bills the actual public %s usage independently of local output', async mode => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* normal() })
    const stop = f.ctx.on('llm/stream', (_request, next) => (async function* () {
      if (mode === 'synthetic') {
        yield { type: 'usage' as const, usage: { inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }; return
      }
      for await (const chunk of next()) {
        if (chunk.type !== 'usage') yield chunk
        else if (mode === 'rewrite') yield { ...chunk, usage: { ...chunk.usage, inputTokens: 999, outputTokens: 999 } }
      }
    })())
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
          baseCallStartActivityId: null, parts: [{ local: 'independent usage' }] }, new AbortController().signal)
        expect(result.outcome.kind).toBe('complete')
        expect(result.response.streamOutcome.usage).toEqual(mode === 'filter' ? undefined : mode === 'synthetic'
          ? { inputTokens: 999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 }
          : { inputTokens: 999, outputTokens: 999, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 3 })
        expect(f.sql(db => db.prepare('SELECT uncachedInput,output FROM provider_measurements').get())).toEqual(mode === 'filter' ? { uncachedInput: null, output: null } : { uncachedInput: 999, output: 999 })
        expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ localIncompleteCalls: 0, providerIncompleteCalls: mode === 'filter' ? 1 : 0 })
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n)).toBe(0)
        if (mode === 'synthetic') expect(adapter).not.toHaveBeenCalled()
      })
    } finally { stop(); adapter.mockRestore(); await f.dispose() }
  })

  it('saves error usage and preserves the provider failure code without accepting a task result', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield normal()[2]!
      throw new LlmError('actual provider retry instruction', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 12 })
    })
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
          baseCallStartActivityId: null, parts: [{ local: 'actual failed request' }] }, new AbortController().signal)
        if (result.outcome.kind === 'complete') throw new Error('Provider failure was promoted to success')
        expect(result.outcome.cause).toBeInstanceOf(LlmError)
        expect((result.outcome.cause as LlmError).failure).toMatchObject({ code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 12 })
        expect(result.response.streamOutcome.error).toMatchObject({ code: 'RATE_LIMIT', status: 429 })
        expect(result.response).toMatchObject({ assembledResponse: [], retainedToolCalls: [], replayMessage: null })
        expect(f.sql(db => db.prepare("SELECT reasoningTokens,visibleOutputTokens FROM local_measurements WHERE kind='call'").get()))
          .toEqual({ reasoningTokens: 0, visibleOutputTokens: 0 })
        expect(f.sql(db => db.prepare('SELECT endKind,endPullObserved FROM maintenance_calls').get())).toEqual({ endKind: 'error', endPullObserved: 1 })
        expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(11)
        expect(f.sql(db => db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId)).toBeNull()
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('accepts deep-copied public response without a private lineage requirement', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { yield* normal() })
    const stop = f.ctx.on('llm/stream', (_request, next) => (async function* () { for await (const chunk of next()) yield structuredClone(chunk) })())
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'copied public response' }] }, new AbortController().signal)
        expect(result.outcome.kind).toBe('complete')
        const usage = normal()[2]!
        if (usage.type !== 'usage') throw new Error('Normal response fixture lost its actual usage')
        expect(result.response.streamOutcome.usage).toEqual(usage.usage)
        expect(Object.keys(result.response.streamOutcome).sort()).toEqual(['finish', 'usage'])
        expect(result.response.assembledResponse).not.toBeNull(); expect(result.response.retainedToolCalls).toEqual([])
        expect(result.response.replayMessage).not.toBeNull()
        expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ localIncompleteCalls: 0, providerIncompleteCalls: 0 })
      })
    } finally { stop(); adapter.mockRestore(); await f.dispose() }
  })

  it('retains MAX partial tool text without inventing replay, and rejects a replay whose actual body is unavailable', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () {
      yield { type: 'tool-call-delta', index: 4, id: ToolCallId('actual-partial-call'), name: 'unexecuted', argumentsDelta: '{"partial":' }
      yield normal()[2]!
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    })
    try {
      await f.scope(async (sender, controls) => {
        const input = { route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null, parts: [{ local: 'max source' }] }
        const result = await sender.send(input, new AbortController().signal)
        expect(result.outcome.kind).toBe('complete')
        expect(result.response.replayMessage).toBeNull()
        expect(result.response.retainedToolCalls).toMatchObject([{ id: 'actual-partial-call', name: 'unexecuted', arguments: '{"partial":' }])
        await expect(sender.send({ ...input, baseCallStartActivityId: result.call.startActivityId, parts: [{ replayEndActivityId: result.end.endActivityId }] }, new AbortController().signal)).rejects.toThrow('actual accepted replay')
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n)).toBe(1)
        await sender.close()
        expect(() => sender.send(input, new AbortController().signal)).toThrow('closed')
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('validates raw activity/hash pairs against real SQL before any model factory or input inspection', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), adapter = vi.spyOn(f.adapter, 'stream'), inspect = vi.spyOn(f.meter, 'inspect')
    try {
      await f.scope(async (sender, controls) => {
        const raw = f.task.sourceEndRaw
        await expect(sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls,
          baseCallStartActivityId: null, parts: [{ raw: { ...raw, activityId: activityId(raw.activityId - 1) } }] }, new AbortController().signal)).rejects.toThrow('actual SQL identity')
        expect(adapter).not.toHaveBeenCalled(); expect(inspect).not.toHaveBeenCalled()
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n)).toBe(0)
      })
    } finally { inspect.mockRestore(); adapter.mockRestore(); await f.dispose() }
  })

  it.each(['adapter', 'middleware'] as const)('does not exclude an issued factory prefetch as known unpulled while its real cleanup is still pending (%s)', async downstream => {
    const f = await maintenanceCallFixture(fixtureDirectory), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const original = new Error('actual middleware factory threw after prefetch'), prefetched: Promise<IteratorResult<StreamChunk>>[] = []
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* () { await release.promise })
    const lower = downstream === 'middleware' ? f.ctx.on('llm/stream', () => (async function* () { await release.promise })()) : undefined
    const stop = f.ctx.on('llm/stream', (_request, next) => {
      const iterator = next()[Symbol.asyncIterator](), issued = iterator.next()
      prefetched.push(issued); void issued.catch(() => {})
      entered.resolve(); throw original
    }, { prepend: true })
    let execution: Promise<unknown> | undefined
    try {
      execution = f.scope(async (sender, controls) => {
        const actual = sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'factory may prefetch' }] }, new AbortController().signal)
        await Promise.race([entered.promise, actual.then(() => { throw new Error('Factory did not retain its real prefetch') })])
        const view = sender.readReference()
        const references = await f.binding.ordered.captureCurrent(() => f.binding.store.captureCallReferences({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price,
          excludedUnpulledStartActivityIds: view !== undefined && view.participation !== 'observed-pull' ? [view.startActivityId] : [] }))
        try {
          expect(references.cache).toMatchObject({ kind: 'call', qualification: 'uncertain' })
          expect(view).toBeUndefined()
        } finally { release.resolve() }
        const result = await actual
        expect(result.outcome).toMatchObject({ kind: 'error', cause: original })
        // No response crossed the public failed factory. Its private prefetch may finish,
        // but is not public evidence or an observed wrapper pull in either branch.
        expect(f.sql(db => db.prepare('SELECT endPullObserved FROM maintenance_calls').get()!.endPullObserved)).toBeNull()
        if (downstream === 'middleware') expect(adapter).not.toHaveBeenCalled()
        expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ localIncompleteCalls: 1, providerIncompleteCalls: 1 })
      })
      await execution
    } finally { release.resolve(); await Promise.allSettled([execution, ...prefetched]); stop(); lower?.(); adapter.mockRestore(); await f.dispose() }
  })

  it('saves actual start before the real adapter factory, ends four columns, and accepts independent original-price entries', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory)
    const adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      f.adapter.requests.push(request)
      expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls WHERE endActivityId IS NULL').get()!.n)).toBe(1)
      yield* normal()
    })
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'literal current task prompt' }] }, new AbortController().signal)
        expect(result.outcome).toEqual({ kind: 'complete' })
        expect(result.response.streamOutcome.usage).toMatchObject({ inputTokens: 17, outputTokens: 11, reasoningTokens: 3 })
        const cold = f.sql(db => db.prepare('SELECT * FROM maintenance_responses WHERE endActivityId=?').get(result.end.endActivityId)!)
        const decoded = readMaintenanceResponse({ streamOutcome: JSON.parse(cold.streamOutcomeJson as string), assembledResponse: JSON.parse(cold.assembledResponseJson as string),
          replayMessage: JSON.parse(cold.replayMessageJson as string), retainedToolCalls: JSON.parse(cold.retainedToolCallsJson as string) })
        expect(canonicalJson(decoded)).toBe(canonicalJson(result.response))
        expect(f.sql(db => db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n)).toBe(1)
        expect(f.sql(db => db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get())).toEqual({ uncachedInput: 17, cacheRead: 2, cacheWrite: 0, output: 11 })
        expect(f.sql(db => db.prepare("SELECT calls,openCalls,localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ calls: 1, openCalls: 0, localIncompleteCalls: 0, providerIncompleteCalls: 0 })
        expect(f.sql(db => db.prepare('SELECT endActivityId FROM summary_batches WHERE startActivityId=?').get(f.task.taskStartActivityId)!.endActivityId)).toBeNull()
        expect(sender.readReference()).toBeUndefined()
      })
      expect(f.failures).toEqual([])
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('gives repeated same-input requests distinct call/end identities and repairs with only the accepted replay and new literal parts', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), adapter = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) { f.adapter.requests.push(request); yield* normal() })
    try {
      await f.scope(async (sender, controls) => {
        const input = { route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null, parts: [{ local: 'original input' }] }
        const first = await sender.send(input, new AbortController().signal)
        const second = await sender.send({ ...input, baseCallStartActivityId: first.call.startActivityId, parts: [] }, new AbortController().signal)
        expect(second.call.startActivityId).toBeGreaterThan(first.end.endActivityId)
        expect(second.end.endActivityId).not.toBe(first.end.endActivityId)
        expect(second.input).toEqual(first.input)
        const repair = await sender.send({ ...input, baseCallStartActivityId: second.call.startActivityId,
          parts: [{ replayEndActivityId: second.end.endActivityId }, { local: 'only missing records' }] }, new AbortController().signal)
        expect(repair.input.messages.slice(0, second.input.messages.length)).toEqual(second.input.messages)
        expect(repair.input.messages.at(-2)!.role).toBe('assistant')
        expect(repair.input.messages.at(-1)!.content).toEqual([{ type: 'text', text: 'only missing records' }])
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_calls').get()!.n)).toBe(3)
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM maintenance_input_parts WHERE callStartActivityId=?').get(second.call.startActivityId)!.n)).toBe(0)
        expect(f.sql(db => db.prepare('SELECT responseEndActivityId FROM maintenance_input_parts WHERE callStartActivityId=? AND ordinal=0').get(repair.call.startActivityId)!.responseEndActivityId)).toBe(second.end.endActivityId)
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it('records a proven no-pull cancellation without invoking a downstream factory or creating fake zero entries', async () => {
    const f = await maintenanceCallFixture(fixtureDirectory), cancellation = new AbortController(), reason = new Error('cancel after durable start')
    const adapter = vi.spyOn(f.adapter, 'stream')
    f.onCommitted(change => { if (change.kind === 'maintenance-call-start') cancellation.abort(reason) })
    try {
      await f.scope(async (sender, controls) => {
        const result = await sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'never sent' }] }, cancellation.signal)
        expect(result.outcome).toMatchObject({ kind: 'cancelled', cause: reason })
        expect(adapter).not.toHaveBeenCalled()
        expect(f.sql(db => db.prepare('SELECT endPullObserved FROM maintenance_calls').get()!.endPullObserved)).toBe(0)
        expect(f.sql(db => db.prepare('SELECT COUNT(*) n FROM provider_measurements').get()!.n)).toBe(0)
        expect(f.sql(db => db.prepare("SELECT COUNT(*) n FROM local_measurements WHERE kind='call'").get()!.n)).toBe(0)
        expect(f.sql(db => db.prepare("SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts WHERE purpose='summary'").get())).toEqual({ localIncompleteCalls: 0, providerIncompleteCalls: 0 })
      })
    } finally { adapter.mockRestore(); await f.dispose() }
  })

  it.for([false, true])('joins its issued public next/return through Binding teardown and keeps only received usage (earlier usage=%s)', async earlierUsage => {
    const f = await maintenanceCallFixture(fixtureDirectory), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    const cleanupEntered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
    let pulls = 0, returns = 0
    const usage = { inputTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 11 }
    const stop = f.ctx.on('llm/stream', () => (async function* () {
      try {
        if (earlierUsage) { pulls++; yield { type: 'usage' as const, usage } }
        pulls++; entered.resolve(); await deliver.promise
        yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'late actual public output' } }
      } finally { returns++; cleanupEntered.resolve(); await finish.promise }
    })())
    let scope: Promise<unknown> | undefined, closing: ReturnType<typeof f.binding.drain> | undefined
    try {
      scope = f.scope(async (sender, controls) => {
        const actual = sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: f.price, controls, baseCallStartActivityId: null,
          parts: [{ local: 'late source' }] }, new AbortController().signal)
        await entered.promise
        const caller = new AbortController(), waiter = waitForExecution(actual, caller.signal), reason = new Error('only waiter left')
        caller.abort(reason); await expect(waiter).rejects.toBe(reason)
        let exited = false; void actual.then(() => { exited = true })
        closing = f.binding.drain(); let closed = false; void closing.then(() => { closed = true })
        expect(exited).toBe(false); expect(closed).toBe(false)
        deliver.resolve()
        await Promise.race([cleanupEntered.promise, actual.then(() => { throw new Error('Maintenance abandoned its issued public return') })])
        expect(exited).toBe(false); expect(closed).toBe(false)
        finish.resolve()
        const result = await actual
        expect(result.outcome.kind).toBe('cancelled')
        expect(result.response.streamOutcome.usage).toEqual(earlierUsage ? usage : undefined)
        expect(result.response.assembledResponse).toEqual([{ type: 'text', text: 'late actual public output' }])
        expect(f.sql(db => db.prepare('SELECT output FROM provider_measurements').get()!.output)).toBe(earlierUsage ? 11 : null)
        expect(f.sql(db => db.prepare('SELECT calculator FROM pending_call_calculations').all())).toEqual([{ calculator: 'local' }])
        expect(pulls).toBe(earlierUsage ? 2 : 1); expect(returns).toBe(1)
      })
      await scope
      expect((await closing!).release).toBe('released')
    } finally { deliver.resolve(); finish.resolve(); await Promise.allSettled([scope, closing]); stop(); await f.dispose() }
  })
})
