import { expect, expectTypeOf, it } from 'vitest'
import { ContextMeter } from '../src/index.js'
import type {
  MeterBlockSelection, MeterInspectionInput, MeterComparison, MeterInspection, MeterTokenRange,
  MeterBlockCoverage, MeterInspectedInput, MeterComparedInputs, MeterInspectionResult,
} from '../src/index.js'

it('exposes the actual inspection method and its complete typed DTO graph at the package root', () => {
  expect(ContextMeter.prototype.inspect).toBeTypeOf('function')
  expectTypeOf<Parameters<ContextMeter['inspect']>[0]>().toEqualTypeOf<MeterInspection>()
  expectTypeOf<Awaited<ReturnType<ContextMeter['inspect']>>>().toEqualTypeOf<MeterInspectionResult>()
  expectTypeOf<MeterInspection['inputs'][number]>().toEqualTypeOf<MeterInspectionInput>()
  expectTypeOf<MeterInspection['comparisons'][number]>().toEqualTypeOf<MeterComparison>()
  expectTypeOf<MeterInspectionInput['blocks'][number]>().toEqualTypeOf<MeterBlockSelection>()
  expectTypeOf<MeterInspectionResult['inputs'][number]>().toEqualTypeOf<MeterInspectedInput>()
  expectTypeOf<MeterInspectionResult['comparisons'][number]>().toEqualTypeOf<MeterComparedInputs>()
  expectTypeOf<MeterInspectedInput['blocks'][number]>().toEqualTypeOf<MeterBlockCoverage>()
  expectTypeOf<MeterBlockCoverage['ranges'][number]>().toEqualTypeOf<MeterTokenRange>()
})
