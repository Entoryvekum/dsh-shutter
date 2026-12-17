import { describe, expect, it } from 'vitest'
import type { ShutterStartup } from '../src/runtime/startup.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenancePublicFixture, maintenanceInput, pauseMaintenanceCommit } from './maintenance-public-fixture.js'

describe('permanent authorization resumed at an ordinary boundary', () => {
  it('does not reprice or hard-lock an original authorization when only the next model route lacks a price', async () => {
    const f = await maintenancePublicFixture(), commit = pauseMaintenanceCommit(f, 'complete-decision')
    try {
      await f.seed()
      const foreground = f.adapter.requests.length
      f.ctx.shutter.requestRollover(f.agent.session)
      f.agent.followup(maintenanceInput('authorize the real decision before this turn is cancelled'))
      await waitForExecution(commit.entered, AbortSignal.timeout(10_000))
      f.agent.cancel({ kind: 'user' })
      commit.release(); await f.agent.whenIdle(); await f.overview()
      const tasks = await f.decisions()
      expect(tasks).toHaveLength(1)
      const before = (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: tasks[0]!.startActivityId })).decision!
      expect(before.authorizedBlockNumbers).toEqual([1]); expect(before.receipts).toEqual([])
      expect(f.replacements()).toEqual([])

      f.selectModel('unknown')
      await f.generate('continue already authorized work while the next send has no configured price')
      const read: ShutterStartup['readExecutionStatus'] = Reflect.get(f.ctx.shutter, 'readExecutionStatus')
      expect(Reflect.apply(read, f.ctx.shutter, [f.agent.session])?.failure).toBeNull()
      expect((await f.blocks())[0]!.representation).toBe('reduced')
      expect(f.adapter.requests).toHaveLength(foreground) // The unpriced NEW model call must still be rejected.
      const after = (await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'decision-task', taskStartActivityId: tasks[0]!.startActivityId })).decision!
      expect(after.activityId).toBe(before.activityId); expect(after.decisionKey).toBe(before.decisionKey)
      expect(after.amounts).toEqual(before.amounts); expect(after.receipts.map(value => value.blockNumber)).toEqual([1])
      expect(f.trace.filter(kind => kind === 'preparation')).toHaveLength(1)
      expect(f.trace.filter(kind => kind === 'decision')).toHaveLength(1)

      f.selectModel('costly'); await f.generate('the healthy configured route remains usable')
      expect(f.adapter.requests).toHaveLength(foreground + 1)
      expect((await f.decisions()).map(value => value.startActivityId)).toEqual(tasks.map(value => value.startActivityId))
      expect(f.replacements()).toHaveLength(1)
    } finally { try { await commit.close() } finally { await f.dispose() } }
  })
})
