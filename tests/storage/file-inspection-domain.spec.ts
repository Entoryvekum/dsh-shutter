import { describe,expect,it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readSessionFileContents } from '../../src/storage/core/file-inspection-domain.js'
import { previousSchema } from '../fixtures/previous-schema.js'
import { SESSION_SCHEMA_SQL, validateSessionSchema } from '../../src/storage/core/schema.js'
import { accountingFixture } from './accounting-fixture.js'

const read=(db:DatabaseSync)=>readSessionFileContents(db,{sessionId:'accounting',meterSignature:'meter'})
describe('current-format inspection without full historical certification',()=>{
  it.each(['0.1.0','0.1.1','before-distilled'] as const)('identifies only the complete %s schema, never as a writable target',version=>{
    const {db}=accountingFixture()
    try {
      previousSchema(db,version)
      expect(read(db)).toEqual({kind:'previous-schema'})
      expect(()=>validateSessionSchema(db)).toThrow('schema')
      expect(()=>readSessionFileContents(db,{sessionId:'other',meterSignature:'meter'})).toThrow('identity')
      expect(()=>readSessionFileContents(db,{sessionId:'accounting',meterSignature:'other'})).toThrow('signature')
      db.exec('DROP INDEX blocks_archived')
      expect(()=>read(db)).toThrow('schema')
    } finally {db.close()}
  })
  it('refuses a previous database without an enrollment or with dangling references',()=>{
    const {db}=accountingFixture()
    try {
      previousSchema(db,'0.1.1')
      db.exec('PRAGMA foreign_keys=OFF; DELETE FROM routes')
      expect(()=>read(db)).toThrow('integrity')
      db.exec('DELETE FROM session_statistics')
      expect(()=>read(db)).toThrow('session_statistics')
      db.exec('DELETE FROM enrollments')
      expect(()=>read(db)).toThrow('enrollment')
    } finally {db.close()}
  })
  it('separates empty SQLite, complete empty format, foreign format and incomplete resource roots',()=>{
    const db=new DatabaseSync(':memory:',{readBigInts:true})
    try {
      expect(read(db)).toEqual({kind:'empty-sqlite'})
      db.exec(SESSION_SCHEMA_SQL)
      expect(read(db)).toEqual({kind:'current-empty'})
      db.exec("INSERT INTO session_metadata VALUES ('accounting','meter',NULL)")
      expect(()=>read(db)).toThrow('genuine complete enrollment')
      db.exec('DELETE FROM session_metadata; CREATE TABLE foreign_object(value)')
      expect(()=>read(db)).toThrow('schema')
    } finally {db.close()}
  })
  it('accepts legitimate gap/open, no samples, unfinished calls and unknown independent accounting',()=>{
    const f=accountingFixture()
    try {
      expect(read(f.db)).toMatchObject({kind:'target',identity:{sessionId:'accounting',enrollmentActivityId:1},rawEnd:Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1})
      f.fore()
      expect(read(f.db)).toMatchObject({kind:'target'})
      f.finish(f.fore(),'abandoned')
      expect(read(f.db)).toMatchObject({kind:'target'})
      // The original fixture is explicitly a source counterpart, not an end-to-end target publication.
      expect(()=>readSessionFileContents(f.db,{sessionId:'other',meterSignature:'meter'})).toThrow('identity')
      expect(()=>readSessionFileContents(f.db,{sessionId:'accounting',meterSignature:'other'})).toThrow('signature')
    } finally {f.db.close()}
  })
  it('preserves a legitimate typed applied/before/after chain without rejudging its original economics',()=>{
    const f=accountingFixture()
    try {f.installAfter();expect(read(f.db)).toMatchObject({kind:'target'})} finally {f.db.close()}
  })
  it('rejects a current broken root or representation; it does not repair it',()=>{
    const f=accountingFixture()
    try {
      f.db.exec('DELETE FROM preparation_volume')
      expect(()=>read(f.db)).toThrow('preparation_volume')
      expect(f.db.prepare('SELECT 1 FROM preparation_volume').all()).toEqual([])
    } finally {f.db.close()}
    const second=accountingFixture()
    try {
      second.installAfter()
      second.db.exec("UPDATE blocks SET representation='hidden',currentRatingActivityId=NULL,expiryActivityId=NULL WHERE number=1")
      expect(()=>read(second.db)).toThrow('representation disagrees')
    } finally {second.db.close()}
  })
  it('uses bounded current sources without reading cold body/control/reason or globally checking old facts',()=>{
    const f=accountingFixture(),queries:string[]=[]
    const actual=f.db.prepare.bind(f.db)
    f.db.prepare=((sql:string)=>{queries.push(sql);return actual(sql)}) as typeof f.db.prepare
    try {
      expect(read(f.db)).toMatchObject({kind:'target'})
      expect(queries.some(sql=>/foreign_key_check|integrity_check|payloadJson|controlOverridesJson|reasonJson|assembledResponseJson|replayMessageJson|retainedToolCallsJson/i.test(sql))).toBe(false)
      expect(queries.filter(sql=>/FROM blocks/i.test(sql)&&!/WHERE|ORDER BY number DESC LIMIT 1/.test(sql))).toEqual([])
      const collection=queries.find(sql=>sql.startsWith('SELECT number FROM blocks WHERE candidateMeasurementActivityId'))!
      const plan=f.db.prepare('EXPLAIN QUERY PLAN '+collection).all().map(row=>String(row.detail)).join('\n')
      for(const index of ['blocks_candidates','blocks_missing_summary']) expect(plan).toContain('USING INDEX '+index)
      // Ordinary inspection validates only touched roots/current sources, not unrelated
      // historical consistency. This dangling old fact remains the later consumer's error.
      f.db.exec('PRAGMA foreign_keys=OFF')
      const id=f.a('raw-event');f.db.prepare("INSERT INTO raw_events VALUES (?,1000,'history/unrelated',?)").run(id,'c'.repeat(64))
      // Last raw is a touched current source, so a broken parent there must still fail.
      f.db.prepare('DELETE FROM activities WHERE activityId=?').run(id)
      expect(()=>read(f.db)).toThrow('raw tail')
    } finally {f.db.close()}
  })
})
