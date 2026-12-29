import { describe, expect, it } from 'vitest'
import { formatBill, formatEconomicAmount, formatSummaryCostRatio } from '../src/ui/host-economics.js'
import { knownAmount, unknownAmount } from '../src/economics/amount.js'
import type { SummaryCostRatio } from '../src/storage/reads/overview.js'

function ratio(summaryCostRatio: SummaryCostRatio, summary = knownAmount(0), total = knownAmount(0)) {
  const foreground = knownAmount(total.knownSubtotal - summary.knownSubtotal)
  const decision = total.status === 'unknown' ? unknownAmount(0) : knownAmount(0)
  return formatSummaryCostRatio({
    summaryCostRatio,
    local: { total, purposes: { summary, foreground, decision },
      groups: [], modelRule: 'ideal-prefix-v1' },
  })
}

describe('accepted SQL amount formatting',()=>{
  it('separates known zero, unknown subtotal, omission proof and not-applicable',()=>{
    expect(formatEconomicAmount({status:'known',amount:0,knownSubtotal:0})).toBe('0')
    expect(formatEconomicAmount({status:'unknown',amount:null,knownSubtotal:-3})).toBe('未知（已知小计 -3）')
    expect(formatEconomicAmount({status:'omitted-positive',amount:null,knownSubtotal:5})).toContain('已证非负可略')
    expect(formatEconomicAmount({status:'not-applicable',amount:null,knownSubtotal:0})).toBe('不适用')
    expect(formatEconomicAmount({status:'approximate',amount:2,knownSubtotal:2})).toContain('生产近似')
  })
  it('shows the accepted local ratio without current prices or Native estimates',()=>{
    expect(ratio({status:'known',value:0}, knownAmount(0), knownAmount(1))).toBe('0.0%')
    expect(ratio({status:'known',value:0.125}, knownAmount(1), knownAmount(8))).toBe('12.5%')
    expect(ratio({status:'unknown',value:null}, knownAmount(0), unknownAmount(0))).toBe('未知')
    expect(ratio({status:'not-applicable',value:null})).toBe('不适用')
  })
  it('labels partial bills and divides only same-view known local costs',()=>{
    const missing = { status: 'unknown', value: null } as const
    expect(formatBill(unknownAmount(19))).toBe('19（不完整）')
    expect(formatBill(unknownAmount(0))).toBe('未知')
    expect(formatBill(knownAmount(0))).toBe('0')
    expect(ratio(missing,knownAmount(31),unknownAmount(100))).toBe('31.00%（按已知费用）')
    expect(ratio(missing,unknownAmount(2),unknownAmount(3))).toBe('66.67%（按已知费用）')
    expect(ratio(missing,knownAmount(0),unknownAmount(3))).toBe('0.00%（按已知费用）')
    expect(ratio(missing,unknownAmount(0),unknownAmount(0))).toBe('未知')
  })
  it('fails corrupt status/value combinations rather than displaying an unknown fallback',()=>{
    expect(()=>formatEconomicAmount({status:'known',amount:null,knownSubtotal:0})).toThrow()
    expect(()=>formatEconomicAmount({status:'unknown',amount:0,knownSubtotal:0})).toThrow()
    expect(()=>ratio({status:'known',value:null})).toThrow()
  })
})
