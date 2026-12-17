import { describe,expect,it,vi } from 'vitest'
import { beginMaintenanceCall } from '../../src/storage/accounting/call-starts.js'
import { finishMaintenanceCall } from '../../src/storage/accounting/call-ends.js'
import { beginSummaryBatch,recordSummaryValidation } from '../../src/storage/maintenance/summary.js'
import { validateDecisionCallEnd } from '../../src/storage/maintenance/decision-sources.js'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'
import { decisionEconomicFixture } from './decision-economic-fixture.js'

function summary() {
  const f=accountingFixture(),seal=activityId(Number(f.db.prepare('SELECT sealActivityId FROM blocks WHERE number=1').get()!.sealActivityId))
  const batch=beginSummaryBatch(f.db,{kind:'fresh',sourceEndActivityId:seal,basisActivityId:f.input().context.basisActivityId,instruction:'summary source',blockNumbers:[blockNumber(1)]})!
  const start=()=>beginMaintenanceCall(f.db,{taskStartActivityId:batch.batchStartActivityId,route:{provider:'p',model:'m'},price:f.rule(),generationOptions:{},baseCallStartActivityId:null,
    parts:[{payload:'actual summary source'}],cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
  return {...f,start}
}
function corruptOutcome(db:ReturnType<typeof accountingFixture>['db'],end:ActivityId,responseEvidence:unknown) {
  const old=db.prepare('SELECT * FROM maintenance_responses WHERE endActivityId=?').get(end)!
  // FK-off is confined to this deliberate immutable-source corruption injection: an accepted
  // validation may already reference the response. Construction never disables constraints.
  db.exec('PRAGMA foreign_keys=OFF')
  try {
    db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(end)
    db.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(end,canonicalJson({finish:{kind:'stop'},responseEvidence}),old.assembledResponseJson!,old.replayMessageJson!,old.retainedToolCallsJson!)
  } finally {db.exec('PRAGMA foreign_keys=ON')}
}
describe('removed private evidence and genuine failed-source gates',()=>{
  it.each([{lineage:'unknown',providerUsage:null},null,'wrong-type'])('does not promote a stored complete decision with any evidence key (%j)',async evidence=>{
    const f=await decisionEconomicFixture()
    try {
      const task=f.task(),before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>validateDecisionCallEnd(f.db,task.started.taskStartActivityId,task.end.endActivityId)).not.toThrow()
      corruptOutcome(f.db,task.end.endActivityId,evidence)
      const sql:string[]=[],prepare=f.db.prepare.bind(f.db)
      const spy=vi.spyOn(f.db,'prepare').mockImplementation(statement=>{sql.push(statement);return prepare(statement)})
      expect(()=>validateDecisionCallEnd(f.db,task.started.taskStartActivityId,task.end.endActivityId)).toThrow(expect.objectContaining({name:'Error',message:'Decision response has unsupported outcome fields'}))
      expect(sql).toHaveLength(1)
      expect(sql[0]).toContain("json_each(response.streamOutcomeJson)")
      expect(sql[0]).not.toMatch(/assembledResponseJson|replayMessageJson|retainedToolCallsJson|payloadJson/)
      spy.mockRestore()
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    } finally {vi.restoreAllMocks();await f.close()}
  })
  it.each([{lineage:'unknown',providerUsage:null},null,'wrong-type'])('does not accept summary validation from stored complete plus any evidence key (%j)',evidence=>{
    const f=summary()
    try {
      const call=f.start(),end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'complete',pullObserved:true,
        response:{streamOutcome:{finish:{kind:'stop'}},assembledResponse:[],retainedToolCalls:[],replayMessage:null}}).acceptance
      recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})
      corruptOutcome(f.db,end.endActivityId,evidence)
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]}))
        .toThrow(expect.objectContaining({name:'TypeError',message:'Unexpected or missing maintenance response fields'}))
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      expect(f.db.prepare('SELECT COUNT(*) n FROM summary_validations').get()!.n).toBe(1n)
    } finally {f.db.close()}
  })
  it('retains legitimate failed public diagnostics and partial/rejected validation without accepting complete output',()=>{
    const f=summary()
    try {
      const call=f.start(),end=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'error',pullObserved:null,
        response:{streamOutcome:{error:{code:'TRANSPORT',message:'incomplete actual public response'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
      for(const status of ['partial','rejected'] as const) expect(recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:{reason:'incomplete public response'},targets:[{blockNumber:blockNumber(1),status,reason:null}]})).toHaveProperty('validationActivityId')
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      expect(()=>recordSummaryValidation(f.db,{callEndActivityId:end.endActivityId,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]}))
        .toThrow(expect.objectContaining({name:'DomainCommandRejected'}))
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      expect(f.db.prepare('SELECT endPullObserved FROM maintenance_calls').get()!.endPullObserved).toBeNull()
      expect(f.db.prepare('SELECT endActivityId FROM summary_batches').get()!.endActivityId).toBeNull()
    } finally {f.db.close()}
  })
  it('rejects a real incomplete decision response as failed output without reinterpreting it source corruption',async()=>{
    const f=await decisionEconomicFixture()
    try {
      const task=f.task(),call=beginMaintenanceCall(f.db,{taskStartActivityId:task.started.taskStartActivityId,route:{provider:'maintenance',model:'engine'},price:f.price,generationOptions:{},baseCallStartActivityId:null,parts:[{payload:'another actual attempt'}],
        cacheInput:{referenceStatus:'none',referenceInputHash:null,sharedPrefixTokens:0,estimationRule:'ideal-prefix-v1'}})
      const ended=finishMaintenanceCall(f.db,{startActivityId:call.startActivityId,endKind:'error',pullObserved:null,response:{streamOutcome:{error:{code:'TRANSPORT',message:'incomplete public response'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}}).acceptance
      expect(()=>validateDecisionCallEnd(f.db,task.started.taskStartActivityId,ended.endActivityId)).toThrow(expect.objectContaining({name:'DomainCommandRejected'}))
    } finally {await f.close()}
  })
})
