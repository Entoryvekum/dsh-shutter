import { afterEach,describe,expect,it,vi } from 'vitest'
import { createSystemMessage,ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { acceptContextSource,acceptHistorySource,prepareHistorySource } from '../../src/storage/accounting/context-source.js'
import { acceptPrecheck, preparePrecheck } from '../../src/storage/maintenance/precheck.js'
import { readCurrentQuality } from '../../src/storage/accounting/quality-period.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import type { HistorySource } from '../../src/storage/accounting/context-types.js'
import { accountingFixture } from './accounting-fixture.js'
import { controlOverrides } from './control-overrides-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function counts(f:ReturnType<typeof fixture>) {return ['activities','foreground_history_measurements','local_measurements','economic_intervals','block_expiries'].map(table=>f.db.prepare('SELECT COUNT(*) n FROM '+table).get()!.n)}

describe('one context/history source acceptance shared by precheck and before',()=>{
  it('fixes exact controls/history before IO and rejects malformed or competing sources',()=>{
    const f=fixture(),source=f.input(),original={context:{...source.context,inputTokens:111,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:source.history},fixed=preparePrecheck({ ...original, blocks: [] })
    original.context.inputTokens=999
    expect(fixed.context.inputTokens).toBe(111)
    expect(()=>preparePrecheck({...fixed,extra:1} as typeof fixed)).toThrow('exact')
    expect(()=>preparePrecheck({...fixed,context:{...fixed.context,controlOverrides:{reasoningEffort:'high'}}} as unknown as typeof fixed)).toThrow('current JSON text')
    expect(()=>prepareHistorySource({measurementActivityId:f.initial.foregroundHistoryMeasurementActivityId,dependsOnActivityId:source.context.dependsOnActivityId,reading:{}} as unknown as HistorySource)).toThrow('exactly one')
    expect(()=>prepareHistorySource(null as unknown as HistorySource)).toThrow('exactly one')
    expect(()=>acceptContextSource(f.db,fixed)).toThrow('enclosing transaction')
  })

  it('accepts source facts atomically with its owner, reuses the same ordinary m in precheck, and changes no sample/expiry/volume',()=>{
    const f=fixture(),source=f.input(),input=preparePrecheck({blocks:[],context:{...source.context,inputTokens:111,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:source.history})
    const before=counts(f),stats=f.db.prepare('SELECT * FROM session_statistics').get(),volume=f.db.prepare('SELECT * FROM preparation_volume').get(),failure=new Error('owner transaction rejected')
    expect(()=>transaction(f.db,true,()=>{const accepted=acceptContextSource(f.db,input);expect(accepted.rawEnd).toBe(f.session.seq);throw failure})).toThrow(failure)
    expect(counts(f)).toEqual(before)
    const statements:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{statements.push(sql);return prepare(sql)})
    const accepted=transaction(f.db,true,()=>acceptContextSource(f.db,input)),after=counts(f)
    expect(after[0]).toBe((before[0] as bigint)+1n);expect(after[2]).toBe((before[2] as bigint)+1n)
    expect(accepted).toMatchObject({foregroundHistoryMeasurementActivityId:f.initial.foregroundHistoryMeasurementActivityId,historyTokens:5000})
    expect(transaction(f.db,true,()=>acceptContextSource(f.db,input))).toEqual(accepted);expect(counts(f)).toEqual(after)
    const precheck=acceptPrecheck(f.db,{...input,blocks:[]}).acceptance
    expect(precheck.contextMeasurementActivityId).toBe(accepted.contextMeasurementActivityId);expect(counts(f)).toEqual(after)
    expect(f.db.prepare('SELECT * FROM session_statistics').get()).toEqual(stats);expect(f.db.prepare('SELECT * FROM preparation_volume').get()).toEqual(volume)
    expect(statements.some(sql=>/INSERT INTO (block_measurements|block_expiries|economic_intervals)|UPDATE blocks/.test(sql))).toBe(false)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('requires a real covering history source and rolls back a failed source group before accepting a new actual clock',()=>{
    const f=fixture(),event=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('new original content')},{surfaceOp:'append'});f.ordinary(event)
    const source=f.input(),before=counts(f)
    expect(()=>transaction(f.db,true,()=>acceptContextSource(f.db,preparePrecheck({blocks:[],context:source.context,history:source.history})))).toThrow('newer original content')
    expect(counts(f)).toEqual(before)
    const prepared=prepareHistorySource({dependsOnActivityId:source.context.dependsOnActivityId,reading:{tokens:5100,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(event.seq+1),anchorOffset:0}})
    const accepted=transaction(f.db,true,()=>acceptContextSource(f.db,preparePrecheck({blocks:[],context:source.context,history:prepared})))
    expect(accepted.foregroundHistoryMeasurementActivityId).toBeGreaterThan(source.context.dependsOnActivityId)
    expect(accepted.contextMeasurementActivityId).toBeGreaterThan(accepted.foregroundHistoryMeasurementActivityId)
    expect(accepted.historyTokens).toBe(5100)
    expect(()=>transaction(f.db,true,()=>acceptHistorySource(f.db,prepared,rawCut(0)))).toThrow('escapes')
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM activities WHERE activityId=?').run(accepted.foregroundHistoryMeasurementActivityId)
    expect(()=>transaction(f.db,true,()=>acceptHistorySource(f.db,{measurementActivityId:accepted.foregroundHistoryMeasurementActivityId},accepted.rawEnd))).toThrow('invalid actual source')
  })

  it('keeps late old-context acceptance in its actual original period across the new after reset helper',()=>{
    const f=fixture(),old=preparePrecheck({blocks:[],context:{...f.firstInput.context,inputTokens:123,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})},history:f.firstInput.history}),after=f.installAfter()
    const before=transaction(f.db,false,()=>readCurrentQuality(f.db)),accepted=transaction(f.db,true,()=>acceptContextSource(f.db,old))
    expect(accepted.contextMeasurementActivityId).toBeGreaterThan(after.activityId)
    expect(f.db.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(accepted.contextMeasurementActivityId)!.baselineMeasurementActivityId).toBe(BigInt(f.initial.contextMeasurementActivityId))
    expect(transaction(f.db,false,()=>readCurrentQuality(f.db))).toEqual(before)
  })
})
