import { describe,expect,it } from 'vitest'
import { accountingFixture } from './accounting-fixture.js'
import { readBlockSample } from '../../src/storage/reads/reads.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { blockNumber } from '../../src/storage/primitives.js'

function original(f:ReturnType<typeof accountingFixture>) {
  return f.db.prepare(`SELECT sample.*,context.basisActivityId FROM block_measurements AS sample
    JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId
    JOIN decision_task_targets AS target ON target.measurementActivityId=sample.activityId LIMIT 1`).get()!
}
describe('prepared block sample original rating source',()=>{
  it('keeps the old initial raw L0 rating when a real typed receipt has changed current rating',()=>{
    const f=accountingFixture()
    try {
      // Complete typed accepted after/receipt facts isolate historical decoding. They do
      // not claim the not-yet-integrated decision writer or a model ran in this test.
      f.installAfter()
      const row=original(f),current=f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=1').get()!.currentRatingActivityId
      expect(row.ratingActivityId).not.toBe(current)
      expect(f.db.prepare('SELECT retentionLevel FROM block_ratings WHERE activityId=? AND blockNumber=1').get(row.ratingActivityId!)!.retentionLevel).toBe(0n)
      const queries:string[]=[],prepare=f.db.prepare.bind(f.db)
      f.db.prepare=((sql:string)=>{queries.push(sql);return prepare(sql)}) as typeof f.db.prepare
      expect(readBlockSample(f.db,row)).toMatchObject({ratingActivityId:Number(row.ratingActivityId),sourceRepresentation:'raw'})
      const query=queries.find(sql=>sql.includes('FROM block_ratings AS rating'))!
      const plan=prepare('EXPLAIN QUERY PLAN '+query).all(row.ratingActivityId!,1).map(value=>String(value.detail)).join('\n')
      expect(plan).toMatch(/SEARCH rating USING INDEX .* \(activityId=\? AND blockNumber=\?\)/)
      expect(plan).not.toContain('SCAN')
      expect(query).not.toMatch(/FROM blocks|payloadJson|controlOverridesJson/)

    } finally {f.db.close()}
  })
  it.each(['parent','clock','origin'] as const)('fails missing original %s rather than borrowing the current rating or treating prepared as unknown',damage=>{
    const f=accountingFixture()
    try {
      f.installAfter();const row=original(f)
      const old=f.db.prepare('SELECT foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=? AND blockNumber=1').get(row.ratingActivityId!)!
      f.db.exec('PRAGMA foreign_keys=OFF')
      if(damage==='parent') f.db.prepare('DELETE FROM block_ratings WHERE activityId=? AND blockNumber=1').run(row.ratingActivityId!)
      else if(damage==='clock') f.db.prepare('DELETE FROM foreground_history_measurements WHERE activityId=?').run(old.foregroundHistoryMeasurementActivityId!)
      else f.db.prepare('DELETE FROM summary_results WHERE completionActivityId=? AND blockNumber=1').run(row.ratingActivityId!)
      expect(()=>readBlockSample(f.db,row)).toThrow(/original.*source/)
      expect(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=1').get()!.currentRatingActivityId).not.toBe(row.ratingActivityId)
    } finally {f.db.close()}
  })
  it('keeps a real unprepared/volume NULL-rating sample legal without inventing a rating parent',()=>{
    const f=accountingFixture()
    try {
      const accepted=acceptPrecheck(f.db,{...f.input(),blocks:[{blockNumber:blockNumber(1),sourceRepresentation:'raw',ratingActivityId:null,
        rawContextTokens:100,reducedContextTokens:null,minimalContextTokens:null,hiddenContextTokens:20,prefixContextTokens:5}]}).acceptance
      const row=f.db.prepare('SELECT sample.*,context.basisActivityId FROM block_measurements AS sample JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId WHERE sample.activityId=?').get(accepted.samples[0]!.activityId)!
      expect(readBlockSample(f.db,row)).toMatchObject({ratingActivityId:null,reducedContextTokens:null,minimalContextTokens:null,sourceRepresentation:'raw'})
    } finally {f.db.close()}
  })
})
