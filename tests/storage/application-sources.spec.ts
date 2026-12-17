import { testSession } from '../test-session.js'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { readAdoptedBeforeSource,readApplicationAfterReference,readBeforeReference,readHistoricalReceiptAfter,validateApplicationSource } from '../../src/storage/maintenance/application-sources.js'
import { adoptAfterQualityBaseline } from '../../src/storage/maintenance/application-quality.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { readCurrentQuality } from '../../src/storage/accounting/quality-period.js'
import { createRequestControlOverrides,restoreRequestControls } from '../../src/call/request-controls.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId, blockNumber } from '../../src/storage/primitives.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})

describe('actual adopted-before control path and last-after quality source',()=>{
  it('restores after controls from original before despite intervening headers, ordered tool schemas, effort and omission changes',()=>{
    const f=fixture(),originalTool={name:'lookup',description:'actual schema order',parameters:{type:'object',properties:{a:{type:'string'},b:{type:'number'}}}},actualTool={name:'lookup',description:'actual schema order',parameters:{type:'object',properties:{b:{type:'number'},a:{type:'string'}}}}
    f.ordinary(f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m',reasoningEffort:ReasoningEffortId('low'),stop:['before'],maxTokens:10},tools:[originalTool]}}))
    const actual={provider:'p',model:'m',reasoningEffort:ReasoningEffortId('high'),tools:[actualTool]},delta=createRequestControlOverrides({request:actual,loggedHeader:f.session.requestHeader(),loggedToolHistory:f.session.toolHistory()})
    const after=f.installAfter(delta,{config:{provider:'p',model:'m',reasoningEffort:ReasoningEffortId('none'),stop:['later'],maxTokens:20},tools:[originalTool]})
    const source=transaction(f.db,false,()=>readApplicationAfterReference(f.db,after.activityId))
    const adopted = transaction(f.db,false,()=>readAdoptedBeforeSource(f.db,source.decisionActivityId))!
    expect(adopted.controlOverrides).toBe(delta)
    expect(adopted.measurement).toEqual(source.before.measurement)
    expect(source.before.rawEnd).toBeLessThan(source.rawEnd)
    expect(f.db.prepare('SELECT controlOverridesJson FROM local_measurements WHERE activityId=?').get(after.activityId)!.controlOverridesJson).toBeNull()
    const prefix=testSession(f.session.id,f.session.snapshotEvents().slice(0,source.before.rawEnd),f.session.header,SessionLogOffset(Math.min(f.session.inheritedEventCount,source.before.rawEnd)))
    const restored=restoreRequestControls({loggedHeader:prefix.requestHeader(),loggedToolHistory:prefix.toolHistory()},adopted.controlOverrides)
    expect(restored.reasoningEffort).toBe('high');expect(restored.tools).toEqual([actualTool])
    expect(Object.keys(restored.tools![0]!.parameters!.properties!)).toEqual(['b','a'])
    for(const key of ['stop','maxTokens','toolHistory']) expect(Object.hasOwn(restored,key)).toBe(false)
    const incorrect=restoreRequestControls({loggedHeader:f.session.requestHeader(),loggedToolHistory:f.session.toolHistory()},null)
    expect(incorrect.reasoningEffort).toBe('none');expect(incorrect.stop).toEqual(['later'])
    expect(Object.keys(incorrect.tools![0]!.parameters!.properties!)).toEqual(['a','b'])
    expect(source.before.measurement.activityId).toBeLessThan(source.before.adoptionActivityId)
    expect(source.decisionActivityId).toBeLessThan(source.before.measurement.activityId)
    expect(source.before.measurement.basisActivityId).toBeGreaterThanOrEqual(source.decisionActivityId)
    expect(source.before.adoptionActivityId).toBeLessThan(source.measurement.dependsOnActivityId)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('retains permanent exhaustion and old settlement facts while a last-after resets only current quality groups',()=>{
    const f=fixture(),old=f.finish(f.fore()),input=f.input()
    const exhausted=acceptPrecheck(f.db,{...input,context:{...input.context,inputTokens:896000}}).acceptance.contextMeasurementActivityId
    const oldFacts=f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    const after=f.installAfter(),quality=transaction(f.db,false,()=>readCurrentQuality(f.db))
    expect(quality.current).toMatchObject({activityId:after.activityId,inputTokens:60,kind:'after'});expect(quality.firstExhaustion!.activityId).toBe(exhausted)
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual([])
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_settlements').get()!.n).toBe(oldFacts)
    expect(f.db.prepare('SELECT 1 FROM foreground_requests WHERE endActivityId=?').get(old.endActivityId)).toBeDefined()
  })

  it('does not discard a new period when old promised adoption, final receipt or completion sources are missing',()=>{
    for(const broken of ['adoption','before','receipt','completion','decision','authorization'] as const) {
      const f=fixture(),after=f.installAfter();f.fore()
      const groups=f.db.prepare('SELECT * FROM quality_usage_totals').all(),source=transaction(f.db,false,()=>readApplicationAfterReference(f.db,after.activityId))
      f.db.exec('PRAGMA foreign_keys=OFF')
      if(broken==='adoption') f.db.prepare('DELETE FROM activities WHERE activityId=?').run(source.before.adoptionActivityId)
      else if(broken==='before') f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(source.before.measurement.activityId)
      else if(broken==='receipt') f.db.prepare('DELETE FROM replacement_receipts WHERE activityId=?').run(after.receiptActivityId)
      else if(broken==='authorization') f.db.prepare('DELETE FROM authorized_applications WHERE decisionActivityId=?').run(source.decisionActivityId)
      else if(broken==='decision') f.db.prepare('DELETE FROM decisions WHERE activityId=?').run(source.decisionActivityId)
      else f.db.prepare('DELETE FROM compression_completions WHERE afterMeasurementActivityId=?').run(after.activityId)
      let failure:unknown
      try {transaction(f.db,true,()=>adoptAfterQualityBaseline(f.db,after.activityId))} catch(cause:unknown) {failure=cause}
      expect(failure).toBeInstanceOf(Error);expect((failure as Error).name).toBe('Error')
      expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual(groups)
    }
  })

  it('rejects late accepted old-basis m even when its actual identity is after d',()=>{
    const f=fixture(),after=f.installAfter(),source=transaction(f.db,false,()=>readApplicationAfterReference(f.db,after.activityId)),before=source.before.measurement.activityId
    expect(before).toBeGreaterThan(source.decisionActivityId)
    // FK-off replacement is a deliberate damaged-source counterpart. This is not a legal
    // adoption API: the real before-source DDL already rejects this old-basis relationship.
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(before)
    f.db.prepare("INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId) VALUES (?,'context',?,?,100,?,?)")
      .run(before,f.firstInput.context.dependsOnActivityId,f.firstInput.context.basisActivityId,f.initial.foregroundHistoryMeasurementActivityId,f.initial.contextMeasurementActivityId)
    expect(()=>transaction(f.db,false,()=>readAdoptedBeforeSource(f.db,source.decisionActivityId))).toThrow('d<m<a/source basis')
  })

  it('keeps quality and normal source proof scalar while explicit reconstruction alone expands a large before delta',()=>{
    const f=fixture(),delta=controlOverrides({tools:[{name:'large',description:'x'.repeat(70000),parameters:{type:'object'}}]}),after=f.installAfter(delta)
    const queries:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const source=transaction(f.db,false,()=>readApplicationAfterReference(f.db,after.activityId))
    expect(Object.hasOwn(source.before,'controlOverrides')).toBe(false)
    expect(transaction(f.db,false,()=>readBeforeReference(f.db,source.decisionActivityId))).toEqual(source.before)
    expect(transaction(f.db,false,()=>readHistoricalReceiptAfter(f.db,source.decisionActivityId,after.receiptActivityId))).toBe(after.activityId)
    expect(transaction(f.db,false,()=>validateApplicationSource(f.db,source.decisionActivityId,blockNumber(1)))).toBe('raw')
    expect(queries.join('\n')).not.toMatch(/SELECT controlOverridesJson|reading\.\*|payloadJson/)
    expect(queries.filter(sql=>sql.includes('controlOverridesJson')).every(sql=>sql.includes('controlOverridesJson IS NULL'))).toBe(true)
    queries.length=0
    const expanded=transaction(f.db,false,()=>readAdoptedBeforeSource(f.db,source.decisionActivityId))!
    expect(expanded.controlOverrides).toBe(delta);expect(delta!.length).toBeGreaterThan(65536)
    expect(queries.filter(sql=>sql.startsWith('SELECT controlOverridesJson'))).toHaveLength(1)
  })

  it('uses indexed explicit source lookups, with no current price, sample scan or full-history replay',()=>{
    const f=fixture(),after=f.installAfter(),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    const source=transaction(f.db,false,()=>readApplicationAfterReference(f.db,after.activityId))
    expect(transaction(f.db,false,()=>readAdoptedBeforeSource(f.db,source.decisionActivityId))).toEqual({...source.before,controlOverrides:null})
    expect(queries.some(sql=>/price_|block_measurements|FROM block_sources|payloadJson|quality_usage_totals/.test(sql))).toBe(false)
    const selected=queries.find(sql=>sql.includes('FROM local_measurements AS reading')&&sql.includes('compression_completions AS completion'))!
    const plan=prepare('EXPLAIN QUERY PLAN '+selected).all(after.activityId).map(row=>row.detail).join('\n')
    expect(plan).toMatch(/SEARCH reading USING INTEGER PRIMARY KEY \(rowid=\?\)/)
    expect(plan).toMatch(/SEARCH completion USING INTEGER PRIMARY KEY \(rowid=\?\)/)
    expect(plan).not.toContain('SCAN')
    expect(()=>readAdoptedBeforeSource(f.db,source.decisionActivityId)).toThrow('consistent transaction')
    expect(()=>readHistoricalReceiptAfter(f.db,source.decisionActivityId,after.receiptActivityId)).toThrow('consistent transaction')
    expect(()=>transaction(f.db,false,()=>readHistoricalReceiptAfter(f.db,source.decisionActivityId,activityId(999999)))).toThrow('selected permanent receipt')
    expect(()=>transaction(f.db,false,()=>readApplicationAfterReference(f.db,activityId(999999)))).toThrow('does not exist')
  })
})
