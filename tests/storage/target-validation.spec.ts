import { DatabaseSync } from 'node:sqlite'
import { describe,expect,it,vi } from 'vitest'
import { emptySchema } from '../../src/storage/reconstruction/initialize.js'
import { readSessionFileContents,readSessionFileContentsInTransaction,validateConstructedSessionTarget } from '../../src/storage/core/file-inspection-domain.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { accountingFixture } from './accounting-fixture.js'

const identity={sessionId:'accounting',meterSignature:'meter'}
describe('same-transaction target structure and root validators',()=>{
  it('shares exact empty classification without installing/repairing a schema or accepting occupied objects',()=>{
    const db=new DatabaseSync(':memory:',{readBigInts:true})
    try {
      expect(emptySchema(db)).toBe('absent');expect(db.isTransaction).toBe(false)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'").all()).toEqual([])
      db.exec(SESSION_SCHEMA_SQL)
      expect(emptySchema(db)).toBe('current')
      transaction(db,true,()=>expect(emptySchema(db)).toBe('current'))
      db.exec("INSERT INTO session_metadata VALUES ('occupied','meter',NULL)")
      expect(()=>emptySchema(db)).toThrow('accepted business data')
      expect(db.prepare('SELECT sessionId FROM session_metadata').get()!.sessionId).toBe('occupied')
    } finally {db.close()}
    const foreign=new DatabaseSync(':memory:',{readBigInts:true})
    try {foreign.exec('CREATE TABLE alien(value)');expect(()=>emptySchema(foreign)).toThrow('schema');expect(foreign.prepare('SELECT * FROM alien').all()).toEqual([])} finally{foreign.close()}
  })
  it('requires the actual outer transaction and certifies no empty/resource-only target as complete',()=>{
    const db=new DatabaseSync(':memory:',{readBigInts:true})
    try {
      expect(()=>readSessionFileContentsInTransaction(db,identity)).toThrow('actual transaction')
      expect(()=>validateConstructedSessionTarget(db,identity)).toThrow('actual transaction')
      transaction(db,false,()=>expect(readSessionFileContentsInTransaction(db,identity)).toEqual({kind:'empty-sqlite'}))
      expect(()=>transaction(db,true,()=>validateConstructedSessionTarget(db,identity))).toThrow('complete initialization root')
      db.exec(SESSION_SCHEMA_SQL)
      expect(()=>transaction(db,true,()=>validateConstructedSessionTarget(db,identity))).toThrow('complete initialization root')
      expect(readSessionFileContents(db,identity)).toEqual({kind:'current-empty'})
    } finally {db.close()}
  })
  it('uses exactly the same complete current/root proof without nesting transactions or changing accepted facts',()=>{
    const f=accountingFixture()
    try {
      f.fore();const expected=readSessionFileContents(f.db,identity),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n,sql:string[]=[]
      const prepare=f.db.prepare.bind(f.db),exec=f.db.exec.bind(f.db)
      const prepared=vi.spyOn(f.db,'prepare').mockImplementation(statement=>{sql.push(statement);return prepare(statement)})
      const executed=vi.spyOn(f.db,'exec').mockImplementation(statement=>{sql.push(statement);return exec(statement)})
      transaction(f.db,true,()=>{expect(readSessionFileContentsInTransaction(f.db,identity)).toEqual(expected);expect(validateConstructedSessionTarget(f.db,identity)).toEqual(expected);expect(f.db.isTransaction).toBe(true)})
      expect(sql.filter(statement=>/^(BEGIN|COMMIT)/.test(statement))).toEqual(['BEGIN IMMEDIATE','COMMIT'])
      expect(sql.filter(statement=>/foreign_key_check/.test(statement))).toEqual(['PRAGMA foreign_key_check'])
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      prepared.mockRestore();executed.mockRestore()
    } finally {vi.restoreAllMocks();f.db.close()}
  })
  it('detects selected historical broken FK at construction tail while ordinary inspection remains narrow and never repairs it',()=>{
    const f=accountingFixture()
    try {
      // This old unreferenced history is deliberately outside the current-source view. The
      // disabled-FK corruption is only a fault injection, never a construction mechanism.
      f.db.exec('PRAGMA foreign_keys=OFF')
      const raw=f.a('raw-event'),reading=f.a('foreground-history-measurement')
      f.db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,0,0,0,0)').run(reading,raw)
      f.db.prepare('DELETE FROM activities WHERE activityId=?').run(raw)
      f.db.exec('PRAGMA foreign_keys=ON')
      expect(readSessionFileContents(f.db,identity)).toMatchObject({kind:'target'})
      expect(()=>transaction(f.db,true,()=>validateConstructedSessionTarget(f.db,identity))).toThrow('selected foreign-key relationships')
      expect(f.db.isTransaction).toBe(false)
      expect(f.db.prepare('SELECT dependsOnActivityId FROM foreground_history_measurements WHERE activityId=?').get(reading)!.dependsOnActivityId).toBe(BigInt(raw))
      expect(f.db.prepare('SELECT 1 FROM activities WHERE activityId=?').get(raw)).toBeUndefined()
    } finally {f.db.close()}
  })
})
