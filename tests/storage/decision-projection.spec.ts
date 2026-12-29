import { backup, DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applicationsFixture } from './applications-fixture.js'
import { projectDecisionCurrent, completeDecision } from '../../src/storage/maintenance/decisions.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId } from '../../src/storage/primitives.js'
import type { CompleteDecision, DecisionChoice } from '../../src/storage/maintenance/maintenance-types.js'

const tables = ['activities', 'sqlite_sequence', 'decision_tasks', 'decisions', 'local_measurements', 'decision_choices', 'block_ratings',
  'authorized_applications', 'pending_applications', 'blocks', 'economic_intervals', 'foreground_waiting_history', 'session_statistics'] as const
function state(db: DatabaseSync) { return tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()) }

/** Real D writer accepts controlled Native vectors. Copy only its immutable new parents into
 * a file clone at the pre-decision position; do not copy its current projections or group tails.
 * This tests shared SQL derivation, not model/Native/checkpoint or a complete E constructor. */
async function fixture(mode: 'renewal' | 'mixed' | 'authorized') {
  const f = await applicationsFixture({ count: 2 }), task = f.task(undefined, undefined, undefined, true)
  const choices: readonly DecisionChoice[] = task.choices.map((choice, index) => mode === 'renewal' || (mode === 'mixed' && index === 0)
    ? { ...choice, targetRepresentation: 'raw', retentionLevel: 2 } : choice)
  const tail = Number(f.db.prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1').get()!.activityId)
  const path = join(dirname(f.paths.databasePath), 'decision-project.sqlite'); await backup(f.db, path)
  const target = new DatabaseSync(path, { readBigInts: true, enableForeignKeyConstraints: true })
  const accepted = mode === 'renewal' ? (() => {
    const input: CompleteDecision = { taskStartActivityId: task.started.taskStartActivityId, callEndActivityId: task.end.endActivityId,
      choices, lowerTolerance: 0.1, plan: null, economics: null }
    return { input, d: completeDecision(f.db, input).acceptance.decisionActivityId }
  })() : f.completeTask(task, choices)
  function insert(table: string, row: Record<string, SQLOutputValue>) {
    // table_info excludes generated columns. Recompute them from the copied source.
    const keys = target.prepare(`PRAGMA table_info(${table})`).all().map(column => String(column.name))
    target.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(key => row[key]!))
  }
  function install(omitRating = false) {
    for (const row of f.db.prepare('SELECT * FROM activities WHERE activityId>? ORDER BY activityId').all(tail)) insert('activities', row)
    for (const row of f.db.prepare('SELECT * FROM local_measurements WHERE activityId>? ORDER BY activityId').all(tail)) insert('local_measurements', row)
    target.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(accepted.d, task.started.taskStartActivityId)
    insert('decisions', f.db.prepare('SELECT * FROM decisions WHERE activityId=?').get(accepted.d)!)
    for (const table of ['decision_choices', 'block_ratings', 'authorized_applications', 'decision_cache_evidence', 'decision_tier_terms', 'decision_uncached_targets']) {
      const key = table === 'block_ratings' ? 'activityId' : 'decisionActivityId'
      if (omitRating && table === 'block_ratings') continue
      for (const row of f.db.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).all(accepted.d)) insert(table, row)
    }
  }
  return { ...f, target, accepted, install, async close() { target.close(); await f.close() } }
}

describe('same-source decision derived projection', () => {
  it.each(['renewal', 'mixed', 'authorized'] as const)('projects %s choices/ratings/authorization with original IDs and waiting effects', async mode => {
    const f = await fixture(mode)
    try {
      expect(() => projectDecisionCurrent(f.target, f.accepted.d)).toThrow('actual source transaction')
      transaction(f.target, true, () => {
        f.install()
        const sequence = f.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq
        projectDecisionCurrent(f.target, f.accepted.d)
        expect(f.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq).toBe(sequence)
      })
      expect(state(f.target)).toEqual(state(f.db))
      const saved = state(f.target)
      expect(() => transaction(f.target, true, () => projectDecisionCurrent(f.target, f.accepted.d))).toThrow()
      expect(state(f.target)).toEqual(saved)
      expect(completeDecision(f.db, f.accepted.input).changed).toBe(false)
      expect(state(f.target)).toEqual(state(f.db))
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { await f.close() }
  })

  it('rejects an absent real decision or a missing promised renewal rating without a partial target', async () => {
    const f = await fixture('renewal')
    try {
      const before = state(f.target)
      expect(() => transaction(f.target, true, () => projectDecisionCurrent(f.target, activityId(f.accepted.d)))).toThrow('complete task source')
      expect(() => transaction(f.target, true, () => { f.install(true); projectDecisionCurrent(f.target, f.accepted.d) })).toThrow('renewal rating')
      expect(state(f.target)).toEqual(before)
    } finally { await f.close() }
  })

  it('rolls back source installation and renewal exits if pending insertion fails later in the same decision', async () => {
    const f = await fixture('mixed')
    try {
      const before = state(f.target), prepare = f.target.prepare.bind(f.target), failure = new Error('pending insertion failed')
      const spy = vi.spyOn(f.target, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql)
        if (sql.startsWith('INSERT INTO pending_applications')) vi.spyOn(statement, 'run').mockImplementation(() => { throw failure })
        return statement
      })
      expect(() => transaction(f.target, true, () => { f.install(); projectDecisionCurrent(f.target, f.accepted.d) })).toThrow(failure)
      spy.mockRestore(); expect(state(f.target)).toEqual(before)
      transaction(f.target, true, () => { f.install(); projectDecisionCurrent(f.target, f.accepted.d) })
      expect(state(f.target)).toEqual(state(f.db))
    } finally { vi.restoreAllMocks(); await f.close() }
  })
})
