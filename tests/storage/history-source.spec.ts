import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { SESSION_READS, SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'

describe('original-history raw source constraint and ordered anchor',()=>{
  it('orders late readings by their actual raw source, reuses legal cuts and rejects abandoned as a new clock boundary',()=>{
    const db=new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA foreign_keys=ON');db.exec(SESSION_SCHEMA_SQL)
      const activity=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
      const first=activity('raw-event');db.prepare('INSERT INTO raw_events VALUES (?,0,?,?)').run(first,'user/message','a'.repeat(64))
      const old=activity('foreground-history-measurement');db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,100,0,1,0)').run(old,first)
      const second=activity('raw-event');db.prepare('INSERT INTO raw_events VALUES (?,1,?,?)').run(second,'user/message','b'.repeat(64))
      const current=activity('foreground-history-measurement');db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,80,0,2,0)').run(current,second)
      const late=activity('foreground-history-measurement');db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,999,0,1,0)').run(late,first)
      expect(db.prepare(SESSION_READS.historyAnchor).get()!.activityId).toBe(current)
      expect(db.prepare(SESSION_READS.historyAnchor).get()!.tokens).toBe(80)
      const sameCut=activity('foreground-history-measurement');db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,79,0,2,-1)').run(sameCut,second)
      expect(db.prepare(SESSION_READS.historyAnchor).get()!.activityId).toBe(sameCut)
      db.exec("INSERT INTO routes VALUES (1,'provider','model')")
      const price=activity('price-adoption');db.prepare('INSERT INTO price_adoptions VALUES (?,1,1,NULL)').run(price);db.prepare('INSERT INTO price_tiers VALUES (?,0,0,0.1,0.2,0.3)').run(price)
      const start=activity('foreground-request-start');db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,sameCut)
      const end=activity('foreground-request-end',start);db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='abandoned',endPullObserved=1 WHERE startActivityId=?").run(end,start)
      db.exec('BEGIN IMMEDIATE')
      const invalid=activity('foreground-history-measurement')
      expect(()=>db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,79,0,2,-1)').run(invalid,end)).toThrow('wrong activity type')
      db.exec('ROLLBACK')
      expect(db.prepare(SESSION_READS.historyAnchor).get()!.activityId).toBe(sameCut)
      // Abandoned is still the real local-call accounting end, just never a new raw-history boundary.
      const local=activity('local-measurement');db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,priceActivityId,tierOrdinal) VALUES (?,'call',?,?,150,?,0)").run(local,end,sameCut,price)
      expect(db.prepare('SELECT dependsOnActivityId FROM local_measurements').get()!.dependsOnActivityId).toBe(end)
      const plan=db.prepare('EXPLAIN QUERY PLAN '+SESSION_READS.historyAnchor).all().map(row=>row.detail).join('\n')
      expect(plan).toContain('foreground_history_measurements_source')
      expect(plan).not.toContain('TEMP B-TREE')
    } finally {db.close()}
  })
})
