import { describe, expect, it } from 'vitest'
import { formatEconomicAmount, formatSummaryCostRatio } from '../src/ui/host-economics.js'

describe('accepted SQL amount formatting',()=>{
  it('separates known zero, unknown subtotal, omission proof and not-applicable',()=>{
    expect(formatEconomicAmount({status:'known',amount:0,knownSubtotal:0})).toBe('0')
    expect(formatEconomicAmount({status:'unknown',amount:null,knownSubtotal:-3})).toBe('未知（已知小计 -3）')
    expect(formatEconomicAmount({status:'omitted-positive',amount:null,knownSubtotal:5})).toContain('已证非负可略')
    expect(formatEconomicAmount({status:'not-applicable',amount:null,knownSubtotal:0})).toBe('不适用')
    expect(formatEconomicAmount({status:'approximate',amount:2,knownSubtotal:2})).toContain('生产近似')
  })
  it('shows the accepted local ratio without current prices or Native estimates',()=>{
    expect(formatSummaryCostRatio({status:'known',value:0})).toBe('0.0%')
    expect(formatSummaryCostRatio({status:'known',value:0.125})).toBe('12.5%')
    expect(formatSummaryCostRatio({status:'unknown',value:null})).toBe('未知')
    expect(formatSummaryCostRatio({status:'not-applicable',value:null})).toBe('不适用')
  })
  it('fails corrupt status/value combinations rather than displaying an unknown fallback',()=>{
    expect(()=>formatEconomicAmount({status:'known',amount:null,knownSubtotal:0})).toThrow()
    expect(()=>formatEconomicAmount({status:'unknown',amount:0,knownSubtotal:0})).toThrow()
    expect(()=>formatSummaryCostRatio({status:'known',value:null})).toThrow()
  })
})
