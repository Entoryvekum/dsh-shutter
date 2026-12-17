import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_READS, SESSION_SCHEMA_SQL, validateSessionSchema } from '../../src/storage/core/schema.js'
import { ACTIVITY_KINDS } from '../../src/storage/primitives.js'

const databases: DatabaseSync[] = []
afterEach(() => { for (const database of databases.splice(0)) database.close() })
function database(): DatabaseSync {
  const value = new DatabaseSync(':memory:')
  databases.push(value)
  value.exec('PRAGMA foreign_keys=ON;')
  value.exec(SESSION_SCHEMA_SQL)
  return value
}
function activity(db: DatabaseSync, kind: string, resultOf: number | null = null): number {
  return Number(db.prepare('INSERT INTO activities(kind, resultOfActivityId) VALUES (?, ?)').run(kind, resultOf).lastInsertRowid)
}

describe('foundation fact schema', () => {
  it('uses fixed identity bounds, a rowid tail seek and the actual resume/raw range indexes', () => {
    const db = database()
    const plan = (sql: string, ...parameters: number[]) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...parameters).map(row => String(row.detail)).join('\n')
    expect(plan(SESSION_READS.resumeBySilence, 1)).toMatch(/SEARCH maintenance_instructions USING INDEX maintenance_resume_unique \(resumesActivityId=\?\)/)
    expect(plan(SESSION_READS.rawRefs, 0, 2)).toMatch(/SEARCH raw USING (?:COVERING )?INDEX .* \(seq>\? AND seq<\?\)/)
    expect(plan(SESSION_READS.rawRefs, 0, 2)).toMatch(/SEARCH activity USING INTEGER PRIMARY KEY \(rowid=\?\)/)
    expect(plan(SESSION_READS.instructionTail)).not.toContain('TEMP B-TREE')
    expect(db.prepare('EXPLAIN ' + SESSION_READS.instructionTail).all().some(row => row.opcode === 'Last')).toBe(true)
    // The planner may label the rowid tail as SCAN; Last + LIMIT 1 still visits at most one row.
    expect(SESSION_READS.instructionTail).toMatch(/LIMIT 1$/)
    expect(SESSION_READS.identity).toMatch(/LIMIT 2$/)
    expect(SESSION_READS.enrollment).toMatch(/LIMIT 1$/)
    expect(plan('SELECT startActivityId FROM summary_batches WHERE sourceEndActivityId=? AND startActivityId>? ORDER BY startActivityId LIMIT 20',1,0))
      .toMatch(/SEARCH summary_batches USING COVERING INDEX summary_batches_source_end \(sourceEndActivityId=\? AND startActivityId>\?\)/)
    expect(plan('SELECT activityId FROM summary_validations WHERE callEndActivityId=? ORDER BY activityId',1))
      .toMatch(/SEARCH summary_validations USING COVERING INDEX summary_validations_call_end \(callEndActivityId=\?\)/)
  })

  it('checks the activity vocabulary and rejects partial/foreign definitions without repair', () => {
    const db = database()
    expect(ACTIVITY_KINDS).toHaveLength(20)
    db.exec('CREATE TABLE sqlitex_foreign(value TEXT)')
    expect(() => validateSessionSchema(db)).toThrow('foreign')
    db.exec('DROP TABLE sqlitex_foreign; DROP INDEX maintenance_resume_unique')
    expect(() => validateSessionSchema(db)).toThrow('Incomplete')
  })

  it('enforces closed real activity types, typed ends and distinct actual facts', () => {
    const db = database()
    for (const kind of ['observation', 'snapshot', '', 'completed-check']) expect(() => activity(db, kind)).toThrow()
    const foreground = activity(db, 'foreground-request-start'), summary = activity(db, 'summary-batch-start')
    expect(() => activity(db, 'summary-batch-end', foreground)).toThrow('wrong start type')
    expect(() => activity(db, 'summary-batch-end')).toThrow()
    expect(() => activity(db, 'before-adoption', foreground)).toThrow()
    const summaryEnd = activity(db, 'summary-batch-end', summary)
    expect(() => activity(db, 'summary-batch-end', summary)).toThrow()
    const local = activity(db, 'local-measurement'), adoption = activity(db, 'before-adoption')
    expect(summaryEnd).toBeLessThan(local); expect(local).toBeLessThan(adoption)
    expect(() => db.prepare('UPDATE activities SET kind=? WHERE activityId=?').run('before-adoption', local)).toThrow('immutable')
    expect(() => db.prepare('UPDATE activities SET resultOfActivityId=? WHERE activityId=?').run(foreground, summaryEnd)).toThrow()
    expect(() => db.prepare('INSERT INTO enrollments(activityId) VALUES (?)').run(local)).toThrow('wrong activity')
    expect(() => db.prepare('INSERT INTO raw_events(activityId,seq,eventType,eventHash) VALUES (?,0,?,?)').run(summary, 'other', '0'.repeat(64))).toThrow('wrong activity')
  })

  it('protects singleton identity/enrollment, raw seq/hash, routes and payload shape', () => {
    const db = database()
    db.prepare('INSERT INTO session_metadata VALUES (?,?,NULL)').run('owner', 'meter')
    expect(() => db.prepare('INSERT INTO session_metadata VALUES (?,?,NULL)').run('other', 'meter')).toThrow()
    const first = activity(db, 'enrollment'), second = activity(db, 'enrollment')
    db.prepare('INSERT INTO enrollments VALUES (?)').run(first)
    expect(() => db.prepare('INSERT INTO enrollments VALUES (?)').run(second)).toThrow()
    const raw = activity(db, 'raw-event')
    db.prepare('INSERT INTO raw_events VALUES (?,0,?,?)').run(raw, 'user/message', 'a'.repeat(64))
    expect(() => db.prepare('INSERT INTO raw_events VALUES (?,0,?,?)').run(activity(db, 'raw-event'), 'user/message', 'b'.repeat(64))).toThrow()
    expect(() => db.prepare('INSERT INTO raw_events VALUES (?,1,?,?)').run(activity(db, 'raw-event'), 'user/message', 'bad')).toThrow()
    db.prepare('INSERT INTO routes VALUES (1,?,?)').run('provider', 'model')
    expect(() => db.prepare('INSERT INTO routes VALUES (2,?,?)').run('provider', 'model')).toThrow()
    expect(() => db.prepare('INSERT INTO request_payloads VALUES (?,?)').run('a'.repeat(64), 'not JSON')).toThrow()
  })

  it('allows independent silences and enforces one typed successful resume per silence', () => {
    const db = database()
    const silence = activity(db, 'maintenance-instruction')
    db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,NULL)").run(silence)
    const again = activity(db, 'maintenance-instruction')
    db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,NULL,NULL)").run(again)
    const resumed = activity(db, 'maintenance-instruction')
    db.prepare("INSERT INTO maintenance_instructions VALUES (?,'resume',?,NULL,NULL)").run(resumed, again)
    expect(() => db.prepare("INSERT INTO maintenance_instructions VALUES (?,'resume',?,NULL,NULL)")
      .run(activity(db, 'maintenance-instruction'), again)).toThrow()
    expect(() => db.prepare("INSERT INTO maintenance_instructions VALUES (?,'resume',?,NULL,NULL)")
      .run(activity(db, 'maintenance-instruction'), resumed)).toThrow('wrong source')
    expect(() => db.prepare("INSERT INTO maintenance_instructions VALUES (?,'silence',NULL,?,NULL)")
      .run(activity(db, 'maintenance-instruction'), resumed)).toThrow('wrong source')
  })
})
