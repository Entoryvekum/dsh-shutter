import { describe,expect,it } from 'vitest'
import { accountingFixture } from './accounting-fixture.js'
import { readCurrentBlockSources } from '../../src/storage/reads/block-current-sources.js'
import { validateApplicationSource } from '../../src/storage/maintenance/application-sources.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'

describe('shared current source facts independent of prepared-task eligibility',()=>{
  it('accepts real unprepared/open sources and rejects a broken promised start without repairing it',()=>{
    const f=accountingFixture()
    try {
      transaction(f.db,false,()=>{
        expect(readCurrentBlockSources(f.db,1)).toMatchObject({summaryActivityId:null,representation:'raw'})
        expect(readCurrentBlockSources(f.db,2)).toMatchObject({sealActivityId:null,summaryActivityId:null})
      })
      f.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM raw_events WHERE seq=0')
      expect(()=>transaction(f.db,false,()=>readCurrentBlockSources(f.db,1))).toThrow('real start raw')
      expect(f.db.prepare('SELECT 1 FROM raw_events WHERE seq=0').get()).toBeUndefined()
    } finally {f.db.close()}
  })
  it('proves a typed accepted plan/before/receipt without applying current task admission again',()=>{
    const f=accountingFixture()
    try {
      // Full accepted source counterparts isolate authorization proof. They do not assert
      // the not-yet-integrated decision/receipt writer or model execution ran end-to-end.
      f.installAfter()
      const decision=activityId(Number(f.db.prepare('SELECT decisionActivityId FROM replacement_receipts').get()!.decisionActivityId))
      transaction(f.db,false,()=>{
        expect(validateApplicationSource(f.db,decision,blockNumber(1))).toBe('raw')
        expect(readCurrentBlockSources(f.db,1)).toMatchObject({representation:'reduced',receiptDecisionActivityId:BigInt(decision)})
      })
      f.db.exec("UPDATE blocks SET representation='hidden',currentRatingActivityId=NULL,expiryActivityId=NULL WHERE number=1")
      // The immutable original authorization still has its original source; corrupt current
      // representation is a separate projection failure, never a reason to reprice it.
      expect(transaction(f.db,false,()=>validateApplicationSource(f.db,decision,blockNumber(1)))).toBe('raw')
      expect(()=>transaction(f.db,false,()=>readCurrentBlockSources(f.db,1))).toThrow('representation disagrees')
    } finally {f.db.close()}
  })
  it.each(['missing-finish','actual-error','failed-end'] as const)('rejects corrupted accepted plan source %s through the sole success proof',mode=>{
    const f=accountingFixture()
    try {
      const source=f.installAfter(),decision=activityId(Number(f.db.prepare('SELECT decisionActivityId FROM replacement_receipts').get()!.decisionActivityId))
      f.db.exec('PRAGMA foreign_keys=OFF')
      if(mode==='failed-end') {
        const row=f.db.prepare('SELECT * FROM maintenance_calls WHERE endActivityId=?').get(source.decisionEnd)!
        f.db.prepare('DELETE FROM maintenance_calls WHERE startActivityId=?').run(row.startActivityId!)
        f.db.prepare('INSERT INTO maintenance_calls VALUES (?,?,?,?,?,?,?,?)').run(row.startActivityId!,row.taskStartActivityId!,row.routeId!,row.generationOptionsJson!,row.baseCallStartActivityId!,row.endActivityId!,'error',row.endPullObserved!)
      } else {
        f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(source.decisionEnd)
        f.db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,?)').run(source.decisionEnd,mode==='missing-finish' ? '{}' : '{"error":{"code":"PROVIDER","message":"real failed response"},"finish":{"kind":"stop"}}')
      }
      expect(()=>transaction(f.db,false,()=>validateApplicationSource(f.db,decision,blockNumber(1)))).toThrow('successful maintenance response')
    } finally {f.db.close()}
  })
  it('keeps an accepted full capacity-terminal choice legal without rejudging economics',()=>{
    const f=accountingFixture()
    try {
      const source=f.installAfter(),decision=activityId(Number(f.db.prepare('SELECT decisionActivityId FROM replacement_receipts').get()!.decisionActivityId))
      f.db.exec('PRAGMA foreign_keys=OFF')
      f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(source.decisionEnd)
      f.db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,?)').run(source.decisionEnd,'{"finish":{"kind":"max-tokens"}}')
      expect(transaction(f.db,false,()=>validateApplicationSource(f.db,decision,blockNumber(1)))).toBe('raw')
    } finally {f.db.close()}
  })

})
