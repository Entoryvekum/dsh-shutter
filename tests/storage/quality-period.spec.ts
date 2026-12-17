import { acceptLocalCallEntry,acceptProviderCallEntry } from '../../src/storage/accounting/call-entries.js'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { AssistantStreamAccumulator,ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { controlOverrides } from './control-overrides-fixture.js'
import { acceptPrecheck } from '../../src/storage/maintenance/precheck.js'
import { readCurrentQualityBaseline,readForegroundCallBaseline,readInputQualityBaseline } from '../../src/storage/accounting/quality-period.js'
import { readCallAccountingSource } from '../../src/storage/accounting/call-accounting-source.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { activityId } from '../../src/storage/primitives.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture() {const f=accountingFixture();fixtures.push(f);return f}

describe('one actual quality-period source and conversion contract',()=>{
  it('resolves only the original unknown group with a new priced local fact in the same transaction',()=>{
    const f=fixture(),call=f.fore(),source=f.finish(call)
    if(source.quality===null||source.originalPrice===null) throw new Error('Expected linked foreground')
    expect(readForegroundCallBaseline(f.db,call.startActivityId).activityId).toBe(f.initial.contextMeasurementActivityId)
    const original=f.db.prepare('SELECT priceActivityId,tierOrdinal,unresolvedCalls FROM quality_usage_totals').get()!
    expect(original).toEqual({priceActivityId:BigInt(call.originalPriceActivityId),tierOrdinal:null,unresolvedCalls:1n})
    acceptLocalCallEntry(f.db,{dependsOnActivityId:source.endActivityId,inputTokens:100,cacheRead:0,cacheWrite:100,reasoningTokens:2,visibleOutputTokens:9})
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').all()).toEqual([{priceActivityId:BigInt(call.originalPriceActivityId),tierOrdinal:0n,uncachedInput:0n,cacheRead:0n,cacheWrite:100n,output:11n,unresolvedCalls:0n}])
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('uses a real no-pull end rather than failed/abandoned status to clear the original unresolved intent',()=>{
    const f=fixture(),first=f.fore();f.finish(first,'abandoned',true)
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    const second=f.fore();f.finish(second,'abandoned',false)
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    expect(f.db.prepare('SELECT COUNT(*) n FROM provider_measurements').get()!.n).toBe(0n)
  })

  it('keeps a late old context and old local result in their original period across a real typed after boundary',()=>{
    const f=fixture(),late={...f.firstInput,context:{...f.firstInput.context,controlOverrides:controlOverrides({reasoningEffort:ReasoningEffortId('high')}),inputTokens:200}},old=f.finish(f.fore()),after=f.installAfter()
    expect(readCurrentQualityBaseline(f.db)!.activityId).toBe(after.activityId)
    const current=f.fore(),before=f.db.prepare('SELECT * FROM quality_usage_totals').all()
    const accepted=acceptPrecheck(f.db,late).acceptance
    expect(accepted.contextMeasurementActivityId).toBeGreaterThan(after.activityId)
    expect(f.db.prepare('SELECT baselineMeasurementActivityId FROM local_measurements WHERE activityId=?').get(accepted.contextMeasurementActivityId)!.baselineMeasurementActivityId).toBe(BigInt(f.initial.contextMeasurementActivityId))
    expect(readInputQualityBaseline(f.db,late.context.basisActivityId)!.activityId).toBe(f.initial.contextMeasurementActivityId)
    expect(readCurrentQualityBaseline(f.db)!.activityId).toBe(after.activityId)
    if(old.quality===null||old.originalPrice===null) throw new Error('Expected old linked foreground')
    acceptLocalCallEntry(f.db,{dependsOnActivityId:old.endActivityId,inputTokens:100,cacheRead:0,cacheWrite:100,reasoningTokens:2,visibleOutputTokens:9})
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual(before)
    expect(readForegroundCallBaseline(f.db,current.startActivityId).activityId).toBe(after.activityId)
    expect(old.quality.positionActivityId).toBeLessThan(after.receiptActivityId)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const plan=f.db.prepare('EXPLAIN QUERY PLAN SELECT activityId FROM local_measurements WHERE baselineMeasurementActivityId=activityId AND activityId<? ORDER BY activityId DESC LIMIT 1').all(current.startActivityId).map(row=>row.detail).join('\n')
    expect(plan).toContain('SEARCH');expect(plan).toContain('local_measurements_baseline_acceptance')
  })

  it('does not charge a lost historical start to the new same-price group when its actual abandoned end arrives after the receipt',()=>{
    const f=fixture(),lost=f.fore()
    // This is a persisted lost intent with no live model/iterator in this fixture. SQL
    // openCalls is not an active-stream owner and does not make the typed after illegal.
    const after=f.installAfter(),fresh=f.fore(),before=f.db.prepare('SELECT * FROM quality_usage_totals').all()
    expect(lost.originalPriceActivityId).toBe(fresh.originalPriceActivityId)
    const old=f.finish(lost,'abandoned',true)
    if(old.quality===null||old.originalPrice===null) throw new Error('Expected old foreground source')
    expect(old.endActivityId).toBeGreaterThan(after.receiptActivityId)
    expect(old.quality.registeredBaselineActivityId).toBe(f.initial.contextMeasurementActivityId)
    acceptLocalCallEntry(f.db,{dependsOnActivityId:old.endActivityId,inputTokens:100,cacheRead:0,cacheWrite:100,reasoningTokens:2,visibleOutputTokens:9})
    expect(f.db.prepare('SELECT * FROM quality_usage_totals').all()).toEqual(before)
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('preserves incomplete and original unresolved evidence when only the provider has complete usage',()=>{
    const f=fixture(),source=f.finish(f.fore())
    if(source.quality===null||source.originalPrice===null) throw new Error('Expected linked foreground')
    acceptProviderCallEntry(f.db,{dependsOnActivityId:source.endActivityId,quantities:{uncachedInput:7,cacheRead:0,cacheWrite:0,output:5}})
    acceptLocalCallEntry(f.db,{dependsOnActivityId:source.endActivityId,inputTokens:100,cacheRead:0,cacheWrite:100,reasoningTokens:2,visibleOutputTokens:null})
    expect(f.db.prepare('SELECT unresolvedCalls FROM quality_usage_totals').get()!.unresolvedCalls).toBe(1n)
  })

  it('keeps complete unassociated provider quantities unknown-priced and unresolved without creating a call registration',()=>{
    const f=fixture(),header=f.session.append('request/header',{reason:'initial',header:{config:{provider:'p',model:'m'}}});f.ordinary(header)
    const stream=new AssistantStreamAccumulator();stream.push({time:1,chunk:{type:'usage',usage:{inputTokens:5,cacheReadTokens:7,cacheWriteTokens:3,outputTokens:11}}})
    const event=f.session.append('assistant/attempt',{turn:1,step:1,stream:[...stream.snapshot()]})
    const accepted=acceptRaw(f.db,{kind:'unassociated-settlement',event,requestHeader:header}).acceptance.raw
    const source=readCallAccountingSource(f.db,accepted.activityId)
    expect(source.kind).toBe('unassociated');expect(source.originalPrice).toBeNull();expect(source.cacheInput).toBeNull()
    if(source.quality===null) throw new Error('Expected foreground unassociated source')
    expect(f.db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements WHERE dependsOnActivityId=?').get(accepted.activityId)).toEqual({uncachedInput:5n,cacheRead:7n,cacheWrite:3n,output:11n})
    expect(f.db.prepare('SELECT priceActivityId,tierOrdinal,uncachedInput,cacheRead,cacheWrite,output,unresolvedCalls FROM quality_usage_totals').get()).toEqual({priceActivityId:null,tierOrdinal:null,uncachedInput:0n,cacheRead:0n,cacheWrite:0n,output:0n,unresolvedCalls:1n})
    expect(f.db.prepare('SELECT COUNT(*) n FROM foreground_requests').get()!.n).toBe(0n)
    expect(f.db.prepare('SELECT localIncompleteCalls,providerIncompleteCalls FROM call_accounting_counts').get()).toEqual({localIncompleteCalls:1n,providerIncompleteCalls:1n})
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('fails broken promised baseline sources instead of creating or moving a current period',()=>{
    const f=fixture(),call=f.fore(),source=f.finish(call)
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM local_measurements WHERE activityId=?').run(f.initial.contextMeasurementActivityId)
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>readCallAccountingSource(f.db,source.endActivityId)).toThrow('promised adopted quality baseline')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
  })

  it('does not update or repair an original unresolved group with a corrupted route',()=>{
    const f=fixture();f.finish(f.fore())
    f.db.prepare("INSERT INTO routes(provider,model) VALUES ('other','m')").run()
    f.db.exec('PRAGMA foreign_keys=OFF;UPDATE quality_usage_totals SET routeId=2;PRAGMA foreign_keys=ON')
    const before=f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n
    expect(()=>f.fore()).toThrow('Original unresolved quality group changed its route')
    expect(f.db.prepare('SELECT COUNT(*) n FROM activities').get()!.n).toBe(before)
    expect(f.db.prepare('SELECT routeId,unresolvedCalls FROM quality_usage_totals').get()).toEqual({routeId:2n,unresolvedCalls:1n})
  })

  it('requires the actual receipt behind an after completion rather than trusting an orphan completion name',()=>{
    const f=fixture(),after=f.installAfter()
    f.db.exec('PRAGMA foreign_keys=OFF');f.db.prepare('DELETE FROM replacement_receipts WHERE activityId=?').run(after.receiptActivityId)
    expect(()=>readCurrentQualityBaseline(f.db)).toThrow('actual complete receipt source')
  })

  it('reads only narrow baseline/call scalars even when adopted controls contain a large tools dictionary',()=>{
    const f=fixture(),input=f.input()
    acceptPrecheck(f.db,{...input,context:{...input.context,controlOverrides:controlOverrides({tools:[{name:'large',description:'x'.repeat(65536),parameters:{type:'object'}}]})}})
    expect(Number(f.db.prepare('SELECT max(length(controlOverridesJson)) n FROM local_measurements').get()!.n)).toBeGreaterThan(65536)
    const statements:string[]=[],prepare=f.db.prepare.bind(f.db)
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{statements.push(sql);return prepare(sql)})
    const source=f.finish(f.fore())
    expect(readCallAccountingSource(f.db,source.endActivityId).originalPrice).not.toBeNull()
    expect(readCurrentQualityBaseline(f.db)!.activityId).toBe(f.initial.contextMeasurementActivityId)
    const reads=statements.filter(sql=>sql.includes('SELECT'))
    expect(reads.some(sql=>sql.includes('FROM local_measurements AS reading'))).toBe(true)
    expect(reads.join('\n')).not.toMatch(/reading\.\*|controlOverridesJson|payloadJson|streamOutcomeJson|maintenance_input_parts/)
  })
})
