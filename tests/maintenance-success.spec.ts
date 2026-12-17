import { describe,expect,it } from 'vitest'
import { isSuccessfulMaintenanceTermination,prepareMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { validateDecisionCallEnd } from '../src/storage/maintenance/decision-sources.js'
import { recordSummaryValidation } from '../src/storage/maintenance/summary.js'
import { accountingFixture } from './storage/accounting-fixture.js'
import { activityId, blockNumber } from '../src/storage/primitives.js'

describe('one maintenance accepted-output rule',()=>{
  it.each(['stop','max-tokens','tool-calls'])('allows complete %s from actual true or legitimate historical NULL, without upgrading it',finish=>{
    expect(isSuccessfulMaintenanceTermination('complete',false,finish,false)).toBe(true)
    expect(isSuccessfulMaintenanceTermination('complete',true,finish,false)).toBe(false)
  })
  it.each([
    ['error',false,'stop',false],['cancelled',false,'stop',false],['complete',false,null,false],
    ['complete',false,'error',false],['complete',false,'stop',true],
  ] as const)('rejects end=%s, noPull=%s, finish=%s, error=%s',(kind,noPull,finish,error)=>{
    expect(isSuccessfulMaintenanceTermination(kind,noPull,finish,error)).toBe(false)
  })
  it('keeps real decision SQL scalar-only and summary diagnostics separate from accepted output',()=>{
    const f=accountingFixture()
    try {
      const after=f.installAfter(),task=activityId(Number(f.db.prepare('SELECT startActivityId FROM summary_batches').get()!.startActivityId))
      const end=activityId(Number(f.db.prepare('SELECT endActivityId FROM maintenance_calls WHERE taskStartActivityId=?').get(task)!.endActivityId))
      const decision=activityId(Number(f.db.prepare('SELECT startActivityId FROM decision_tasks').get()!.startActivityId))
      // These are the shared explicit prior counterpart sources. Alter only the retained
      // outcome to exercise its accepted-source gate; no Native/model or full fork is claimed.
      const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
      f.db.exec('PRAGMA foreign_keys=OFF')
      try {
        f.db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(end)
        f.db.prepare('INSERT INTO maintenance_responses(endActivityId,streamOutcomeJson) VALUES (?,?)').run(end,'{"error":{"code":"E","message":"actual failure"},"finish":{"kind":"stop"}}')
      } finally {f.db.exec('PRAGMA foreign_keys=ON')}
      expect(()=>recordSummaryValidation(f.db,{callEndActivityId:end,diagnostic:null,targets:[{blockNumber:blockNumber(1),status:'accepted',reason:null}]})).toThrow('Failed or unterminated summary')
      expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
      expect(recordSummaryValidation(f.db,{callEndActivityId:end,diagnostic:{actual:'failure'},targets:[{blockNumber:blockNumber(1),status:'partial',reason:'not accepted'}]}).validationActivityId).toBeGreaterThan(end)
      const original=f.db.prepare.bind(f.db),queries:string[]=[]
      f.db.prepare=(sql:string)=>{queries.push(sql);return original(sql)}
      validateDecisionCallEnd(f.db,decision,after.decisionEnd)
      f.db.prepare=original
      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain("json_extract(response.streamOutcomeJson,'$.finish.kind')")
      expect(queries[0]).not.toMatch(/(?:SELECT|,)\s*response\.streamOutcomeJson(?:\s+AS\s+\w+)?\s*(?:,|FROM)/i)
      expect(queries[0]).not.toMatch(/assembledResponseJson|replayMessageJson|retainedToolCallsJson/)
      // The full codec remains the authority for response shapes; this scalar predicate
      // intentionally neither manufactures a response object nor interprets response bodies.
      expect(prepareMaintenanceResponse({streamOutcome:{finish:{kind:'max-tokens'}},assembledResponse:null,replayMessage:null,retainedToolCalls:null}).streamOutcome.finish).toEqual({kind:'max-tokens'})
      expect(task).toBeLessThan(end)
    } finally {f.db.close()}
  })
})
