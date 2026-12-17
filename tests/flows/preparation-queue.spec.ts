import { expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'

it('queues whole 64K batches during a slow summary and drains in seal order without another request', async ({
  signal,
}) => {
  const f = await fixture({ fixedCost: 1_000_000 })
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const drained = Promise.withResolvers<void>()
  const batches: number[][] = []
  const models: string[] = []
  let completed = 0
  const stop = f.ctx.on('shutter/maintenance-settled', (op, success) => {
    if (
      op.session === f.agent.session &&
      op.reference.kind === 'summary' &&
      success &&
      ++completed === 3
    )
      drained.resolve()
  })
  try {
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      batches.push(requestedBlocks(request).map((block) => block.id))
      models.push(request.model)
      if (batches.length === 1) {
        entered.resolve()
        await release.promise
      }
    })
    const seal = async (key: string, size: number) => {
      await f.generate(key + ' apple'.repeat(size))
      await f.generate('seal ' + key)
    }
    await seal('ONE', 66000)
    await waitForExecution(entered.promise, signal)
    await seal('TWO', 33000)
    await seal('THREE', 34000)
    f.selectModel('costly')
    await seal('FOUR', 66000)
    await seal('TAIL', 5000)
    expect(batches).toEqual([[1]])
    expect(await f.summaries()).toHaveLength(1)
    const foreground = f.adapter.requests.length
    release.resolve()
    await waitForExecution(drained.promise, AbortSignal.timeout(30000))
    expect(f.adapter.requests).toHaveLength(foreground)
    expect(batches).toEqual([[1], [2, 3], [4]])
    expect(models).toEqual(['fixed', 'fixed', 'costly'])
    const tasks = await f.summaries()
    const blocks = await f.blocks()
    expect(tasks.map((task) => task.blockNumbers)).toEqual(batches)
    for (const [i, task] of tasks.entries()) {
      expect(task.endActivityId).not.toBeNull()
      if (i) expect(task.startActivityId).toBeGreaterThan(tasks[i - 1]!.endActivityId!)
      const last = blocks[task.blockNumbers.at(-1)! - 1]!
      expect(task.sourceEndActivityId).toBe(last.sealActivityId)
      for (const number of task.blockNumbers)
        expect(blocks[number - 1]!.rating!.foregroundHistoryMeasurementActivityId).toBe(
          last.foregroundHistoryMeasurementActivityId,
        )
    }
    expect(blocks[4]!.summary).toBeNull()
    expect((await f.overview()).volume.pendingTokens).toBeLessThan(64000)
    await f.generate('next ordinary request')
    expect(batches).toHaveLength(3)
    expect(f.adapter.requests).toHaveLength(foreground + 1)
    expect(await f.decisions()).toHaveLength(0)
  } finally {
    release.resolve()
    stop()
    await f.dispose()
  }
}, 120_000)

it('prepares a full batch despite expensive K and leaves a small tail alone when Hmax exceeds cheap K', async ({
  signal,
}) => {
  // A single tier with hit=miss=1 makes K equal to the route's fixed cost.
  const f = await fixture()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const batches: number[][] = []
  const stop = f.ctx.on('shutter/maintenance-settled', (op, success) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary' && success)
      (batches.length === 1 ? first : second).resolve()
  })
  try {
    f.setHook(async (request, kind) => {
      if (kind === 'preparation') batches.push(requestedBlocks(request).map((block) => block.id))
    })
    await f.generate('FIRST' + ' apple'.repeat(65000))
    await f.generate('seal first batch')
    await waitForExecution(first.promise, signal)
    await f.generate('SECOND' + ' apple'.repeat(65000))
    await f.generate('seal with K = 1000000')
    await waitForExecution(second.promise, signal)
    expect(batches).toEqual([[1], [2]])
    expect(await f.decisions()).toHaveLength(0)
    await f.generate('TAIL' + ' apple'.repeat(5000))
    await f.generate('seal the tail')
    await f.generate('charge one foreground call after the tail loses protection')
    await f.settleForeground(f.agent)
    const pending = await f.overview()
    expect(pending.volume.pendingTokens).toBeGreaterThan(4000)
    expect(pending.volume.pendingTokens).toBeLessThan(64000)
    expect(pending.waiting.Hkv.amount).toBeGreaterThan(1.1)
    expect(pending.waiting.Hu.amount).toBeGreaterThan(0)
    f.selectModel('cheap')
    await f.generate('K = 1. Decide on the first two blocks only.')
    await f.generate('continue after the decision')
    expect(await f.decisions()).toHaveLength(1)
    expect(f.replacements()).toHaveLength(2)
    expect(batches).toEqual([[1], [2]])
    expect((await f.blocks())[2]!.summary).toBeNull()
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain('TAIL')
  } finally {
    stop()
    await f.dispose()
  }
}, 90000)

it('rebuilds pending batches on reopen and drains them before force supplements the short tail', async ({
  signal,
}) => {
  const f = await fixture()
  let reopened: typeof f | undefined
  const started = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  try {
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      request.signal!.addEventListener('abort', () => stopped.resolve(), { once: true })
      started.resolve()
      await stopped.promise
    })
    await f.generate('FIRST' + ' apple'.repeat(65000))
    await f.generate('seal the first batch')
    await waitForExecution(started.promise, signal)
    await f.generate('SECOND' + ' apple'.repeat(65000))
    await f.generate('seal the next batch')
    await f.generate('TAIL' + ' apple'.repeat(5000))
    await f.generate('leave a small tail')
    await f.settleForeground(f.agent)
    const [original] = await f.summaries()
    expect(original!.blockNumbers).toEqual([1])
    await f.stop()
    expect(f.trace.filter((kind) => kind === 'preparation')).toHaveLength(1)
    reopened = await fixture({ root: f.root, resume: true })
    const batches: number[][] = []
    reopened.setHook(async (request, kind) => {
      if (kind === 'preparation') batches.push(requestedBlocks(request).map((block) => block.id))
    })
    reopened.ctx.shutter.requestRollover(reopened.agent.session)
    await reopened.generate('force after restart')
    expect(batches).toEqual([[1], [2], [3]])
    expect(reopened.trace).toEqual([
      'preparation',
      'preparation',
      'preparation',
      'decision',
      'foreground',
    ])
    const tasks = await reopened.summaries()
    expect(tasks[0]!.startActivityId).toBe(original!.startActivityId)
    expect(tasks[0]!.endActivityId).toBeNull()
    expect(tasks[1]!.sourceEndActivityId).toBe(original!.sourceEndActivityId)
    expect(reopened.replacements()).toHaveLength(3)
    await reopened.generate('normal continuation')
    expect(reopened.adapter.requests).toHaveLength(2)
    expect(batches).toHaveLength(3)
    expect(await reopened.decisions()).toHaveLength(1)
  } finally {
    stopped.resolve()
    await reopened?.dispose()
    await f.dispose()
  }
}, 120000)
