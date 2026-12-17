import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { waitForExecution } from '../../src/runtime/execution.js'
import { expect, it } from 'vitest'
import { maintenancePublicFixture, maintenanceReadDatabase } from '../maintenance-public-fixture.js'

it('measures a protected first block at seal and after summary, independently of its later candidate interval', async (test) => {
  const f = await maintenancePublicFixture({ summaryLevel: 1 })
  let reopened: typeof f | undefined
  const done = Promise.withResolvers<boolean>()
  const off = f.ctx.on('shutter/maintenance-settled', (op, complete) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary') done.resolve(complete)
  })
  try {
    // Drive real tool steps without moving latest-user protection. The host may
    // publish the first user input only after the initial request hook.
    let submitted = false
    let rawId: number | undefined
    f.setHook(async (_, kind) => {
      if (kind !== 'foreground' || submitted) return
      const [block] = await f.blocks()
      const sealed = block?.sealActivityId != null
      if (sealed) {
        submitted = true
        rawId = block.sample?.activityId
      }
      return (async function* (): AsyncIterable<StreamChunk> {
        if (sealed && !(await waitForExecution(done.promise, test.signal)))
          throw new Error('Initial summary failed')
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: ToolCallId(sealed ? 'read-summary' : 'search'),
            name: sealed ? 'fetch_block' : 'search_block',
            arguments: sealed ? '{"number":1,"detail":"minimal"}' : '{"query":"apple"}',
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    })
    await f.generate('first protected input' + ' apple'.repeat(65000))
    await f.settleForeground(f.agent)
    const [prepared] = await f.blocks()
    expect(rawId).toBeGreaterThan(0)
    expect(f.trace.filter((kind) => kind === 'foreground')).toHaveLength(3)
    expect(prepared!.protection.latestUserInputActivityId).not.toBeNull()
    expect(prepared!.candidateMeasurementActivityId).toBeNull()
    expect(prepared!.expiryActivityId).toBeNull()
    const sample = prepared!.sample!
    expect(sample.activityId).toBeGreaterThan(prepared!.summary!.completionActivityId)
    expect(sample.rawContextTokens - sample.hiddenContextTokens).toBeGreaterThan(64000)
    expect(sample.reducedContextTokens!).toBeGreaterThan(sample.hiddenContextTokens)
    expect(sample.minimalContextTokens!).toBeGreaterThan(sample.hiddenContextTokens)
    expect(f.replacements()).toHaveLength(0)
    await f.stop()

    reopened = await maintenancePublicFixture({ root: f.root, resume: true })
    await reopened.generate('move protection, still within the retention period')
    const [retained] = await reopened.blocks()
    expect(retained!.protection.latestUserInputActivityId).toBeNull()
    expect(retained!.sample).toEqual(sample)
    expect(retained!.candidateMeasurementActivityId).toBeNull()
    await reopened.generate('advance' + ' apple'.repeat(4200))
    // The next request includes the published long input in the history clock.
    await reopened.generate('check expiry')
    const [expired] = await reopened.blocks()
    expect(expired!.expiryActivityId).not.toBeNull()
    expect(expired!.candidateMeasurementActivityId).toBeGreaterThan(sample.activityId)
    expect(expired!.sample!.contextMeasurementActivityId).toBeGreaterThan(
      sample.contextMeasurementActivityId,
    )
    await reopened.generate('same candidate')
    await reopened.settleForeground(reopened.agent)
    const db = await maintenanceReadDatabase(reopened)
    try {
      const rows = db
        .prepare(
          `SELECT s.activityId,s.reducedContextTokens,i.measurementActivityId
        FROM block_measurements s LEFT JOIN economic_intervals i ON i.measurementActivityId=s.activityId
        WHERE s.blockNumber=1 ORDER BY s.activityId`,
        )
        .all()
      expect(rows.map((r) => Number(r.activityId))).toEqual([
        rawId,
        sample.activityId,
        expired!.candidateMeasurementActivityId,
      ])
      expect(rows[0]!.reducedContextTokens).toBeNull()
      expect(rows.map((r) => r.measurementActivityId)).toEqual([null, null, rows[2]!.activityId])
    } finally {
      db.close()
    }
    expect(await reopened.decisions()).toEqual([])
  } finally {
    off()
    await reopened?.dispose()
    await f.dispose()
  }
}, 40000)
