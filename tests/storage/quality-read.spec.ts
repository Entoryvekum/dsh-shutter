import { afterEach,describe,expect,it,vi } from 'vitest'
import { createSystemMessage,ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { captureContext } from '../../src/storage/reads/reads.js'
import { rawCut, rawSeq } from '../../src/storage/primitives.js'
import { createRequestControlOverrides } from '../../src/call/request-controls.js'
import { readMeasurementCorrection } from '../../src/storage/accounting/quality-period.js'
import type { RequestControlOverrides } from '../../src/call/request-controls.js'
import { controlOverrides } from './control-overrides-fixture.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}
function view(f:ReturnType<typeof fixture>) {
  const cut=Number(f.db.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()!.seq)+1
  return captureContext(f.db,{rawEnd:rawCut(cut),blockNumbers:[]})
}
function fresh(f:ReturnType<typeof fixture>,inputTokens:number,tokens=6000,controls:RequestControlOverrides=null) {
  const event=f.session.append('system/message',{turn:1,step:1,message:createSystemMessage('next source')},{surfaceOp:'append'});f.ordinary(event)
  const source=f.input()
  return acceptPrecheck(f.db,{...source,context:{...source.context,inputTokens,controlOverrides:controls},history:{dependsOnActivityId:source.context.dependsOnActivityId,reading:{tokens,anchorStartSeq:rawSeq(0),conversionBoundarySeq:rawCut(event.seq+1),anchorOffset:0}}}).acceptance
}

function correctedControls(tokenCorrection:number):RequestControlOverrides {
  const toolHistory={tools:[],updates:[]}
  return createRequestControlOverrides({request:{provider:'p',model:'m',toolHistory},
    loggedHeader:{config:{provider:'p',model:'m'}},loggedToolHistory:toolHistory,tokenCorrection})
}

describe('consistent narrow quality source capture',()=>{
  it('returns the first actual ordinary quality context and its real self-baseline references',()=>{
    const f=fixture(),quality=view(f).quality
    expect(quality.current).toEqual(quality.baseline)
    expect(quality.current).toMatchObject({activityId:f.initial.contextMeasurementActivityId,kind:'context',inputTokens:100,
      dependsOnActivityId:f.firstInput.context.dependsOnActivityId,basisActivityId:f.firstInput.context.basisActivityId,foregroundHistoryMeasurementActivityId:f.initial.foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId:f.initial.contextMeasurementActivityId})
    expect(quality.firstExhaustion).toBeNull()
    expect(Object.hasOwn(quality.current!,'tokenCorrection')).toBe(false)
  })

  it('keeps a real typed after baseline/current source when an old ordinary context is accepted late',()=>{
    const f=fixture(),after=f.installAfter(),before=view(f).quality
    expect(before.current).toMatchObject({activityId:after.activityId,kind:'after',dependsOnActivityId:after.receiptActivityId,baselineMeasurementActivityId:after.activityId})
    const late=acceptPrecheck(f.db,{...f.firstInput,context:{...f.firstInput.context,inputTokens:101,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')})}}).acceptance
    expect(late.contextMeasurementActivityId).toBeGreaterThan(after.activityId)
    expect(view(f).quality).toEqual(before)
  })

  it('returns the indexed first exhaustion forever after a later actual adopted context falls below it',()=>{
    const f=fixture(),first=fresh(f,896000),high=view(f).quality
    expect(high.current).toMatchObject({activityId:first.contextMeasurementActivityId,inputTokens:896000})
    expect(high.firstExhaustion).toEqual(high.current)
    const lower=fresh(f,100,6010),low=view(f).quality
    expect(low.current).toMatchObject({activityId:lower.contextMeasurementActivityId,inputTokens:100})
    expect(low.firstExhaustion).toEqual(high.firstExhaustion)
    const plan=f.db.prepare('EXPLAIN QUERY PLAN SELECT firstExhaustionMeasurementActivityId AS activityId FROM quality_measurement_references').all().map(row=>String(row.detail)).join('\n')
    expect(plan).toContain('quality_measurement_references')
  })

  it('adopts the corrected endpoint transactionally while retaining raw quantities and irreversible first reference',()=>{
    const f=fixture()
    fresh(f,1000000,6000,correctedControls(0.5))
    expect(view(f).quality.firstExhaustion).toBeNull()
    const first=fresh(f,448000,6001,correctedControls(2))
    expect(view(f).quality.firstExhaustion).toMatchObject({activityId:first.contextMeasurementActivityId,inputTokens:448000,tokenCorrection:2})
    fresh(f,1000000,6002,correctedControls(0.1))
    expect(view(f).quality.firstExhaustion!.activityId).toBe(first.contextMeasurementActivityId)
    expect(f.db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(first.contextMeasurementActivityId)!.inputTokens).toBe(448000n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM quality_measurement_references').get()!.n).toBe(1n)
  })

  it('inherits after correction from its adopted before rather than the latest ordinary reading',()=>{
    const f=fixture(),after=f.installAfter(correctedControls(3))
    expect(readMeasurementCorrection(f.db,after.activityId)).toBe(3)
    expect(view(f).quality.current).toMatchObject({activityId:after.activityId,inputTokens:60,tokenCorrection:3})
    fresh(f,100,6000,correctedControls(0.5))
    expect(view(f).quality.current!.tokenCorrection).toBe(0.5)
    expect(view(f).quality.baseline!.tokenCorrection).toBe(3)
  })

  it('fails a missing or false exhaustion projection without silently rebuilding during reads',()=>{
    const f=fixture(),first=fresh(f,448000,6000,correctedControls(2))
    f.db.exec('DELETE FROM quality_measurement_references')
    expect(()=>view(f)).toThrow('contradicts its baseline/first exhaustion fact')
    expect(f.db.prepare('SELECT 1 FROM quality_measurement_references').get()).toBeUndefined()
    f.db.prepare('INSERT INTO quality_measurement_references VALUES (?)').run(f.initial.contextMeasurementActivityId)
    expect(()=>view(f)).toThrow('contradicts its baseline/first exhaustion fact')
    expect(f.db.prepare('SELECT inputTokens FROM local_measurements WHERE activityId=?').get(first.contextMeasurementActivityId)!.inputTokens).toBe(448000n)
  })

  it('never fetches large control/body columns and fails broken promised quality parent sources',()=>{
    const f=fixture(),controls=controlOverrides({tools:[{name:'large',description:'x'.repeat(65536),parameters:{type:'object',properties:{}}}]})
    const current=fresh(f,100,6000,controls),sql:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(value=>{sql.push(value);return prepare(value)})
    expect(view(f).quality.current!.activityId).toBe(current.contextMeasurementActivityId)
    expect(sql.some(value=>value.includes('controlOverridesJson')||value.includes('payloadJson')||value.includes('SELECT reading.*'))).toBe(false)
    f.db.exec('PRAGMA foreign_keys=OFF');prepare('DELETE FROM activities WHERE activityId=?').run(current.contextMeasurementActivityId)
    expect(()=>view(f)).toThrow('Adopted quality reading lost its actual source')
  })
})
