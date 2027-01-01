import { describe,expect,it } from 'vitest'
import { DEFAULT_ROLLOVER_TOLERANCE,RolloverToleranceSchema } from '../src/maintenance/preparation-schedule.js'

/** Current installation policy only; volume/economic admission is tested through sole SQL/pure sources. */
describe('maintenance tolerance configuration',()=>{
  it('accepts only a finite nonnegative upper margin and defaults to ten percent',()=>{
    expect(RolloverToleranceSchema.parse(DEFAULT_ROLLOVER_TOLERANCE)).toEqual({upper:0.1})
    expect(RolloverToleranceSchema.parse({upper:2})).toEqual({upper:2})
    expect(RolloverToleranceSchema.parse({upper:0})).toEqual({upper:0})
    for(const value of [{},{upper:-1},{upper:0,lower:0.1},{upper:Infinity},{upper:0,obsolete:true}])expect(()=>RolloverToleranceSchema.parse(value)).toThrow()
  })
})
