import { backup, DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { acceptReplacement, projectCompressionCompletion, projectReplacementCurrent, readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { readPayloads } from '../../src/storage/accounting/payloads.js'
import { SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { rawCut } from '../../src/storage/primitives.js'
import type { AcceptReplacement, ApplicationTarget, DecisionChoice } from '../../src/storage/maintenance/maintenance-types.js'
import type { ActivityId } from '../../src/storage/primitives.js'

function state(db: DatabaseSync) { return [...SESSION_TABLE_NAMES, 'sqlite_sequence'].map(table => db.prepare(`SELECT * FROM ${table}`).all()) }

/** Real authorization/adoption/receipt commands and public Session carriers, with controlled
 * Native readings. The file clone accepts original facts in receipt→after order; no external
 * checkpoint, Source driver or complete E selector/construction is claimed. */
async function fixture(representation: 'reduced' | 'minimal' | 'hidden', count = 1) {
  const f = await targetConstructionFixture({ count })
  const choices = f.input.targets.map(target => ({ blockNumber: target.blockNumber,
    hash: String(f.db.prepare('SELECT hash FROM blocks WHERE number=?').get(target.blockNumber)!.hash),
    targetRepresentation: representation, retentionLevel: representation === 'hidden' ? null : representation === 'minimal' ? 3 : 2 })) as DecisionChoice[]
  const d = representation === 'reduced' ? f.authorize().d : f.authorizeFromReduced(choices)
  await backup(f.db, join(dirname(f.paths.databasePath), 'application-project.sqlite'))
  const target = new DatabaseSync(join(dirname(f.paths.databasePath), 'application-project.sqlite'), { readBigInts: true, enableForeignKeyConstraints: true })
  function insert(table: string, row: Record<string, SQLOutputValue>) {
    // table_info excludes generated columns. Recompute them from the copied source.
    const columns = target.prepare(`PRAGMA table_info(${table})`).all().map(column => String(column.name))
    target.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(column => row[column]!))
  }
  function parents(id: ActivityId, omitRating = false) {
    insert('activities', f.db.prepare('SELECT * FROM activities WHERE activityId=?').get(id)!)
    insert('raw_events', f.db.prepare('SELECT * FROM raw_events WHERE activityId=?').get(id)!)
    insert('replacement_receipts', f.db.prepare('SELECT * FROM replacement_receipts WHERE activityId=?').get(id)!)
    if (!omitRating) for (const row of f.db.prepare('SELECT * FROM block_ratings WHERE activityId=?').all(id)) insert('block_ratings', row)
  }
  function afterParents(after: ActivityId) {
    insert('activities', f.db.prepare('SELECT * FROM activities WHERE activityId=?').get(after)!)
    insert('local_measurements', f.db.prepare('SELECT * FROM local_measurements WHERE activityId=?').get(after)!)
    insert('compression_completions', f.db.prepare('SELECT * FROM compression_completions WHERE afterMeasurementActivityId=?').get(after)!)
  }
  function accept(number?: number) {
    const source = readPendingApplications(f.db, { decisionActivityId: d }).applications[0]!
    const selected: ApplicationTarget = number === undefined ? source.targets[0]! : source.targets.find(target => target.choice.blockNumber === number)!
    const first = SessionSeq(selected.receipt?.seq ?? selected.original[0]!.seq), last = SessionSeq(selected.receipt?.seq ?? selected.original.at(-1)!.seq)
    const surface = f.session.surface.nodes, start = surface.indexOf(first), end = surface.indexOf(last)
    if (start < 0 || end < start) throw new Error('Fixture target lost its actual public surface span')
    const sources = surface.slice(start, end + 1)
    const body = representation === 'hidden' ? null : readPayloads(f.db, { payloadIds: [representation === 'reduced' ? selected.summary.reducedPayloadId : selected.summary.minimalPayloadId] })[0]!.value
    if (body !== null && typeof body !== 'string') throw new Error('Fixture summary is not text')
    const message = buildReplacementCarrier({ decisionKey: source.decisionKey, ownerSessionId: f.paths.sessionId,
      choice: selected.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: body })
    const op = { surfaceOp: { op: 'replace' as const, startSeq: sources[0]!, endSeq: sources.at(-1)! }, sourceEventSeqs: sources }
    const event = message.role === 'user' ? f.session.append('user/message', message, op) : f.session.append('system/message', { turn: 1, step: 1, message }, op)
    const command: AcceptReplacement = { decisionActivityId: d, blockNumber: selected.choice.blockNumber, event,
      after: source.targets.length === 1 ? { beforeMeasurementActivityId: source.before!.measurement.activityId,
        rawEnd: rawCut(event.seq + 1), inputTokens: 50, history: { measurementActivityId: source.before!.measurement.foregroundHistoryMeasurementActivityId } } : null }
    return { command, result: acceptReplacement(f.db, command) }
  }
  return { ...f, target, d, parents, afterParents, accept, async close() { target.close(); await f.close() } }
}

describe('same-source receipt and compression derived projections', () => {
  it.each(['reduced', 'minimal', 'hidden'] as const)('projects %s receipt before its final after, with no new activities and unchanged frozen authorization', async representation => {
    const f = await fixture(representation)
    try {
      const { command, result } = f.accept(), receipt = result.acceptance.raw.activityId, after = result.acceptance.afterMeasurementActivityId!
      expect(() => projectReplacementCurrent(f.target, receipt)).toThrow('actual source transaction')
      expect(() => projectCompressionCompletion(f.target, after)).toThrow('actual source transaction')
      transaction(f.target, true, () => {
        f.parents(receipt)
        const clock = f.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq
        projectReplacementCurrent(f.target, receipt)
        expect(f.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq).toBe(clock)
        expect(f.target.prepare('SELECT 1 FROM local_measurements WHERE activityId=?').get(after)).toBeUndefined()
        f.afterParents(after)
        projectCompressionCompletion(f.target, after)
        expect(f.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq).toBe(BigInt(after))
      })
      expect(state(f.target)).toEqual(state(f.db))
      const saved = state(f.target)
      expect(acceptReplacement(f.db, { ...command, after: null }).changed).toBe(false)
      expect(acceptReplacement(f.db, command).changed).toBe(false)
      expect(state(f.target)).toEqual(state(f.db)); expect(state(f.target)).toEqual(saved)
      expect(() => transaction(f.target, true, () => projectReplacementCurrent(f.target, receipt))).toThrow('authorized representation')
      expect(state(f.target)).toEqual(saved)
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { await f.close() }
  })

  it('keeps partial receipts on the original before/quality period until the actual final after, leaving other candidates and H intact', async () => {
    const f = await fixture('reduced', 2)
    try {
      const first = f.accept(2), receipt = first.result.acceptance.raw.activityId
      expect(first.result.acceptance.afterMeasurementActivityId).toBeNull()
      transaction(f.target, true, () => { f.parents(receipt); projectReplacementCurrent(f.target, receipt) })
      expect(state(f.target)).toEqual(state(f.db))
      expect(f.target.prepare('SELECT blockNumber FROM pending_applications').all()).toEqual([{ blockNumber: 1n }])
      expect(f.target.prepare('SELECT 1 FROM compression_completions').get()).toBeUndefined()
      const last = f.accept(1), after = last.result.acceptance.afterMeasurementActivityId!
      transaction(f.target, true, () => {
        f.parents(last.result.acceptance.raw.activityId); projectReplacementCurrent(f.target, last.result.acceptance.raw.activityId)
        f.afterParents(after); projectCompressionCompletion(f.target, after)
      })
      expect(state(f.target)).toEqual(state(f.db))
      expect(acceptReplacement(f.db, first.command).changed).toBe(false)
      expect(state(f.target)).toEqual(state(f.db))
    } finally { await f.close() }
  })

  it('rejects missing permanent receipt/rating/after parents and rolls all source and derived changes back on a final projection failure', async () => {
    const f = await fixture('reduced')
    try {
      const { result } = f.accept(), receipt = result.acceptance.raw.activityId, after = result.acceptance.afterMeasurementActivityId!, before = state(f.target)
      expect(() => transaction(f.target, true, () => projectReplacementCurrent(f.target, receipt))).toThrow('raw source')
      expect(() => transaction(f.target, true, () => projectCompressionCompletion(f.target, after))).toThrow('promised accepted source')
      expect(() => transaction(f.target, true, () => { f.parents(receipt, true); projectReplacementCurrent(f.target, receipt) })).toThrow('visible rating')
      expect(state(f.target)).toEqual(before)
      const prepare = f.target.prepare.bind(f.target), failure = new Error('completion statistics failed')
      const spy = vi.spyOn(f.target, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql)
        if (sql === 'UPDATE session_statistics SET completedCompressions=completedCompressions+1') vi.spyOn(statement, 'run').mockImplementation(() => { throw failure })
        return statement
      })
      expect(() => transaction(f.target, true, () => {
        f.parents(receipt); projectReplacementCurrent(f.target, receipt); f.afterParents(after); projectCompressionCompletion(f.target, after)
      })).toThrow(failure)
      spy.mockRestore(); expect(state(f.target)).toEqual(before)
      transaction(f.target, true, () => { f.parents(receipt); projectReplacementCurrent(f.target, receipt); f.afterParents(after); projectCompressionCompletion(f.target, after) })
      expect(state(f.target)).toEqual(state(f.db))
    } finally { vi.restoreAllMocks(); await f.close() }
  })
})
