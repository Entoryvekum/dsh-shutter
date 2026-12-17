import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { prepareTargetReconstruction } from '../../src/storage/reconstruction/target-reconstruction-selection.js'
import { constructTarget } from '../../src/storage/reconstruction/target-reconstruction.js'
import { SESSION_SCHEMA_SQL, SESSION_TABLE_NAMES } from '../../src/storage/core/schema.js'
import { readSessionFileContents } from '../../src/storage/core/file-inspection-domain.js'
import { acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readPendingApplications } from '../../src/storage/maintenance/applications.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'

afterEach(() => vi.restoreAllMocks())
const rowKey = (row: unknown) => JSON.stringify(row, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value)
// Tables are relations: identical payload/aggregate facts need not share physical insertion order.
const rows = (db: DatabaseSync) => Object.fromEntries(SESSION_TABLE_NAMES.map(table => [table, db.prepare('SELECT * FROM ' + table).all().sort((a, b) => rowKey(a).localeCompare(rowKey(b)))]))
describe('one complete target reconstruction transaction', () => {
  it('reconstructs actual original facts and independent current projections into a real empty file without new identities', async () => {
    const f = await targetConstructionFixture()
    try {
      const call = f.foreground(), end = f.finish(call); f.local(end.endActivityId)
      acceptProviderCallEntry(f.db, { dependsOnActivityId: end.endActivityId, quantities: { uncachedInput: 80, cacheRead: 20, cacheWrite: 0, output: 5 } })
      const prepared = prepareTargetReconstruction(f.material()), source = rows(f.db), t = f.target()
      const sql: string[] = [], exec = t.db.exec.bind(t.db)
      vi.spyOn(t.db, 'exec').mockImplementation(statement => { sql.push(statement); return exec(statement) })
      const result = constructTarget(t.db, t.paths, 'decision-meter', prepared)
      expect(rows(t.db)).toEqual(source)
      expect(result).toMatchObject({ identity: prepared.boundary.source, rawEnd: prepared.boundary.C, sourceBoundary: prepared.boundary })
      expect(result.basisActivityId).toBe(prepared.boundary.S)
      expect(t.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(sql.filter(value => /^(BEGIN|COMMIT|ROLLBACK)/.test(value))).toEqual(['BEGIN IMMEDIATE', 'COMMIT'])
      expect(sql.some(value => /foreign_keys=OFF|DROP TRIGGER/.test(value))).toBe(false)
      expect(rows(f.db)).toEqual(source)
      expect(readSessionFileContents(t.db, { sessionId: t.paths.sessionId, meterSignature: 'decision-meter' })).toMatchObject({ kind: 'target', rawEnd: prepared.boundary.C })
    } finally { await f.close() }
  })

  it.each(['pending', 'partial', 'complete'] as const)('retains permanent force authorization and its %s application/before/after state without economic IO', async state => {
    const f = await targetConstructionFixture()
    try {
      const { d } = f.authorize()
      if (state !== 'pending') f.receipt(d)
      if (state === 'complete') f.receipt(d)
      const prepared = prepareTargetReconstruction(f.material()), t = f.target(), source = rows(f.db)
      constructTarget(t.db, t.paths, 'decision-meter', prepared)
      expect(rows(t.db)).toEqual(source)
      expect(readPendingApplications(t.db, { decisionActivityId: d })).toEqual(readPendingApplications(f.db, { decisionActivityId: d }))
      expect(t.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId,Hkv,Hquality,J,Bnow,Kcache FROM decisions').all())
        .toEqual(f.db.prepare('SELECT beforeMeasurementActivityId,beforeAdoptionActivityId,Hkv,Hquality,J,Bnow,Kcache FROM decisions').all())
    } finally { await f.close() }
  })

  it('rebuilds all-renewal ratings and exits without plan/authorization or fabricated completion', async () => {
    const f = await targetConstructionFixture()
    try {
      f.renew()
      const t = f.target(); constructTarget(t.db, t.paths, 'decision-meter', prepareTargetReconstruction(f.material()))
      expect(rows(t.db)).toEqual(rows(f.db)); expect(t.db.prepare('SELECT * FROM authorized_applications').all()).toEqual([])
    } finally { await f.close() }
  })

  it.each(['empty-sqlite', 'current-empty'] as const)('repeats the authorized %s emptiness proof inside its write transaction', async empty => {
    const f = await targetConstructionFixture()
    try {
      const t = f.target(); if (empty === 'current-empty') t.db.exec(SESSION_SCHEMA_SQL)
      const input = prepareTargetReconstruction(f.material()); constructTarget(t.db, t.paths, 'decision-meter', input)
      const accepted = rows(t.db)
      expect(() => constructTarget(t.db, t.paths, 'decision-meter', input)).toThrow('accepted business data')
      expect(rows(t.db)).toEqual(accepted)
    } finally { await f.close() }
  })

  it('rejects identity/meter/nested TX/foreign schema and rolls back typed or source damage without partial schema', async () => {
    const f = await targetConstructionFixture()
    try {
      const input = prepareTargetReconstruction(f.material()), t = f.target()
      expect(() => constructTarget(t.db, t.paths, 'different-meter', input)).toThrow('meter signature')
      t.db.exec('BEGIN'); expect(() => constructTarget(t.db, t.paths, 'decision-meter', input)).toThrow('nest'); t.db.exec('ROLLBACK')
      const call = input.facts.find(fact => fact.kind === 'maintenance-call-start')!
      const broken = { ...input, facts: input.facts.map(fact => fact === call && fact.kind === 'maintenance-call-start' ? { ...fact, taskStartActivityId: fact.activityId } : fact) }
      expect(() => constructTarget(t.db, t.paths, 'decision-meter', broken)).toThrow()
      expect(t.db.isTransaction).toBe(false)
      expect(t.db.prepare("SELECT name FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").all()).toEqual([])
      t.db.exec('CREATE TABLE alien(value)')
      expect(() => constructTarget(t.db, t.paths, 'decision-meter', input)).toThrow('schema')
      expect(t.db.prepare('SELECT * FROM alien').all()).toEqual([])
    } finally { await f.close() }
  })

  it('creates child identity/owner while keeping original IDs, source bytes and a higher allocation floor', async () => {
    const f = await targetConstructionFixture()
    try {
      f.db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='activities'").run(1000n)
      const material = f.material(undefined, 'child'), prepared = prepareTargetReconstruction(material)
      const t = f.target('actual-child'), source = canonicalJson(prepared)
      const result = constructTarget(t.db, t.paths, 'decision-meter', prepared)
      expect(result.identity).toMatchObject({ sessionId: 'actual-child', parentSessionId: f.paths.sessionId, enrollmentActivityId: prepared.boundary.source.enrollmentActivityId })
      expect(t.db.prepare('SELECT * FROM inheritance_owners WHERE ownerSessionId=?').get(f.paths.sessionId)).toEqual({ ownerSessionId: f.paths.sessionId, rawEnd: BigInt(prepared.boundary.C) })
      expect(t.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='activities'").get()!.seq).toBe(1000n)
      const next = t.db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid
      expect(Number(next)).toBe(1001); expect(canonicalJson(prepared)).toBe(source)
    } finally { await f.close() }
  })
})
