import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterAll, afterEach, expect, it } from 'vitest'
import type { ContextMeter } from '../src/measurement/context-meter.js'
import { observeLoaderNativeOwners } from './loader-native-owners.js'
import { pauseComparison } from './maintenance-comparison.js'
import { waitForExecution } from '../src/runtime/execution.js'
import type { ShutterStartup } from '../src/runtime/startup.js'
import { findStorageOwnerForAgent } from '../src/storage/core/owner.js'
import { readCallDetails } from '../src/storage/reads/call-detail-reads.js'
import type { ActivityId } from '../src/storage/primitives.js'
import {
  maintenanceReadDatabase,
  maintenancePublicFixture as fixture,
} from './maintenance-public-fixture.js'

// Install before the first official Loader import. Native ESM caches the resolved
// constructors across cases, but each fixture creates and disposes its own meter.
let observedMeter: ContextMeter | undefined
const native = observeLoaderNativeOwners((event) => {
  if (event.kind === 'meter') observedMeter = event.owner
})
afterEach(() => {
  observedMeter = undefined
})
afterAll(() => native.restore())

/** Original objects can be nested in actual task/observer aggregates; no text recategorisation. */
function contains(value: unknown, target: unknown, seen = new Set<unknown>()): boolean {
  if (value === target) return true
  if (value === null || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  return ['cause', 'errors', 'secondary'].some((key) => {
    const next: unknown = Reflect.get(value, key)
    return Array.isArray(next)
      ? next.some((item) => contains(item, target, seen))
      : contains(next, target, seen)
  })
}

/** Fail a decision, accrue enough waiting to retry it, and seal a separate backlog.
 * Only a full batch may execute before the recovery decision. */
async function silencedDecision(size: number) {
  const f = await fixture({ fixedCost: 1 })
  try {
    await f.seed()
    const remove = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
    f.setHook(async (_request, kind) => {
      if (kind === 'decision') throw new LlmError('Initial decision offline', 'AUTH')
    })
    try {
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('explicit initial preparation and failed decision')
    } finally {
      remove()
      f.setHook(undefined)
    }
    const muted = (await f.overview()).maintenance.instruction!
    expect(muted.kind).toBe('silence')
    expect((await f.summaries()).filter((task) => task.endActivityId !== null)).toHaveLength(1)
    f.selectModel('cheap')
    await f.generate('BACKLOG' + ' apple'.repeat(size))
    await f.generate('seal the backlog')
    await f.generate('accrue real waiting')
    await f.settleForeground(f.agent)
    expect(
      (await f.blocks()).some((block) => block.sealActivityId !== null && block.summary === null),
    ).toBe(true)
    expect((await f.overview()).waiting.Hkv.amount).toBeGreaterThan(1)
    return { f, muted }
  } catch (cause: unknown) {
    const [closed] = await Promise.allSettled([f.dispose()])
    if (closed.status === 'rejected' && closed.reason !== cause)
      throw new AggregateError(
        [cause, closed.reason],
        'Recovery ownership setup and host exit failed',
        { cause },
      )
    throw cause
  }
}

/** This is the actual registered adapter's iterator. Its pending next and return are not
 * declared exited until cancellation and the explicit cleanup gate have both completed. */
async function* heldSummary(
  request: GenerateOptions,
  entered: () => void,
  stopping: () => void,
  cleanup: Promise<void>,
): AsyncIterable<StreamChunk> {
  const signal = request.signal
  if (signal === undefined)
    throw new Error('Actual maintenance adapter omitted its execution signal')
  try {
    yield {
      type: 'usage',
      usage: { inputTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 11 },
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"records":[' } }
    entered() // Both public values were delivered before cancellation.
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
  } finally {
    stopping()
    await cleanup
  }
}

it('keeps a short backlog out of recovery even if a failed decision has enough waiting to retry', async () => {
  const { f, muted } = await silencedDecision(5000)
  try {
    const before = f.trace.length
    f.setHook(async (_request, kind) => {
      if (kind === 'decision') throw new LlmError('retry failed', 'AUTH')
    })
    const [failed] = await Promise.all([
      f.ctx.shutter.retryMaintenance(f.agent.id),
      f.generate('continue after error'),
    ])
    expect(failed).toEqual({ status: 'failed', message: 'retry failed' })
    expect((await f.overview()).maintenance.instruction).toEqual(muted)
    f.setHook(undefined)
    const [retry] = await Promise.all([
      f.ctx.shutter.retryMaintenance(f.agent.id),
      f.generate('try again'),
    ])
    expect(retry).toEqual({ status: 'resumed' })
    await f.generate('continue')
    expect(f.trace.slice(before)).toEqual([
      'decision',
      'foreground',
      'decision',
      'foreground',
      'foreground',
    ])
    expect(f.replacements()).toHaveLength(1)
    expect((await f.blocks())[1]!.summary).toBeNull()
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('BACKLOG')
  } finally {
    await f.dispose()
  }
})

it('keeps the accepted catch-up batch when the following decision fails, then retries only that decision', async () => {
  const { f, muted } = await silencedDecision(66000)
  try {
    let before = f.trace.length
    f.setHook(async (_request, kind) => {
      if (kind === 'preparation') throw new LlmError('backlog failed', 'AUTH')
    })
    const retry = async () =>
      (
        await Promise.all([
          f.ctx.shutter.retryMaintenance(f.agent.id),
          f.generate('resume and continue'),
        ])
      )[0]
    expect(await retry()).toEqual({ status: 'failed', message: 'backlog failed' })
    expect(f.trace.slice(before)).toEqual(['preparation', 'foreground'])
    expect((await f.overview()).maintenance.instruction).toEqual(muted)
    before = f.trace.length
    f.setHook(async (_request, kind) => {
      if (kind === 'decision') throw new LlmError('decision failed', 'AUTH')
    })
    expect(await retry()).toEqual({ status: 'failed', message: 'decision failed' })
    expect(f.trace.slice(before)).toEqual(['preparation', 'decision', 'foreground'])
    expect((await f.overview()).maintenance.instruction).toEqual(muted)
    const completed = (await f.summaries()).at(-1)!
    expect(completed.endActivityId).not.toBeNull()
    expect(completed.endActivityId!).toBeLessThan((await f.decisions()).at(-1)!.startActivityId)
    before = f.trace.length
    f.setHook(undefined)
    expect(await retry()).toEqual({ status: 'resumed' })
    await f.generate('continue normally')
    expect(f.trace.slice(before)).toEqual(['decision', 'foreground', 'foreground'])
    expect((await f.summaries()).at(-1)).toEqual(completed)
    expect(f.ctx.shutterUI.snapshot().errors).toEqual([])
  } finally {
    await f.dispose()
  }
}, 90000)

it.for([false, true] as const)(
  'joins the cancelled catch-up stream and accounts its usage before recovery exits (observer failure=%s)',
  { timeout: 90000 },
  async (failObserver, test) => {
    const { f, muted } = await silencedDecision(66000)
    const entered = Promise.withResolvers<void>(),
      stopping = Promise.withResolvers<void>(),
      cleanup = Promise.withResolvers<void>()
    const error = new Error('summary settlement notification failed')
    let task: ActivityId | undefined,
      finished = false
    const stop = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
      if (op.session === f.agent.session && op.reference.kind === 'summary' && !ok) {
        task = op.reference.taskStartActivityId
        if (failObserver) throw error
      }
    })
    try {
      const before = (await f.decisions()).length
      f.setHook(async (request, kind) =>
        kind === 'preparation'
          ? heldSummary(request, entered.resolve, stopping.resolve, cleanup.promise)
          : undefined,
      )
      const retry = f.ctx.shutter.retryMaintenance(f.agent.id).then(
        (value) => {
          finished = true
          return value
        },
        (cause) => {
          finished = true
          return cause as unknown
        },
      )
      const request = f.generate('abort during catch-up')
      await waitForExecution(entered.promise, test.signal)
      f.agent.cancel({ kind: 'user' })
      await waitForExecution(stopping.promise, test.signal)
      expect(finished).toBe(false)
      expect(await f.decisions()).toHaveLength(before)
      expect(
        f.ctx.shutterUI.snapshot().footers.find((footer) => footer.owner === f.agent.id)
          ?.retryActive,
      ).toBe(true)
      cleanup.resolve()
      const [result] = await Promise.all([retry, request])
      if (task === undefined) throw new Error('Missing cancelled summary identity')
      const selection = { kind: 'summary-task' as const, taskStartActivityId: task }
      const detail = async () => {
        if (!failObserver) return f.ctx.shutter.readCallDetails(f.agent.id, selection)
        expect(contains(result, error)).toBe(true)
        const status: ShutterStartup['readExecutionStatus'] = Reflect.get(
          f.ctx.shutter,
          'readExecutionStatus',
        )
        expect(
          contains(Reflect.apply(status, f.ctx.shutter, [f.agent.session])?.failure?.cause, error),
        ).toBe(true)
        const owner = findStorageOwnerForAgent(f.agent)
        if (!owner?.bindingDrain) throw new Error('Missing hard failure drain')
        expect((await owner.bindingDrain).release).toBe('released')
        const db = await maintenanceReadDatabase(f)
        try {
          return readCallDetails(db, selection)
        } finally {
          db.close()
        }
      }
      const cancelled = await detail()
      expect(cancelled.summaryResults).toEqual([])
      expect(cancelled.calls).toHaveLength(1)
      expect(cancelled.calls[0]!.end?.kind).toBe('cancelled')
      expect(cancelled.calls[0]!.provider?.quantities).toEqual({
        uncachedInput: 17,
        cacheRead: 2,
        cacheWrite: 0,
        output: 11,
      })
      expect(cancelled.calls[0]!.local).not.toBeNull()
      expect(cancelled.calls[0]!.pendingCalculations).toEqual([])
      if (!failObserver) {
        expect((await f.overview()).maintenance.instruction).toEqual(muted)
        f.setHook(undefined)
        const [resumed] = await Promise.all([
          f.ctx.shutter.retryMaintenance(f.agent.id),
          f.generate('complete recovery'),
        ])
        expect(resumed).toEqual({ status: 'resumed' })
        await f.generate('continue after cancellation')
        expect((await f.summaries()).filter((t) => t.endActivityId !== null)).toHaveLength(2)
      }
    } finally {
      cleanup.resolve()
      stop()
      const [closed] = await Promise.allSettled([f.dispose()])
      if (closed.status === 'rejected' && !contains(closed.reason, error)) throw closed.reason
    }
  },
)

it('does not ask the model twice when a concurrent summary changes the final cache reference', async (test) => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<boolean>()
  const installed = Promise.withResolvers<ReturnType<typeof pauseComparison>>()
  const limit = AbortSignal.any([test.signal, AbortSignal.timeout(60000)])
  const wait = <T>(pending: Promise<T>) => waitForExecution(pending, limit)
  let gate: ReturnType<typeof pauseComparison> | undefined
  const f = await fixture({ seedRepetitions: 11000 })
  let request: Promise<unknown> | undefined
  try {
    const meter = observedMeter
    if (!meter) throw new Error('The official Loader did not construct a meter')
    const first = Promise.withResolvers<void>()
    const firstDone = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
      if (op.reference.kind === 'summary' && ok) first.resolve()
    })
    await f.seed()
    await wait(first.promise)
    firstDone()
    await f.generate('one more paid call with the first block waiting')
    await f.settleForeground(f.agent)
    // The first real call on the new route establishes its price and cache reference
    // before the next precheck can use them for both maintenance calls.
    f.selectModel('cheap')
    await f.generate('SECOND' + ' apple'.repeat(66000))
    await f.settleForeground(f.agent)
    expect((await f.overview()).waiting.Hkv.amount).toBeGreaterThan(1)
    const before = f.trace.length
    const stop = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
      if (op.session === f.agent.session && op.reference.kind === 'summary') settled.resolve(ok)
    })
    f.setHook(async (_request, kind) => {
      if (kind === 'preparation') {
        started.resolve()
        await wait(release.promise)
      }
      if (kind === 'decision') {
        await wait(started.promise)
        gate = pauseComparison(meter, 'cache compared')
        installed.resolve(gate)
      }
    })
    request = f.generate('seal second batch')
    const missed = request.then(() => {
      throw new Error(`Request missed the comparison. Calls: ${f.trace.slice(before).join(', ')}`)
    })
    const comparison = await wait(Promise.race([installed.promise, missed]))
    await wait(Promise.race([comparison.entered, missed]))
    release.resolve()
    expect(await wait(settled.promise)).toBe(true)
    comparison.release()
    await request
    stop()
    f.setHook(undefined)
    const concurrentCalls = f.trace.slice(before)
    expect(new Set(concurrentCalls.slice(0, 2))).toEqual(new Set(['preparation', 'decision']))
    expect(concurrentCalls.slice(2)).toEqual(['foreground'])
    const retry = (await f.decisions()).at(-1)!
    expect(retry.endActivityId).toBeNull()
    expect(f.replacements()).toHaveLength(0)
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('UNIQUE RAW BLOCK 1')
    const after = f.trace.length
    await f.generate('New request, new comparison')
    expect(f.trace.slice(after)).toEqual(['decision', 'foreground'])
    expect((await f.decisions()).at(-1)!.endActivityId).not.toBeNull()
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain('UNIQUE RAW BLOCK 1')
  } finally {
    release.resolve()
    gate?.close()
    try {
      await request
    } finally {
      await f.dispose()
    }
  }
}, 90000)
