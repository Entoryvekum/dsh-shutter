import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_READS, SESSION_SCHEMA_SQL, validateSessionSchema } from '../../src/storage/core/schema.js'
import { LOCAL_ENTRY_PREDICATE, PROVIDER_ENTRY_PREDICATE } from '../../src/storage/core/schema-business.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { controlOverrides } from './control-overrides-fixture.js'

const opened: DatabaseSync[] = []
afterEach(() => { for (const db of opened.splice(0)) db.close() })
function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  opened.push(db); db.exec('PRAGMA foreign_keys=ON'); db.exec(SESSION_SCHEMA_SQL)
  return db
}

it('stores ordinary control deltas only as current codec JSON text, rejecting the old object column shape',()=>{
  const db=database(),source=raw(db),id=activity(db,'local-measurement'),encoded=controlOverrides({reasoningEffort:ReasoningEffortId('high')})
  const insert=db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,controlOverridesJson) VALUES (?,'context',?,?,100,?)")
  expect(()=>insert.run(id,source,source,JSON.stringify({set:{reasoningEffort:'high'},omit:[]}))).toThrow()
  insert.run(id,source,source,canonicalJson(encoded))
  expect(JSON.parse(String(db.prepare('SELECT controlOverridesJson FROM local_measurements WHERE activityId=?').get(id)!.controlOverridesJson))).toBe(encoded)
})
function activity(db: DatabaseSync, kind: string, result: number | null = null): number {
  return Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
}
function raw(db: DatabaseSync, type = 'user/message', result: number | null = null): number {
  const id = activity(db,'raw-event',result)
  db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(id,Number(db.prepare('SELECT COUNT(*) count FROM raw_events').get()!.count),type,'a'.repeat(64))
  return id
}
function routeAndPrice(db: DatabaseSync): number {
  db.exec("INSERT INTO routes VALUES (1,'provider','model')")
  const id = activity(db,'price-adoption')
  db.prepare('INSERT INTO price_adoptions VALUES (?,1,0.1,NULL)').run(id)
  db.prepare('INSERT INTO price_tiers VALUES (?,0,0,0.001,0.002,0.003)').run(id)
  db.prepare('INSERT INTO price_tiers VALUES (?,1,100,0.002,0.004,0.005)').run(id)
  return id
}
function history(db: DatabaseSync, source: number): number {
  const id = activity(db,'foreground-history-measurement')
  db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,0,0,0,-1)').run(id,source)
  return id
}
function context(db: DatabaseSync, source: number, historyId: number | null = null): number {
  const id = activity(db,'local-measurement')
  db.prepare(`INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId)
    VALUES (?,'context',?,?,100,?,?)`).run(id,source,id-1,historyId,historyId===null ? null : id)
  return id
}
function call(db: DatabaseSync, task: number): { start: number; end: number } {
  const start = activity(db,'maintenance-call-start')
  db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,1,'{}')").run(start,task)
  const end = activity(db,'maintenance-call-end',start)
  db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(end,start)
  db.prepare("INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,'{}')").run(end)
  return { start,end }
}
function preparedBlock(db: DatabaseSync): { source: number; history: number; context: number; sample: number } {
  routeAndPrice(db)
  raw(db); const source = raw(db), h = history(db,source), seal = activity(db,'block-seal')
  db.prepare(`INSERT INTO blocks(number,hash,startTagSeq,endTagSeq,sealActivityId,foregroundHistoryMeasurementActivityId,representation)
    VALUES (1,?,0,1,?,?,'raw')`).run('A'.repeat(43),seal,h)
  db.prepare('INSERT INTO request_payloads VALUES (?,?)').run('a'.repeat(64),'"body"')
  const batch = activity(db,'summary-batch-start')
  db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(batch,seal,batch-1,'a'.repeat(64))
  db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(batch)
  const summaryCall = call(db,batch), validation = activity(db,'summary-validation')
  db.prepare("INSERT INTO summary_validations VALUES (?,?,'{}')").run(validation,summaryCall.end)
  db.prepare("INSERT INTO summary_validation_targets VALUES (?,1,'accepted',NULL)").run(validation)
  const complete = activity(db,'summary-batch-end',batch)
  db.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(complete,batch)
  db.prepare('INSERT INTO summary_results VALUES (?,1,?,?,?,?)').run(complete,'a'.repeat(64),'a'.repeat(64),'a'.repeat(64),validation)
  db.prepare('INSERT INTO block_ratings VALUES (?,1,0,?)').run(complete,h)
  db.prepare('UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=? WHERE number=1').run(complete,complete)
  const c = context(db,source,h), sample = activity(db,'block-measurement')
  // The complete-input readings need not be monotone. Independent prefix is not a full-input coordinate.
  db.prepare('INSERT INTO block_measurements VALUES (?,1,?,?,100,150,80,120,180)').run(sample,c,complete)
  return { source,history:h,context:c,sample }
}
function decision(db: DatabaseSync): { source: number; history: number; task: number; decision: number; context: number } {
  const block = preparedBlock(db), task = activity(db,'decision-task-start')
  db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,0)').run(task,block.context,block.history)
  db.prepare('INSERT INTO decision_task_targets VALUES (?,1,?)').run(task,block.sample)
  const id = activity(db,'decision',task)
  db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(id,task)
  db.prepare(`INSERT INTO decisions(activityId,decisionKey,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule)
    VALUES (?,?,'not-applicable','not-applicable','not-applicable','not-applicable','not-applicable',?)`).run(id,canonicalJson(['schema-fixture',task]),canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']))
  return { source:block.source,history:block.history,task,decision:id,context:block.context }
}

describe('complete current session schema', () => {
  it('creates all 53 tables with immediate foreign keys and no old-format completion wrappers', () => {
    const db = database()
    expect(() => validateSessionSchema(db)).not.toThrow()
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND substr(name,1,7)!='sqlite_'").all().map(row => row.name)
    expect(names).toHaveLength(53)
    for (const forbidden of ['observations','snapshots','fork_inputs','fork_acceptances','child_creation_completions','compression_inputs','quality_state']) expect(names).not.toContain(forbidden)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(() => db.exec('INSERT INTO block_sources VALUES (1,0)')).toThrow()
  })

  it('keeps initial raw L0 legal while final visible choices require L1–L4 and hidden has none', () => {
    const db = database(), d = decision(db)
    expect(db.prepare('SELECT retentionLevel FROM block_ratings').get()!.retentionLevel).toBe(0)
    const insert = db.prepare('INSERT INTO decision_choices VALUES (?,1,?,?,NULL,NULL,NULL)')
    expect(() => insert.run(d.decision,'raw',0)).toThrow()
    expect(() => insert.run(d.decision,'hidden',1)).toThrow()
    expect(() => insert.run(d.decision,'raw',null)).toThrow()
    insert.run(d.decision,'hidden',null)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('requires a real complete start identity when a block is created and never permits identity replacement', () => {
    const db = database()
    raw(db)
    expect(() => db.exec("INSERT INTO blocks(number,representation) VALUES (1,'raw')")).toThrow('actual tag message')
    expect(() => db.exec("INSERT INTO blocks(number,startTagSeq,representation) VALUES (1,0,'raw')")).toThrow('NOT NULL constraint failed: blocks.hash')
    db.prepare("INSERT INTO blocks(number,hash,startTagSeq,representation) VALUES (1,?,0,'raw')").run('A'.repeat(43))
    expect(db.prepare('SELECT hash,startTagSeq FROM blocks').get()).toEqual({ hash:'A'.repeat(43),startTagSeq:0 })
    expect(() => db.prepare('UPDATE blocks SET hash=? WHERE number=1').run('B'.repeat(42)+'A')).toThrow('immutable')
    raw(db)
    expect(() => db.exec('UPDATE blocks SET startTagSeq=1 WHERE number=1')).toThrow('immutable')
    expect(() => db.exec("INSERT INTO blocks(number,hash,representation) VALUES (2,'bad','raw')")).toThrow()
  })

  it('enforces complete summary provenance and sample/block ownership without patching old samples', () => {
    const db = database(), b = preparedBlock(db)
    raw(db)
    db.prepare("INSERT INTO blocks(number,hash,startTagSeq,representation) VALUES (2,?,2,'raw')").run('B'.repeat(42)+'A')
    expect(() => db.prepare('UPDATE blocks SET candidateMeasurementActivityId=? WHERE number=2').run(b.sample)).toThrow()
    expect(() => db.prepare('UPDATE block_measurements SET rawContextTokens=0 WHERE activityId=?').run(b.sample)).toThrow('immutable')
    expect(() => db.prepare('INSERT INTO block_measurements VALUES (?,1,?,NULL,100,0,NULL,120,180)').run(activity(db,'block-measurement'),b.context)).toThrow()
    expect(() => db.prepare('INSERT INTO summary_results VALUES (?,2,?,?,?,?)').run(
      Number(db.prepare('SELECT completionActivityId FROM summary_results').get()!.completionActivityId),'a'.repeat(64),'a'.repeat(64),'a'.repeat(64),
      Number(db.prepare('SELECT activityId FROM summary_validations').get()!.activityId))).toThrow('outside')
  })

  it('preserves signed Q/P and all-pending volume', () => {
    const db = database(), p = routeAndPrice(db), source = raw(db)
    db.exec('INSERT INTO preparation_volume VALUES (-123,0); INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,-8)')
    db.prepare('INSERT INTO foreground_waiting_history VALUES (?,1,?,0,-5,-20)').run(source,p)
    expect(() => db.exec('UPDATE preparation_volume SET pendingTokens=9007199254740992')).toThrow()
    expect(() => db.exec('UPDATE session_statistics SET compressibleTokens=-9007199254740992')).toThrow()
    expect(() => db.exec('UPDATE foreground_waiting_history SET compressibleTokenCalls=9007199254740992')).toThrow()
    expect(() => db.exec('INSERT INTO preparation_volume VALUES (0,0)')).toThrow()
  })

  it('retains R-01 unknown first crossings and their unique key instead of dropping them as not applicable', () => {
    const db = database(), p = routeAndPrice(db), start = activity(db,'foreground-request-start')
    db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,start-1)
    const event = raw(db,'assistant/message',start)
    db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='committed',endPullObserved=1 WHERE startActivityId=?").run(event,start)
    db.prepare('INSERT INTO foreground_settlements VALUES (?,1,1,?,1,1,1,1)').run(event,p)
    const reset = activity(db,'enrollment'); db.prepare('INSERT INTO enrollments VALUES (?)').run(reset)
    const insert = db.prepare('INSERT INTO foreground_tier_boundaries VALUES (1,?,?,1,?,150,NULL,NULL,?)')
    insert.run(p,reset,event,'unknown')
    expect(() => insert.run(p,reset,event,'unknown')).toThrow()
    expect(() => db.exec("UPDATE foreground_tier_boundaries SET supportStatus='not-applicable'")).toThrow()
    expect(() => db.exec("UPDATE foreground_tier_boundaries SET supportStatus='hot-append'")).toThrow()
    expect(db.prepare('SELECT supportStatus,normalMissTokens FROM foreground_tier_boundaries').get()).toEqual({supportStatus:'unknown',normalMissTokens:null})
  })

  it('keeps native base64url encoding identities distinct from hex persisted-event hashes',()=>{
    const db=database();routeAndPrice(db)
    const start=activity(db,'foreground-request-start')
    db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,start-1)
    const nativeHash='A'.repeat(43)
    db.prepare("INSERT INTO call_cache_inputs VALUES (?,'observed',?,10,'ideal-prefix-v1','known',?,1,150)").run(start,nativeHash,nativeHash)
    const next=activity(db,'foreground-request-start')
    db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(next,next-1)
    expect(()=>db.prepare("INSERT INTO call_cache_inputs VALUES (?,'observed',?,10,'ideal-prefix-v1','unknown',NULL,NULL,NULL)").run(next,'a'.repeat(64))).toThrow()
    expect(()=>db.prepare("INSERT INTO call_cache_inputs VALUES (?,'observed',?,10,'ideal-prefix-v1','unknown',NULL,NULL,NULL)").run(next,'B'.repeat(43))).toThrow()
    const event=raw(db)
    expect(db.prepare('SELECT eventHash FROM raw_events WHERE activityId=?').get(event)!.eventHash).toBe('a'.repeat(64))
  })

  it('keeps R-02 complete unassociated usage unpriced and never admits it to a billing prefix', () => {
    const db = database(), p = routeAndPrice(db), event = raw(db,'assistant/message')
    db.prepare('INSERT INTO foreground_settlements VALUES (?,1,1,NULL,NULL,1,NULL,NULL)').run(event)
    const entry = activity(db,'provider-measurement')
    db.prepare('INSERT INTO provider_measurements VALUES (?,?,NULL,NULL,3,4,5,6)').run(entry,event)
    expect(() => db.prepare('UPDATE foreground_settlements SET priceActivityId=?,tierOrdinal=0,priceEvidenceOrdinal=1,groupEvidenceOrdinal=1').run(p)).toThrow('immutable')
    const other = raw(db,'assistant/message')
    expect(() => db.prepare('INSERT INTO foreground_settlements VALUES (?,1,1,?,0,2,1,1)').run(other,p)).toThrow('cannot prove')
    const columns = Array(12).fill('0').join(',')
    expect(() => db.exec(`INSERT INTO provider_prefixes VALUES (${entry},1,${columns})`)).toThrow('complete priced entry')
    expect(db.prepare('SELECT priceActivityId,tierOrdinal,output FROM provider_measurements').get()).toEqual({priceActivityId:null,tierOrdinal:null,output:6})
  })

  it('enforces d<m<a, distinct real adoption identity and one-fill before reuse', () => {
    const db = database(), d = decision(db), a = activity(db,'before-adoption')
    expect(() => db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=?').run(d.context,a)).toThrow()
    const m = context(db,d.source,d.history), adopted = activity(db,'before-adoption')
    db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=?').run(m,adopted)
    expect(d.decision).toBeLessThan(m); expect(m).toBeLessThan(adopted)
    expect(() => db.exec('UPDATE decisions SET beforeMeasurementActivityId=NULL,beforeAdoptionActivityId=NULL')).toThrow('immutable')
    expect(() => db.prepare('UPDATE decisions SET beforeAdoptionActivityId=?').run(m)).toThrow()
  })

  it('requires permanent authorization and actual adopted before for receipts and a final after baseline', () => {
    const db = database(), d = decision(db)
    db.prepare("INSERT INTO decision_choices VALUES (?,1,'hidden',NULL,NULL,NULL,NULL)").run(d.decision)
    const replacement = raw(db), insert = db.prepare('INSERT INTO replacement_receipts VALUES (?,?,1)')
    expect(() => insert.run(replacement,d.decision)).toThrow()
    const m = context(db,d.source,d.history), a = activity(db,'before-adoption')
    db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=?').run(m,a)
    db.prepare('INSERT INTO authorized_applications VALUES (?,1)').run(d.decision)
    db.prepare('INSERT INTO pending_applications VALUES (?,1)').run(d.decision)
    const receipt = raw(db); insert.run(receipt,d.decision)
    expect(() => db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(receipt,d.decision,m)).toThrow('after')
    const after = activity(db,'local-measurement')
    db.prepare(`INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId)
      VALUES (?,'after',?,?,10,?,?)`).run(after,receipt,receipt,d.history,after)
    db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(receipt,d.decision,after)
    db.prepare('DELETE FROM pending_applications WHERE decisionActivityId=?').run(d.decision)
    expect(db.prepare('SELECT COUNT(*) n FROM authorized_applications').get()!.n).toBe(1)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('requires real call ends, keeps no-pull out of pending/entries and disallows cross-task bases', () => {
    const db = database(), b = preparedBlock(db)
    const task = Number(db.prepare('SELECT startActivityId FROM summary_batches').get()!.startActivityId)
    const other = activity(db,'summary-batch-start')
    const seal = Number(db.prepare('SELECT sealActivityId FROM blocks').get()!.sealActivityId)
    db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(other,seal,other-1,'a'.repeat(64))
    const first = call(db,task), next = activity(db,'maintenance-call-start')
    expect(() => db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson,baseCallStartActivityId) VALUES (?,?,1,'{}',?)").run(next,other,first.start)).toThrow()
    const start = activity(db,'foreground-request-start')
    db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,start-1)
    expect(() => db.prepare("INSERT INTO pending_call_calculations VALUES (?,'local')").run(start)).toThrow('real participating end')
    const end = activity(db,'foreground-request-end',start)
    db.prepare("UPDATE foreground_requests SET endActivityId=?,endKind='abandoned',endPullObserved=0 WHERE startActivityId=?").run(end,start)
    expect(() => db.prepare("INSERT INTO pending_call_calculations VALUES (?,'provider')").run(start)).toThrow('real participating end')
    expect(() => db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens) VALUES (?,'call',?,?,0)").run(activity(db,'local-measurement'),end,b.context)).toThrow('actual source')
  })

  it('permits necessary terminal payload differences for both real end kinds, never before an end', () => {
    const db=database(); routeAndPrice(db)
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run('a'.repeat(64),'{}')
    for (const kind of ['committed','abandoned']) {
      const start=activity(db,'foreground-request-start')
      db.prepare("INSERT INTO foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson) VALUES (?,1,?,'{}')").run(start,start-1)
      expect(()=>db.prepare('UPDATE foreground_requests SET endPayloadId=? WHERE startActivityId=?').run('a'.repeat(64),start)).toThrow()
      const end=kind==='committed' ? raw(db,'assistant/message',start) : activity(db,'foreground-request-end',start)
      db.prepare('UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=1,endPayloadId=? WHERE startActivityId=?').run(end,kind,'a'.repeat(64),start)
      expect(db.prepare('SELECT endKind,endPayloadId FROM foreground_requests WHERE startActivityId=?').get(start)).toEqual({endKind:kind,endPayloadId:'a'.repeat(64)})
    }
  })

  it('preserves complete rule ordering and uses the actual complete-entry partial predicates for tail seeks', () => {
    const db = database(), p = routeAndPrice(db)
    expect(() => db.prepare('INSERT INTO price_tiers VALUES (?,3,200,0,0,0)').run(p)).toThrow('consecutive')
    expect(() => db.prepare('INSERT INTO price_tiers VALUES (?,2,90,0,0,0)').run(p)).toThrow('consecutive')
    expect(() => db.prepare('INSERT INTO price_tiers VALUES (?,2,200,0.3,0.2,0)').run(p)).toThrow()
    for (const [table,predicate] of [['local_measurements',LOCAL_ENTRY_PREDICATE],['provider_measurements',PROVIDER_ENTRY_PREDICATE]]) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT activityId FROM ${table} WHERE ${predicate} AND priceActivityId=? AND tierOrdinal=? ORDER BY activityId DESC LIMIT 1`).all(p,0).map(row=>row.detail).join('\n')
      expect(plan).toMatch(/SEARCH .* USING (?:COVERING )?INDEX .*valid_entry \(priceActivityId=\? AND tierOrdinal=\?\)/)
      expect(plan).not.toContain('TEMP B-TREE')
    }
    const complete=db.prepare('EXPLAIN QUERY PLAN '+SESSION_READS.completeBlockSample).all(1).map(row=>row.detail).join('\n')
    expect(complete).toMatch(/SEARCH sample USING INDEX block_measurements_complete \(blockNumber=\?\)/)
    expect(complete).toMatch(/SEARCH context USING INTEGER PRIMARY KEY \(rowid=\?\) LEFT-JOIN/)
    expect(complete).not.toContain('TEMP B-TREE')
  })
})
