import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { readBlockTag } from '../../src/source/block-tag.js'
import { readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { lifecycleFixture, lifecyclePrefix, writeSurvivingHistory } from '../lifecycle-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
const input = (text: string) =>
  createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  })

it.each(['lost tail', 'divergent body'] as const)(
  'rebuilds the same managed session from its real persisted %s before publishing and continuing',
  async (mode) => {
    const source = await lifecycleFixture(`reopened-${mode.replaceAll(' ', '-')}`)
    let reopened: typeof source | undefined
    try {
      const id = SessionId('reopened-history')
      const { agent } = await source.ctx.agents.create({ sessionId: id, agentOptions: route })
      agent.followup(input('original retained material '.repeat(2_000)))
      await agent.whenIdle()
      const firstOverview = await source.settleForeground(agent)
      const retained = await lifecyclePrefix(source, agent)
      agent.followup(input('close the original block before the final input'))
      await agent.whenIdle()
      await source.settleForeground(agent)
      const finalInput = input('ORIGINAL FINAL USER BODY')
      source.ctx.shutter.requestRollover(agent.session)
      agent.followup(finalInput)
      await agent.whenIdle()
      const originalOverview = await source.settleForeground(agent)
      const originalBlocks = (
        await source.ctx.shutter.readBlocks(id, { afterNumber: null, limit: 10 })
      ).blocks
      expect(originalBlocks[0]!.summary).not.toBeNull()
      expect(originalBlocks).toHaveLength(2)
      const original = await lifecyclePrefix(source, agent)
      const changed = original.find(
        (event) => event.type === 'user/message' && event.data.id === finalInput.id,
      )
      if (changed?.type !== 'user/message') throw new Error('The actual final input is absent')
      expect(changed.seq).toBeGreaterThan(originalBlocks[1]!.startTagSeq)
      const surviving =
        mode === 'lost tail'
          ? retained
          : original.map((event) =>
              event === changed
                ? {
                    ...event,
                    data: {
                      ...event.data,
                      content: [{ type: 'text' as const, text: 'DIVERGENT FINAL USER BODY' }],
                    },
                  }
                : event,
            )
      const header = agent.session.header
      await source.dispose()

      // This test owns a fresh JSONL root. The official persistence service writes the
      // surviving external source exactly once; the same complete Shutter SQL target is
      // deliberately retained. No runtime, recovery result or public reader is mocked.
      const options = {
        ...source.options,
        persistenceRoot: join(source.directory, 'surviving-sessions'),
      }
      await writeSurvivingHistory(options.persistenceRoot, header, surviving)
      reopened = await lifecycleFixture('resume-surviving-history', true, options)
      const { agent: resumed } = await reopened.ctx.agents.resume({
        resumeSessionId: id,
        agentOptions: route,
      })
      expect(reopened.ctx.shutter.readAdmissionStatus(resumed.session)).toEqual({ kind: 'managed' })
      expect(reopened.ctx.shutterUI.snapshot().publishedSessionIds).toContain(id)
      expect(reopened.adapter.requests).toEqual([])
      expect(reopened.adapter.maintenanceRequests).toEqual([])
      const recovered = await reopened.ctx.shutter.readOverview(id)
      const blocks = (await reopened.ctx.shutter.readBlocks(id, { afterNumber: null, limit: 10 }))
        .blocks
      const prefix = await lifecyclePrefix(reopened, resumed)
      expect(prefix.slice(0, surviving.length)).toEqual(surviving)
      expect(recovered.acceptedRawEnd).toBe(prefix.length)
      expect(blocks.every((block) => block.representation === 'raw')).toBe(true)
      expect(recovered.statistics.completedCompressions).toBe(0)
      if (mode === 'lost tail') {
        expect(blocks).toHaveLength(1)
        expect(blocks[0]!.summary).toBeNull()
        expect(recovered.statistics.summarizedBlocks).toBe(0)
        expect(blocks[0]!.sealActivityId).toBeNull()
        expect(recovered.statistics.sealedBlocks).toBe(0)
        expect(recovered.counts).toEqual(firstOverview.counts)
        expect(recovered.local).toEqual(firstOverview.local)
      } else {
        expect(surviving).toHaveLength(original.length)
        expect(blocks).toHaveLength(2)
        expect(blocks[0]!.sealActivityId).toBe(originalBlocks[0]!.sealActivityId)
        expect(blocks[0]!.hash).toBe(originalBlocks[0]!.hash)
        // The real Summary started and completed before this raw event was appended.
        // Its original target remains valid; raw divergence must not discard it merely
        // because it was accepted after the earlier source block had been sealed.
        expect(blocks[0]!.summary).toEqual(originalBlocks[0]!.summary)
        expect(recovered.statistics.summarizedBlocks).toBe(1)
        expect(
          recovered.counts.find((count) => count.purpose === 'foreground')?.unassociatedSettlements,
        ).toBe(1)
      }
      const root = await readStorageRoot(reopened.storageRoot)
      if (root === undefined) throw new Error('Reconstruction lost its original SQL root')
      const paths = sessionPaths(root, id)
      await expect(stat(paths.recoveryPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const db = new DatabaseSync(paths.databasePath, { readOnly: true })
      try {
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(db.prepare('SELECT COUNT(*) n FROM summary_batches').get()!.n).toBe(
          mode === 'lost tail' ? 0 : 1,
        )
        expect(db.prepare('SELECT COUNT(*) n FROM raw_events').get()!.n).toBe(prefix.length)
      } finally {
        db.close()
      }
      resumed.followup(input('continue from the recovered original history'))
      await resumed.whenIdle()
      const after = await reopened.settleForeground(resumed)
      expect(reopened.adapter.requests).toHaveLength(1)
      const sent = JSON.stringify(reopened.adapter.requests[0]!.messages)
      expect(sent).toContain('original retained material')
      expect(sent).not.toContain('ORIGINAL FINAL USER BODY')
      if (mode === 'divergent body') expect(sent).toContain('DIVERGENT FINAL USER BODY')
      expect(after.counts.find((count) => count.purpose === 'foreground')!.calls).toBe(
        recovered.counts.find((count) => count.purpose === 'foreground')!.calls + 1,
      )
      const continued = await lifecyclePrefix(reopened, resumed)
      expect(continued.slice(0, prefix.length)).toEqual(prefix)
      expect(
        continued.filter(
          (event) =>
            event.type === 'user/message' &&
            readBlockTag(event.data)?.kind === 'shutter-block-start' &&
            readBlockTag(event.data)?.number === 1,
        ),
      ).toHaveLength(1)
      await writeFile(
        join(reopened.directory, 'recovered-history.json'),
        JSON.stringify(
          {
            mode,
            surviving,
            originalOverview,
            originalBlocks,
            recovered,
            blocks,
            after,
            continued,
          },
          null,
          2,
        ),
      )
    } finally {
      await reopened?.dispose()
      await source.dispose()
    }
  },
)
