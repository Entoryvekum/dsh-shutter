import { LlmError } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import type { ActivityId } from '../../src/storage/primitives.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'

it('catches up in seal order after a silenced decision and resumes only the failed batch after restart', async () => {
  const f = await fixture()
  let reopened: typeof f | undefined
  const starts: ActivityId[] = []
  const remove = f.ctx.on('shutter/runtime-read-change', (notice) => {
    if (
      notice.kind === 'committed' &&
      notice.sessionId === f.agent.id &&
      notice.change.kind === 'foreground-request-start'
    )
      starts.push(notice.change.activityId)
  })
  const silent = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  try {
    f.selectModel('cheap')
    await f.seed()
    f.setHook(async (_, kind) => {
      if (kind === 'decision') throw new LlmError('decision offline', 'AUTH')
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('keep using the original conversation')
    silent()
    const mode = (await f.overview()).maintenance
    expect(mode.mode).toBe('silenced')
    f.setHook(undefined)
    const sinceSilence = f.trace.length
    for (const [marker, size] of [
      ['FIRST', 66000],
      ['SECOND', 65000],
      ['TAIL', 5000],
    ] as const) {
      await f.generate(marker + ' apple'.repeat(size))
      await f.generate('seal ' + marker)
    }
    await f.settleForeground(f.agent)
    expect(f.trace.slice(sinceSilence)).toEqual(Array(6).fill('foreground'))
    // Single tier, equal hit and miss prices, no receipt or quality loss. K is the
    // configured fixed cost of 1. Even the known waiting alone exceeds its upper bound.
    expect((await f.overview()).waiting.Hkv.amount).toBeGreaterThan(1.1)
    const pending = (await f.blocks()).filter((b) => b.sealActivityId !== null && !b.summary)
    expect(pending.map((b) => b.blockNumber)).toEqual([2, 3, 4])
    expect(pending.map((b) => b.volumeMeasurementActivityId)).toEqual([null, null, null])
    const before = starts.slice()
    const calls = (host: typeof f) =>
      Promise.all(
        before.map(
          async (startActivityId) =>
            (
              await host.ctx.shutter.readCallDetails(host.agent.id, {
                kind: 'call',
                startActivityId,
              })
            ).calls[0]!,
        ),
      )
    const history = await calls(f)
    expect(history).toHaveLength(f.adapter.requests.length)
    const batches: number[][] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      batches.push(requestedBlocks(request).map((block) => block.id))
      if (batches.length === 2) throw new LlmError('batch interrupted', 'AUTH')
    })
    const [failed] = await Promise.all([
      f.ctx.shutter.retryMaintenance(f.agent.id),
      f.generate('continue despite a second batch failure'),
    ])
    expect(failed).toEqual({ status: 'failed', message: 'batch interrupted' })
    expect(batches).toEqual([[2], [3]])
    expect(f.trace.slice(sinceSilence + 6)).toEqual(['preparation', 'preparation', 'foreground'])
    expect((await f.overview()).maintenance).toEqual(mode)
    const interrupted = await f.blocks()
    expect(interrupted[1]!.rating!.foregroundHistoryMeasurementActivityId).toBe(
      pending[0]!.foregroundHistoryMeasurementActivityId,
    )
    expect(interrupted[2]!.summary).toBeNull()
    expect(interrupted[2]!.volumeMeasurementActivityId).not.toBeNull()
    expect(interrupted[3]!.volumeMeasurementActivityId).toBeNull()
    await f.settleForeground(f.agent)
    const settled = await f.overview()
    const raw = f.agent.session.snapshotEvents()
    await f.stop()
    const db = await maintenanceReadDatabase(f)
    try {
      for (const block of pending.slice(0, 2)) {
        const sample = db
          .prepare(
            'SELECT contextMeasurementActivityId,rawContextTokens-hiddenContextTokens AS volume FROM block_measurements WHERE blockNumber=?',
          )
          .all(block.blockNumber)
        const first = db
          .prepare(
            "SELECT activityId FROM local_measurements WHERE kind='context' AND foregroundHistoryMeasurementActivityId IS NOT NULL AND basisActivityId>=? ORDER BY basisActivityId,activityId LIMIT 1",
          )
          .get(block.sealActivityId!)!
        expect(sample).toHaveLength(1)
        expect(sample[0]!.contextMeasurementActivityId).toBe(first.activityId)
        expect(Number(sample[0]!.volume)).toBeGreaterThan(64000)
      }
    } finally {
      db.close()
    }
    reopened = await fixture({ root: f.root, resume: true })
    expect((await reopened.overview()).maintenance).toEqual(mode)
    expect((await reopened.overview()).provider).toEqual(settled.provider)
    expect((await reopened.overview()).local).toEqual(settled.local)
    // The current request now has a large setup cost. This must not suppress
    // the unfinished historical batch or force the small tail into it.
    reopened.selectModel('costly')
    const [resumed] = await Promise.all([
      reopened.ctx.shutter.retryMaintenance(reopened.agent.id),
      reopened.generate('finish the outstanding batch'),
    ])
    expect(resumed).toEqual({ status: 'resumed' })
    expect(reopened.trace).toEqual(['preparation', 'foreground'])
    expect(requestedBlocks(reopened.adapter.maintenanceRequests[0]!).map((b) => b.id)).toEqual([3])
    const blocks = await reopened.blocks()
    expect(blocks[1]!.summary).toEqual(interrupted[1]!.summary)
    expect(blocks[2]!.rating!.foregroundHistoryMeasurementActivityId).toBe(
      pending[1]!.foregroundHistoryMeasurementActivityId,
    )
    expect(blocks[3]!.summary).toBeNull()
    const completed = (await reopened.summaries()).filter((task) => task.endActivityId !== null)
    expect(completed.map((t) => t.blockNumbers)).toEqual([[1], [2], [3]])
    const resume = (await reopened.overview()).maintenance.instruction!
    expect(resume).toMatchObject({
      kind: 'resume',
      resumesActivityId: mode.instruction!.activityId,
    })
    expect(completed.at(-1)!.endActivityId!).toBeLessThan(resume.activityId)
    await reopened.generate('another ordinary turn')
    expect(reopened.trace).toEqual(['preparation', 'foreground', 'foreground'])
    expect(reopened.replacements()).toEqual([])
    expect(reopened.agent.session.snapshotEvents().slice(0, raw.length)).toEqual(raw)
    expect(await calls(reopened)).toEqual(history)
    const sent = JSON.stringify(reopened.adapter.requests.at(-1)!.messages)
    for (const marker of ['FIRST apple', 'SECOND apple', 'TAIL apple', 'another ordinary turn'])
      expect(sent).toContain(marker)
  } finally {
    remove()
    silent()
    await reopened?.dispose()
    await f.dispose()
  }
}, 180_000)
