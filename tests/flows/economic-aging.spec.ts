import { expect, it } from 'vitest'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { ContextMeter } from '../../src/measurement/context-meter.js'
import { nativeArtifacts } from '../fixtures/native-artifacts.mjs'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'
import { summaryRecords } from '../preparation-record-fixture.js'
import { requestedBlocks } from '../preparation-hints.js'

type Host = Awaited<ReturnType<typeof fixture>>

// Render every original message from the beginning. The scenario contains
// no replacements, attachments or tools. Only plugin delimiters are excluded.
async function fullHistory(f: Host, meter: ContextMeter, seq: number) {
  const events = f.agent.session.snapshotEvents().slice(0, seq + 1)
  const messages = events.flatMap((event) => {
    if (!isAppendSurfaceEvent(event)) return []
    const m = deriveEventMessage(event)
    if (
      !m ||
      (m.role === 'user' &&
        (m.source.kind === 'shutter-block-start' || m.source.kind === 'shutter-block-end'))
    )
      return []
    return [m]
  })
  return meter.countRange(messages)
}

async function clock(f: Host, meter: ContextMeter) {
  const db = await maintenanceReadDatabase(f)
  try {
    const row = db
      .prepare(
        `SELECT h.tokens, h.anchorStartSeq, r.seq
      FROM foreground_history_measurements h JOIN raw_events r ON r.activityId=h.dependsOnActivityId
      ORDER BY h.activityId DESC LIMIT 1`,
      )
      .get()!
    const tokens = await fullHistory(f, meter, Number(row.seq))
    expect(Number(row.tokens)).toBe(tokens)
    return { tokens, anchor: Number(row.anchorStartSeq) }
  } finally {
    db.close()
  }
}

it('ages L1–L4 from one shared seal using the whole original conversation across restart', async () => {
  const options = { seedRepetitions: 900, fixedCost: 1e10 }
  let f = await fixture(options)
  const meter = new ContextMeter(nativeArtifacts.meter)
  const lifetimes = [4000, 32000, 128000, 384000]
  try {
    await f.seed(4)
    f.setHook(async (request, kind) => {
      if (kind !== 'preparation') return
      const records = requestedBlocks(request).flatMap((t, i) =>
        summaryRecords(
          t.id,
          t.hash,
          'Report ' + t.id,
          'Brief ' + t.id,
          ([1, 2, 3, 4] as const)[i]!,
          t.source_units,
        ),
      )
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: JSON.stringify({ records }) },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    })
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('prepare the four retention periods')
    await f.settleForeground(f.agent)
    const originals = (await f.blocks()).slice(0, 4)
    const base = await fullHistory(f, meter, originals[3]!.endTagSeq!)
    expect(originals.map((b) => b.rating!.retentionLevel)).toEqual([1, 2, 3, 4])
    expect(originals.map((b) => b.rating!.ratedAtTokens)).toEqual([base, base, base, base])
    expect(originals.every((b) => b.expiryActivityId === null)).toBe(true)
    f.setHook(undefined)
    for (const [step, length] of [5000, 28000, 96000, 256000].entries()) {
      if (step === 2) {
        await f.dispose()
        f = await fixture({ ...options, root: f.root, resume: true })
        expect(f.trace).toEqual([])
      }
      await f.generate('7 '.repeat(length / 2))
      await f.generate('observe the new age ' + step)
      await f.settleForeground(f.agent)
      const current = await clock(f, meter)
      const age = current.tokens - base
      const due = lifetimes.map((t) => age >= t)
      expect(due.filter(Boolean)).toHaveLength(step + 1)
      const blocks = (await f.blocks()).slice(0, 4)
      expect(blocks.map((b) => b.expiryActivityId !== null)).toEqual(due)
      expect(blocks.map((b) => b.rating)).toEqual(originals.map((b) => b.rating))
      expect(blocks.map((b) => b.candidateMeasurementActivityId !== null)).toEqual(due)
      expect(current.anchor).toBeGreaterThan(0)
      expect(await f.decisions()).toEqual([])
      expect(f.replacements()).toEqual([])
    }
  } finally {
    await Promise.all([meter.dispose(), f.dispose()])
  }
}, 120000)
