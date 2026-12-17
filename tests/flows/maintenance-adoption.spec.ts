import { expect, it } from 'vitest'
import type { ContextMeter } from '../../src/measurement/context-meter.js'
import { waitForExecution } from '../../src/runtime/execution.js'
import { pauseComparison } from '../maintenance-comparison.js'
import { observeLoaderNativeOwners } from '../loader-native-owners.js'
import { maintenancePublicFixture as fixture } from '../maintenance-public-fixture.js'

type Host = Awaited<ReturnType<typeof fixture>>
type Timing = Parameters<typeof pauseComparison>[1]

function summaries(f: Host) {
  const jobs = Array.from({ length: 2 }, () => ({
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    settled: Promise.withResolvers<boolean>(),
  }))
  let starts = 0,
    ends = 0
  const stop = f.ctx.on('shutter/maintenance-settled', (op, ok) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary')
      jobs[ends++]?.settled.resolve(ok)
  })
  f.setHook(async (_request, kind) => {
    if (kind !== 'preparation') return
    const job = jobs[starts++]
    if (!job) throw new Error('Duplicate summary preparation')
    job.entered.resolve()
    await job.release.promise
  })
  return {
    first: jobs[0]!,
    second: jobs[1]!,
    close() {
      for (const job of jobs) job.release.resolve()
      stop()
    },
  }
}

// Use ordered production readers: DSH idle can precede the final raw commit.
async function targets(f: Host) {
  const numbers: number[] = []
  for (const task of await f.decisions()) {
    expect(task.endActivityId).not.toBeNull()
    const detail = await f.ctx.shutter.readCallDetails(f.agent.id, {
      kind: 'decision-task',
      taskStartActivityId: task.startActivityId,
    })
    numbers.push(...detail.decision!.choices.map((choice) => choice.blockNumber))
  }
  return numbers
}

async function exercise(f: Host, meter: ContextMeter, timing: Timing, signal: AbortSignal) {
  const jobs = summaries(f)
  const { first, second } = jobs
  const wait = <T>(p: Promise<T>) => waitForExecution(p, signal)
  let gate: ReturnType<typeof pauseComparison> | undefined, turn: Promise<void> | undefined
  try {
    await f.seed()
    await wait(first.entered.promise)
    const original = (await f.summaries()).find((task) => task.endActivityId === null)!
    expect(original).toBeDefined()
    await f.generate('UNIQUE RAW BLOCK 2 '.repeat(11000))
    await f.generate('seal the second block while the first summary runs')
    await f.generate('keep the open block separate')
    expect(
      (await f.blocks()).filter((b) => b.sealActivityId !== null && b.summary === null),
    ).toHaveLength(2)
    expect(
      (await f.summaries()).find((t) => t.startActivityId === original.startActivityId)
        ?.endActivityId,
    ).toBeNull()
    first.release.resolve()
    expect(await wait(first.settled.promise)).toBe(true)
    await f.generate('start the second preparation')
    await wait(second.entered.promise)
    const pending = (await f.summaries()).find(
      (t) => t.startActivityId !== original.startActivityId,
    )!
    expect(pending.endActivityId).toBeNull()
    expect((await f.overview()).statistics.summarizedBlocks).toBe(1)
    expect(await targets(f)).toEqual([])

    const start = f.trace.length
    const cancelled = timing === 'cancel before adoption'
    gate = pauseComparison(meter, timing)
    turn = f.generate('decide on the already prepared first block')
    if (timing !== 'still preparing') {
      await wait(
        Promise.race([
          gate.entered,
          turn.then(() => {
            throw new Error('Request missed the selected comparison')
          }),
        ]),
      )
      expect(f.trace.slice(start)).toEqual([])
      second.release.resolve()
      expect(await wait(second.settled.promise)).toBe(true)
      expect((await f.overview()).statistics.summarizedBlocks).toBe(2)
      expect(await targets(f)).toEqual([])
      if (cancelled) f.agent.cancel({ kind: 'user' })
      gate.release()
    }
    await wait(turn)
    expect(f.trace.slice(start)).toEqual(cancelled ? [] : ['decision', 'foreground'])
    expect(await targets(f)).toEqual(cancelled ? [] : [1])
    expect(f.replacements()).toHaveLength(cancelled ? 0 : 1)
    expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
      cancelled ? 'raw' : 'reduced',
      'raw',
    ])
    if (!cancelled) {
      const body = JSON.stringify(f.adapter.requests.at(-1)!.messages)
      expect(body).not.toContain('UNIQUE RAW BLOCK 1')
      expect(body).toContain('UNIQUE RAW BLOCK 2')
    }
    if (timing === 'still preparing') {
      expect(
        (await f.summaries()).find((t) => t.startActivityId === pending.startActivityId)
          ?.endActivityId,
      ).toBeNull()
      second.release.resolve()
      expect(await wait(second.settled.promise)).toBe(true)
    }
    const completed = await f.summaries()
    expect(completed).toHaveLength(2)
    expect(completed.every((t) => t.endActivityId !== null)).toBe(true)

    // Only a later request can adopt the newly prepared block. An explicit
    // request makes this independent of how much waiting the first batch reset.
    const offset = f.adapter.requests.length
    const messages = [
      'adopt the remaining eligible blocks',
      'continue with the new representations',
    ]
    f.ctx.shutter.requestRollover(f.agent.session)
    for (const message of messages) await f.generate(message)
    await f.settleForeground(f.agent)
    expect(await targets(f)).toEqual([1, 2])
    expect(f.replacements()).toHaveLength(2)
    expect(f.trace.filter((k) => k === 'preparation')).toHaveLength(2)
    expect((await f.blocks()).slice(0, 2).map((b) => b.representation)).toEqual([
      'reduced',
      'reduced',
    ])
    const sent = f.adapter.requests.slice(offset)
    expect(sent).toHaveLength(messages.length)
    for (const [i, request] of sent.entries()) {
      const body = JSON.stringify(request.messages)
      expect(body).toContain(messages[i])
      expect(body).not.toContain('UNIQUE RAW BLOCK')
    }
  } finally {
    gate?.close()
    jobs.close()
    await turn
  }
}

it.for(['still preparing', 'plan measured', 'cache compared', 'cancel before adoption'] as const)(
  'uses only the original decision candidates when summary two finishes at %s',
  { timeout: 90000 },
  async (timing, test) => {
    let meter: ContextMeter | undefined
    const scope = observeLoaderNativeOwners((event) => {
      if (event.kind === 'meter') meter = event.owner
    })
    let f: Host | undefined
    try {
      f = await fixture({ fixedCost: 1, seedRepetitions: 11000 })
      if (!meter) throw new Error('The real Loader did not construct a meter')
      await exercise(f, meter, timing, AbortSignal.any([test.signal, AbortSignal.timeout(60000)]))
    } finally {
      try {
        await f?.dispose()
      } finally {
        scope.restore()
      }
    }
  },
)
