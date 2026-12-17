import { describe, expect, it, vi } from 'vitest'
import { selectPriceTier, validatePriceRuleInput } from '../../src/storage/accounting/price-rule.js'
import type { PriceRuleInput } from '../../src/storage/accounting/economic-model.js'

function rule():PriceRuleInput {
  return {fixedCost:0.01,tiers:[
    {tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.1,missPrice:0.2,outputPrice:0.3},
    {tierOrdinal:1,lowerBoundTokens:100,hitPrice:0.02,missPrice:0.04,outputPrice:0.05},
    {tierOrdinal:2,lowerBoundTokens:1000,hitPrice:0.3,missPrice:0.4,outputPrice:0.5},
  ]}
}
describe('single pure per-token original price rule contract',()=>{
  it('selects the entire request tier at exact lower bounds without imposing cross-tier monotonic prices',()=>{
    const value=rule()
    expect(()=>validatePriceRuleInput(value)).not.toThrow()
    expect([0,99,100,999,1000,Number.MAX_SAFE_INTEGER].map(tokens=>selectPriceTier(value,tokens).tierOrdinal)).toEqual([0,0,1,1,2,2])
    expect(selectPriceTier(value,100).missPrice).toBe(0.04)
    expect(value.fixedCost).toBe(0.01)
  })
  it('returns a detached immutable tier and validates adopted metadata only outside the rule policy',()=>{
    const value=rule(),selected=selectPriceTier({...value,activityId:1,routeId:1} as PriceRuleInput,100)
    expect(selected).toEqual(value.tiers[1]);expect(selected).not.toBe(value.tiers[1]);expect(Object.isFrozen(selected)).toBe(true)
    ;(value.tiers[1]! as {hitPrice:number}).hitPrice=0
    expect(selected.hitPrice).toBe(0.02)
  })
  it('rejects absent/malformed/dense-invalid fields and never executes accessors or proxy traps',()=>{
    const get=vi.fn(),trap=vi.fn()
    const samples:unknown[]=[null,[],{}, {fixedCost:0,tiers:[]},{fixedCost:0,tiers:[,rule().tiers[0]]},
      {fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0,missPrice:0}]},
      {get fixedCost(){get();return 0},tiers:rule().tiers},new Proxy(rule(),{ownKeys(){trap();return []}})]
    for(const sample of samples) expect(()=>validatePriceRuleInput(sample as PriceRuleInput)).toThrow(TypeError)
    expect(get).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled()
  })
  it('rejects nonzero first thresholds, missing ordinals and non-increasing lower bounds',()=>{
    for(const [key,value] of [['lowerBoundTokens',1],['tierOrdinal',1]] as const) {
      const bad=rule();(bad.tiers[0]! as unknown as Record<string,number>)[key]=value
      expect(()=>validatePriceRuleInput(bad)).toThrow()
    }
    const bad=rule();(bad.tiers[1]! as {lowerBoundTokens:number}).lowerBoundTokens=0
    expect(()=>validatePriceRuleInput(bad)).toThrow()
  })
  it('rejects unsafe/negative/fractional token positions and finite-price violations without defaults',()=>{
    for(const token of [-1,-0,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
      expect(()=>selectPriceTier(rule(),token)).toThrow()
      const bad=rule();(bad.tiers[2]! as {lowerBoundTokens:number}).lowerBoundTokens=token
      expect(()=>validatePriceRuleInput(bad)).toThrow()
    }
    for(const key of ['fixedCost','hitPrice','missPrice','outputPrice']) for(const value of [-1,-0,NaN,Infinity]) {
      const bad=rule()
      if(key==='fixedCost') (bad as {fixedCost:number}).fixedCost=value
      else (bad.tiers[0]! as unknown as Record<string,number>)[key]=value
      expect(()=>validatePriceRuleInput(bad)).toThrow()
    }
    const bad=rule();(bad.tiers[0]! as {missPrice:number}).missPrice=0
    expect(()=>validatePriceRuleInput(bad)).toThrow('below')
  })
})
