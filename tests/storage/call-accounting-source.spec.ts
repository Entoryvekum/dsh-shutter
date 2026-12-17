import { afterEach,describe,expect,it } from 'vitest'
import { readCallAccountingSource } from '../../src/storage/accounting/call-accounting-source.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}

describe('narrow actual call accounting source',()=>{
  it('keeps same-input invocations distinct, fixes original A→B→A prices and real end positions',()=>{
    const f=fixture(),first=f.finish(f.fore()),second=f.finish(f.fore(f.rule(0.2))),third=f.finish(f.fore())
    expect(first.originalPrice!.activityId).not.toBe(second.originalPrice!.activityId)
    expect(third.originalPrice!.activityId).not.toBe(first.originalPrice!.activityId)
    expect(first.kind).toBe('linked');expect(first.purpose).toBe('foreground')
    expect(readCallAccountingSource(f.db,first.endActivityId)).toEqual(first)
    expect(first.originalPrice!.tiers[0]!.hitPrice).toBe(0.1)
    expect(second.originalPrice!.tiers[0]!.hitPrice).toBe(0.2)
    expect(first.quality!.positionActivityId).toBe(first.endActivityId)
    expect(first.raw!.activityId).toBe(first.endActivityId)
  })

  it('keeps abandoned real termination separate from raw/H, and reads real summary/decision purposes',()=>{
    const f=fixture(),abandoned=f.finish(f.fore(),'abandoned'),after=f.installAfter()
    expect(abandoned.raw).toBeNull();expect(abandoned.quality!.positionActivityId).toBe(abandoned.endActivityId)
    expect(f.db.prepare('SELECT 1 FROM foreground_settlements WHERE eventActivityId=?').get(abandoned.endActivityId)).toBeUndefined()
    const summary=readCallAccountingSource(f.db,after.summaryEnd),decision=readCallAccountingSource(f.db,after.decisionEnd)
    expect(summary.purpose).toBe('summary');expect(summary.quality).toBeNull()
    expect(decision.purpose).toBe('decision');expect(decision.quality).toBeNull()
    if(summary.kind!=='linked'||decision.kind!=='linked') throw new Error('Expected linked maintenance')
    expect(summary.basisActivityId).toBeLessThan(summary.startActivityId)
    expect(decision.basisActivityId).toBeLessThan(decision.startActivityId)
  })

  it('fails a promised cache/price source instead of returning a cold or unknown replacement',()=>{
    const f=fixture(),call=f.fore(),source=f.finish(call)
    f.db.prepare('DELETE FROM call_cache_inputs WHERE callStartActivityId=?').run(call.startActivityId)
    expect(()=>readCallAccountingSource(f.db,source.endActivityId)).toThrow('promised pre-pull cache evidence')
    const g=fixture(),other=g.finish(g.fore())
    g.db.exec('PRAGMA foreign_keys=OFF');g.db.prepare('DELETE FROM price_adoptions WHERE activityId=?').run(other.originalPrice!.activityId)
    expect(()=>readCallAccountingSource(g.db,other.endActivityId)).toThrow('original price adoption')
  })
})
