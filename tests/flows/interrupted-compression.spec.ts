import { it, expect } from 'vitest'
import { fork } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { waitForExecution } from '../../src/runtime/execution.js'
import { ownConstructionChild } from '../storage/fixtures/construction-process-ownership.js'
import { forkRoute, forkSessionFixture as fixture } from '../fork-session-fixture.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import { readShutterReplacement } from '../../src/source/replacement-carrier.js'

type Host = Awaited<ReturnType<typeof fixture>>

async function compression(host: Host) {
  const { items } = await host.ctx.shutter.readDecisionTasks(host.agent.id, {
    rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(host.agent.session.seq) },
    afterStartActivityId: null,
    limit: 10,
    openTaskStartActivityIds: [],
  })
  expect(items).toHaveLength(1)
  const value = items[0]!.compression
  if (!value) throw new Error('No authorization for this real decision')
  return value
}

it('resumes only the missing replacement of the original batch on the first request after restart', async () => {
  const name = 'interrupted-compression'
  const first = await fixture(name)
  let resumed: Host | undefined
  try {
    await first.seed(2)
    // Interrupt the real public turn only once a receipt is durably visible.
    const stop = first.ctx.on('shutter/runtime-read-change', (notice) => {
      if (
        notice.kind === 'committed' &&
        notice.sessionId === first.agent.id &&
        notice.change.kind === 'replacement-receipt'
      )
        first.agent.cancel({ kind: 'user' })
    })
    try {
      first.ctx.shutter.requestRollover(first.agent.session)
      const partial = await first.generate('Stop after the first block')
      expect(partial.statistics.completedCompressions).toBe(0)
    } finally {
      stop()
    }
    expect(first.adapter.maintenanceRequests).toHaveLength(2)
    const before = await compression(first)
    expect(before).toMatchObject({ authorizedTargets: 2, receivedTargets: 1, completion: null })
    expect(before.before).not.toBeNull()
    const original = await first.prefix()
    const carriers = (events: typeof original) =>
      events.flatMap((event) => {
        const read = readShutterReplacement(event)
        return read ? [read.marker.decisionKey] : []
      })
    expect(carriers(original)).toHaveLength(1)
    await first.dispose()
    resumed = await fixture(name, { root: first.root, resume: true })
    expect(await compression(resumed)).toEqual(before)
    expect(carriers(await resumed.prefix())).toEqual(carriers(original))
    expect(resumed.adapter.requests).toHaveLength(0)
    const overview = await resumed.generate('Continue after the interruption')
    expect(overview.statistics.completedCompressions).toBe(1)
    const done = await compression(resumed)
    expect(done.decisionActivityId).toBe(before.decisionActivityId)
    expect(done.before).toEqual(before.before)
    expect(done.receivedTargets).toBe(2)
    expect(done.completion?.afterMeasurementActivityId).toBeGreaterThan(
      before.before!.adoptionActivityId,
    )
    expect(resumed.adapter.requests).toHaveLength(1)
    const input = JSON.stringify(resumed.adapter.requests[0]!.messages)
    expect(input).toContain('Actual prepared fork detail 1')
    expect(input).toContain('Actual prepared fork detail 2')
    expect(input).not.toContain('UNIQUE FORK ORIGINAL BLOCK')
    await resumed.generate('Continue once more')
    expect(await compression(resumed)).toEqual(done)
    expect(resumed.adapter.maintenanceRequests).toHaveLength(0)
    const durable = await resumed.prefix()
    expect(durable.slice(0, original.length)).toEqual(original)
    expect(carriers(durable)).toEqual([...carriers(original), ...carriers(original)])
  } finally {
    try {
      await resumed?.dispose()
    } finally {
      await first.dispose()
    }
  }
})

// Read the actual file even after a host is gone. A carrier in JSONL must not
// become a confirmed replacement until the raw row and receipt commit together.
async function receipts(f: Host) {
  const db = await f.database()
  try {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    return {
      rawEnd: db.prepare('SELECT count(*) AS n FROM raw_events').get()!.n,
      applied: db
        .prepare('SELECT blockNumber FROM replacement_receipts ORDER BY activityId')
        .all()
        .map((r) => r.blockNumber),
      pending: db
        .prepare('SELECT blockNumber FROM pending_applications ORDER BY blockNumber')
        .all()
        .map((r) => r.blockNumber),
      after: db
        .prepare("SELECT activityId FROM local_measurements WHERE kind='after' ORDER BY activityId")
        .all()
        .map((r) => r.activityId),
      completed: db
        .prepare(
          'SELECT decisionActivityId, afterMeasurementActivityId FROM compression_completions',
        )
        .all(),
    }
  } finally {
    db.close()
  }
}

async function crash(f: Host, target: number, configuration: string) {
  const input = {
    configuration,
    storageRoot: f.storageRoot,
    directory: f.directory,
    route: forkRoute,
    sourceId: f.agent.id,
    target,
  }
  const child = fork(
    new URL('../fixtures/replacement-checkpoint-child.mjs', import.meta.url),
    [JSON.stringify(input)],
    {
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  )
  const owned = ownConstructionChild(
    child,
    createWriteStream(join(f.directory, 'checkpoint.out')),
    createWriteStream(join(f.directory, 'checkpoint.err')),
  )
  try {
    const held = await waitForExecution(owned.next(), AbortSignal.timeout(30000))
    expect(held.kind).toBe('durable')
    const carrier: SessionEvent = held.event
    expect(readShutterReplacement(carrier)?.marker.number).toBe(target)
    // Only this test's private DSH child is terminated, without a graceful stop.
    expect(child.kill('SIGKILL')).toBe(true)
    await owned.closed
    expect(await owned.close()).toMatchObject({
      actual: { code: null, signal: 'SIGKILL' },
      exit: { code: null, signal: 'SIGKILL' },
      errors: [],
    })
    return carrier
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await owned.closed
    await owned.close()
  }
}

it.runIf(process.platform !== 'win32').each([1, 2])(
  'recovers a durable replacement for block %i after SIGKILL before receipt commit',
  async (target) => {
    const name = 'crash-at-receipt-' + target
    const first = await fixture(name)
    let resumed: Host | undefined
    try {
      await first.seed(2)
      // Arrange genuine authorized work. Only the following process is killed.
      const stop = first.ctx.on('shutter/runtime-read-change', (notice) => {
        if (
          notice.kind === 'committed' &&
          notice.sessionId === first.agent.id &&
          notice.change.kind === 'before-adoption'
        )
          first.agent.cancel({ kind: 'user' })
      })
      try {
        first.ctx.shutter.requestRollover(first.agent.session)
        await first.generate('create one batch')
      } finally {
        stop()
      }
      const prepared = await compression(first)
      expect(prepared).toMatchObject({ authorizedTargets: 2, receivedTargets: 0, completion: null })
      expect(prepared.before).not.toBeNull()
      const config = join(first.directory, 'checkpoint.json')
      await copyFile(first.loaderConfiguration, config)
      await first.dispose()

      const carrier = await crash(first, target, config)
      const prior = await receipts(first)
      expect(prior).toEqual({
        rawEnd: carrier.seq,
        applied: target === 1 ? [] : [1],
        pending: target === 1 ? [1, 2] : [2],
        after: [],
        completed: [],
      })
      resumed = await fixture(name, { root: first.root, resume: true })
      const recovered = await compression(resumed)
      expect(recovered.before).toEqual(prepared.before)
      expect(recovered.decisionActivityId).toBe(prepared.decisionActivityId)
      expect(recovered.receivedTargets).toBe(target)
      expect(recovered.completion !== null).toBe(target === 2)
      const checkpoint = await receipts(resumed)
      expect(checkpoint.applied).toEqual(target === 1 ? [1] : [1, 2])
      expect(checkpoint.pending).toEqual(target === 1 ? [2] : [])
      expect(checkpoint.after).toEqual(
        target === 1 ? [] : [recovered.completion!.afterMeasurementActivityId],
      )
      expect(checkpoint.completed).toHaveLength(target === 1 ? 0 : 1)
      const prefix = await resumed.prefix()
      expect(prefix[carrier.seq]).toEqual(carrier)
      expect(prefix.filter((e) => readShutterReplacement(e))).toHaveLength(target)
      expect(resumed.adapter.requests).toEqual([])
      expect(resumed.adapter.maintenanceRequests).toEqual([])
      const result = await resumed.generate('continue after recovery')
      expect(result.statistics.completedCompressions).toBe(1)
      const done = await compression(resumed)
      expect(done.before).toEqual(prepared.before)
      expect(done.receivedTargets).toBe(2)
      expect(done.completion).not.toBeNull()
      if (target === 2) expect(done).toEqual(recovered)
      await resumed.generate('continue after the completed batch')
      await resumed.settleForeground(resumed.agent)
      expect(await compression(resumed)).toEqual(done)
      expect(resumed.adapter.maintenanceRequests).toEqual([])
      expect(resumed.adapter.requests).toHaveLength(2)
      for (const req of resumed.adapter.requests) {
        const sent = JSON.stringify(req.messages)
        expect(sent).toContain('Actual prepared fork detail 1')
        expect(sent).toContain('Actual prepared fork detail 2')
        expect(sent).not.toContain('UNIQUE FORK ORIGINAL BLOCK')
      }
      const durable = await resumed.prefix()
      expect(durable.slice(0, prefix.length)).toEqual(prefix)
      const markers = durable.flatMap((e) => readShutterReplacement(e)?.marker ?? [])
      expect(markers.map((m) => m.number)).toEqual([1, 2])
      expect(
        markers.every((m) => m.decisionKey === readShutterReplacement(carrier)!.marker.decisionKey),
      ).toBe(true)
      expect(await receipts(resumed)).toEqual({
        rawEnd: durable.length,
        applied: [1, 2],
        pending: [],
        after: [done.completion!.afterMeasurementActivityId],
        completed: [
          {
            decisionActivityId: prepared.decisionActivityId,
            afterMeasurementActivityId: done.completion!.afterMeasurementActivityId,
          },
        ],
      })
    } finally {
      try {
        await resumed?.dispose()
      } finally {
        await first.dispose()
      }
    }
  },
  90000,
)
