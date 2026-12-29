import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson,canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { captureContext, prepareBlockSelector, readBlock, readBlocks, readSourceRefs } from '../../src/storage/reads/reads.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { activityId, blockNumber, rawCut } from '../../src/storage/primitives.js'

const opened:DatabaseSync[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const db of opened.splice(0)) db.close()})
function fixture() {
  // Typed prior SQL facts isolate reader behavior. Actual intake, native hash/clock production,
  // task acceptance and DSH lifecycle are separate source-command/complete-chain tests.
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});opened.push(db);db.exec(SESSION_SCHEMA_SQL)
  const a=(kind:string,result:number|null=null)=>Number(db.prepare('INSERT INTO activities(kind,resultOfActivityId) VALUES (?,?)').run(kind,result).lastInsertRowid)
  let seq=0
  const event=(type='user/message')=>{
    const id=a('raw-event'),position=seq++,hash=canonicalJsonHash({seq:position,type,time:position+1,data:{source:'fixture'}}).hash
    db.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(id,position,type,hash)
    return {id,seq:position}
  }
  event('model/selection')
  const enrollment=a('enrollment');db.prepare('INSERT INTO enrollments VALUES (?)').run(enrollment)
  db.exec("INSERT INTO session_metadata VALUES ('reader','meter',NULL); INSERT INTO routes VALUES (1,'provider','model'); INSERT INTO preparation_volume VALUES (0,0); INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0)")
  const price=a('price-adoption');db.prepare('INSERT INTO price_adoptions VALUES (?,1,1,NULL)').run(price);db.prepare('INSERT INTO price_tiers VALUES (?,0,0,0.1,0.2,0.3)').run(price)
  const start=event(),body=event(),end=event(),history=a('foreground-history-measurement')
  db.prepare('INSERT INTO foreground_history_measurements VALUES (?,?,4001,0,4,0)').run(history,end.id)
  const seal=a('block-seal')
  db.prepare("INSERT INTO blocks(number,hash,startTagSeq,endTagSeq,sealActivityId,foregroundHistoryMeasurementActivityId,representation) VALUES (1,?,1,3,?,?,'raw')").run('A'.repeat(43),seal,history)
  for(const raw of [start,body,end]) db.prepare('INSERT INTO block_sources VALUES (1,?)').run(raw.seq)
  db.exec('UPDATE session_statistics SET sealedBlocks=1; UPDATE preparation_volume SET pendingMeasurements=1')
  const secondStart=event(),gap=event()
  db.prepare("INSERT INTO blocks(number,hash,startTagSeq,representation) VALUES (2,?,?,'raw')").run('A'.repeat(42)+'E',secondStart.seq)
  db.prepare('INSERT INTO block_sources VALUES (2,?)').run(secondStart.seq)
  db.prepare('INSERT INTO block_sources VALUES (2,?)').run(gap.seq)
  db.prepare('INSERT INTO user_inputs VALUES (?)').run(gap.id)
  return {db,a,event,enrollment,history,seal,body,gap,cut:()=>rawCut(seq)}
}
function preparedAndReplaced(f:ReturnType<typeof fixture>) {
  const {db,a,history,seal,gap}=f
  const context=a('local-measurement')
  db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)").run(context,gap.id,context-1,history,context)
  const payload=canonicalJsonHash('prepared text')
  db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(payload.hash,payload.json)
  const batch=a('summary-batch-start');db.prepare('INSERT INTO summary_batches(startActivityId,sourceEndActivityId,basisActivityId,instructionPayloadId) VALUES (?,?,?,?)').run(batch,seal,batch-1,payload.hash)
  db.prepare('INSERT INTO summary_targets VALUES (?,1)').run(batch)
  const call=a('maintenance-call-start');db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,1,'{}')").run(call,batch)
  const callEnd=a('maintenance-call-end',call);db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(callEnd,call)
  db.prepare("INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,'{}')").run(callEnd)
  const validation=a('summary-validation');db.prepare("INSERT INTO summary_validations VALUES (?,?,'{}')").run(validation,callEnd)
  db.prepare("INSERT INTO summary_validation_targets VALUES (?,1,'accepted',NULL)").run(validation)
  const completion=a('summary-batch-end',batch);db.prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?').run(completion,batch)
  db.prepare('INSERT INTO summary_results VALUES (?,1,?,?,?,?)').run(completion,payload.hash,payload.hash,payload.hash,validation)
  db.prepare('INSERT INTO block_ratings VALUES (?,1,0,?)').run(completion,history)
  db.prepare('UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=? WHERE number=1').run(completion,completion)
  db.exec('UPDATE session_statistics SET summarizedBlocks=1; UPDATE preparation_volume SET pendingMeasurements=0')
  const measurement=a('block-measurement');db.prepare('INSERT INTO block_measurements VALUES (?,1,?,?,100,60,20,10,80)').run(measurement,context,completion)
  const task=a('decision-task-start');db.prepare('INSERT INTO decision_tasks(startActivityId,contextMeasurementActivityId,foregroundHistoryMeasurementActivityId,schedulingRouteId,force) VALUES (?,?,?,1,1)').run(task,context,history)
  db.prepare('INSERT INTO decision_task_targets VALUES (?,1,?)').run(task,measurement)
  const deciding=a('maintenance-call-start');db.prepare("INSERT INTO maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson) VALUES (?,?,1,'{}')").run(deciding,task)
  const decidedEnd=a('maintenance-call-end',deciding);db.prepare("UPDATE maintenance_calls SET endActivityId=?,endKind='complete',endPullObserved=1 WHERE startActivityId=?").run(decidedEnd,deciding)
  db.prepare("INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,'{}')").run(decidedEnd)
  const plan=a('local-measurement');db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,decisionTaskStartActivityId) VALUES (?,'plan',?,?,40,?)").run(plan,decidedEnd,context-1,task)
  const decision=a('decision',task);db.prepare('UPDATE decision_tasks SET endActivityId=? WHERE startActivityId=?').run(decision,task)
  db.prepare("INSERT INTO decisions(activityId,decisionKey,lowerTolerance,Hkv,Hquality,HStatus,qualityStatus,JStatus,BStatus,KStatus,modelRule,netMeasurementActivityId) VALUES (?,?,0.1,0,0,'known','known','unknown','unknown','unknown',?,?)").run(decision,canonicalJson(['reader',task]),canonicalJson(['fixed-source-cache-v1','common-support-v1','token-quality-v1']),plan)
  db.prepare("INSERT INTO decision_choices VALUES (?,1,'reduced',1)").run(decision)
  db.prepare('INSERT INTO authorized_applications VALUES (?,1)').run(decision)
  const before=a('local-measurement');db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)").run(before,gap.id,decision,history,context)
  const adoption=a('before-adoption');db.prepare('UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=?').run(before,adoption)
  const cut=f.cut(),receipt=f.event()
  db.prepare('INSERT INTO replacement_receipts VALUES (?,?,1)').run(receipt.id,decision)
  db.prepare('INSERT INTO block_ratings VALUES (?,1,1,?)').run(receipt.id,history)
  db.prepare("UPDATE blocks SET representation='reduced',currentRatingActivityId=? WHERE number=1").run(receipt.id)
  const after=a('local-measurement');db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'after',?,?,40,?,?)").run(after,receipt.id,receipt.id,history,after)
  db.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(receipt.id,decision,after)
  db.exec('UPDATE session_statistics SET reducedBlocks=1,completedCompressions=1')
  return {context,measurement,completion,receipt,cut}
}

describe('narrow consistent context and block readers',()=>{
  it('keeps a fixed open source and its real start identity unchanged after later intake',()=>{
    const f=fixture(),old=captureContext(f.db,{rawEnd:f.cut(),blockNumbers:[blockNumber(2)]})
    expect(old.firstManagedRawBoundary).toBe(1)
    expect(old.openBlock!.block).toMatchObject({blockNumber:2,hash:'A'.repeat(42)+'E',startTagSeq:4,sample:null})
    expect(old.openBlock!.sources.raw.map(raw=>raw.seq)).toEqual([4,5])
    const later=f.event();f.db.prepare('INSERT INTO block_sources VALUES (2,?)').run(later.seq)
    expect(old.openBlock!.block.startTagSeq).toBe(4)
    expect(old.openBlock!.sources.raw.map(raw=>raw.seq)).toEqual([4,5])
    expect(readSourceRefs(f.db,{blockNumbers:[blockNumber(2)],rawEnd:rawCut(6)}).blocks[0]!.raw.map(raw=>raw.seq)).toEqual([4,5])
    expect(captureContext(f.db,{rawEnd:f.cut(),blockNumbers:[blockNumber(2)]}).blocks[0]!.sources.raw.map(raw=>raw.seq)).toEqual([4,5,6])
    expect(()=>captureContext(f.db,{rawEnd:rawCut(6),blockNumbers:[]})).toThrow('ordered intake prefix')
    expect(()=>readSourceRefs(f.db,{blockNumbers:[blockNumber(2)],rawEnd:rawCut(4)})).toThrow('no original source')
  })

  it('separates number/full hash/not-found from case-sensitive short hash ambiguity and explicit pages',()=>{
    const f=fixture()
    expect(()=>readBlock(f.db,{hash:'A'.repeat(8)})).toThrow('Ambiguous')
    expect(readBlock(f.db,{hash:'A'.repeat(43)})!.blockNumber).toBe(1)
    expect(readBlock(f.db,{hash:'a'.repeat(8)})).toBeUndefined()
    expect(readBlock(f.db,{number:blockNumber(99)})).toBeUndefined()
    expect(()=>prepareBlockSelector({number:blockNumber(1),hash:'A'.repeat(8)})).toThrow('exactly one')
    expect(readBlocks(f.db,{afterNumber:null,limit:1})).toMatchObject({blocks:[{blockNumber:1}],nextAfterNumber:1})
    expect(readBlocks(f.db,{afterNumber:blockNumber(1),limit:1})).toMatchObject({blocks:[{blockNumber:2}],nextAfterNumber:null})
  })

  it('reads a complete sample by its original input even after the current block has an actual new receipt',()=>{
    const f=fixture(),r=preparedAndReplaced(f),value=readBlock(f.db,{number:blockNumber(1)})!
    expect(value.representation).toBe('reduced')
    expect(value.sample).toMatchObject({activityId:r.measurement,sourceRepresentation:'raw',ratingActivityId:r.completion})
    expect(value.sample!.ratingActivityId).toBeGreaterThan(value.sample!.basisActivityId)
    expect(value.sample!.basisActivityId).toBeLessThan(r.receipt.id)
    const now=readSourceRefs(f.db,{blockNumbers:[blockNumber(1)],rawEnd:f.cut()}).blocks[0]!
    expect(now.raw.map(raw=>raw.seq)).toEqual([1,2,3])
    expect(now.receipt?.seq).toBe(r.receipt.seq)
    const old=readSourceRefs(f.db,{blockNumbers:[blockNumber(1)],rawEnd:r.cut}).blocks[0]!
    expect(old.raw.map(raw=>raw.seq)).toEqual([1,2,3]);expect(old.receipt).toBeNull()
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('fails missing measurement/receipt sources and never treats corrupt references as initial raw or unavailable samples',()=>{
    const f=fixture(),r=preparedAndReplaced(f)
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(r.context)
    expect(()=>readBlock(f.db,{number:blockNumber(1)})).toThrow('Invalid persisted')
    const other=fixture(),a=preparedAndReplaced(other)
    other.db.exec('PRAGMA foreign_keys=OFF')
    other.db.prepare('DELETE FROM decision_choices WHERE decisionActivityId=(SELECT decisionActivityId FROM replacement_receipts WHERE activityId=?)').run(a.receipt.id)
    expect(()=>readSourceRefs(other.db,{blockNumbers:[blockNumber(1)],rawEnd:other.cut()})).toThrow('Invalid persisted block representation')
  })

  it('loads user/open-tool sources once per read and uses only the open partial index',()=>{
    const f=fixture()
    const call=f.event('assistant/message');f.db.prepare('INSERT INTO block_sources VALUES (2,?)').run(call.seq)
    f.db.prepare('INSERT INTO tool_calls(eventActivityId,toolCallId) VALUES (?,?)').run(call.id,'open')
    const prepare=f.db.prepare.bind(f.db),statements:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{statements.push(sql);return prepare(sql)})
    const page=readBlocks(f.db,{afterNumber:null,limit:2})
    expect(page.blocks[0]!.protection).toEqual({latestUserInputActivityId:null,openToolCallIds:[]})
    expect(page.blocks[1]!.protection).toEqual({latestUserInputActivityId:activityId(f.gap.id),openToolCallIds:['open']})
    expect(statements.filter(sql=>sql.includes('FROM user_inputs AS user'))).toHaveLength(1)
    const open=statements.filter(sql=>sql.includes('WHERE call.resultEventActivityId IS NULL'))
    expect(open).toHaveLength(1)
    const plan=prepare('EXPLAIN QUERY PLAN '+open[0]!).all().map(row=>row.detail).join('\n')
    expect(plan).toContain('tool_calls_open')
    expect(statements.some(sql=>sql.includes('FROM request_payloads'))).toBe(false)
  })

  it('preserves signed volume and legal absence while refusing a hole in the required history window',()=>{
    const f=fixture()
    f.db.exec('UPDATE preparation_volume SET pendingTokens=-700; UPDATE session_statistics SET compressibleTokens=-20')
    const view=captureContext(f.db,{rawEnd:f.cut(),blockNumbers:[]})
    expect(view.volume.pendingTokens).toBe(-700)
    expect(view.statistics.compressibleTokens).toBe(-20)
    expect(view.historyAnchor).toMatchObject({dependsOnActivityId:Number(f.db.prepare('SELECT activityId FROM raw_events WHERE seq=3').get()!.activityId),sourceRawEnd:4})
    f.db.exec('PRAGMA foreign_keys=OFF;DELETE FROM raw_events WHERE seq=2')
    expect(()=>captureContext(f.db,{rawEnd:f.cut(),blockNumbers:[]})).toThrow('Incomplete history source window')
  })
})
