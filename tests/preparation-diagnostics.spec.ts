import { describe, expect, it } from 'vitest'
import { diagnosePreparationBatch } from '../src/maintenance/preparation-diagnostics.js'
import { validatePreparationRecords } from '../src/maintenance/preparation-records.js'
import { auditFixture } from './preparation-record-fixture.js'

const targets = [1, 2, 3].map(number => ({ number, hash: `EXAMPLE${number}`, sources: [
  {source:1,kind:'user_text'},
] }))
/** Test-only final text and per-unit records in the current format. */
function records(number: number, texts: readonly string[]) {
  const audit = auditFixture(number, `EXAMPLE${number}`)
  audit[0].entries = (texts.length?texts:['']).map((text,i)=>({source:number+'.'+(i+1),text}))
  return audit
}
const diagnose = (records: readonly unknown[]) => diagnosePreparationBatch(records, targets.slice(0, 2), [])

describe('ordered preparation diagnosis rules', () => {
  it('finds an entire shorter block repeated inside a larger block without source access or matching ids', () => {
    const common = ['a'.repeat(700), 'b'.repeat(400)]
    const a = records(1, ['Other material.', ...common]), b = records(2, common)
    const before = JSON.stringify([a, b]), result = diagnose([...a, ...b])
    expect(result.action).toBe('retry-batch')
    expect(result.diagnostics[0]).toMatchObject({ code: 'cross-block-repetition', action: 'retry-batch',
      message: expect.stringContaining('own source_units'), details: {
      blocks: [1, 2], repeatedCharacters: 1100, smallerCharacters: 1100, ratio: 1,
      matches: [{ entries: ['1.2', '2.1'] }, { entries: ['1.3', '2.2'] }],
    } })
    expect(JSON.stringify([a, b])).toBe(before)
  })
  it.each([
    { shared: 999, unique: 0, action: 'accept' },
    { shared: 1000, unique: 0, action: 'retry-batch' },
    { shared: 1799, unique: 201, action: 'accept' },
    { shared: 1800, unique: 200, action: 'retry-batch' },
  ])('uses both minimum size and inclusive 90% boundary: %j', ({ shared, unique, action }) => {
    const same = 's'.repeat(shared)
    expect(diagnose([...records(1, [same, 'a'.repeat(unique)]), ...records(2, [same, 'b'.repeat(unique)])]).action).toBe(action)
  })
  it('counts Unicode code points rather than UTF-16 units', () => {
    expect(diagnose([...records(1, ['🙂'.repeat(500)]), ...records(2, ['🙂'.repeat(500)])]).action).toBe('accept')
    expect(diagnose([...records(1, ['🙂'.repeat(1000)]), ...records(2, ['🙂'.repeat(1000)])]).action).toBe('retry-batch')
  })
  it('uses multiset matching so repeating a phrase in one block cannot inflate cross-block overlap', () => {
    const common = 'c'.repeat(1000)
    const result = diagnose([...records(1, [common, common]), ...records(2, [common, 'u'.repeat(1000)])])
    expect(result.action).toBe('accept')
  })
  it('resolves repeated reduced records within one reply before comparing blocks',()=>{
    const shared='s'.repeat(1000),a=records(1,[shared]),b=records(2,[shared])
    expect(diagnose([...a,...b,records(1,['distinct'])[0]]).action).toBe('accept')
    expect(diagnose([...a,...b,records(1,['distinct'])[0],a[0]]).action).toBe('retry-batch')
  })
  it('diagnoses severe overlap before required-data repair even when neither block is complete', () => {
    const a = records(1, ['s'.repeat(1000)]), b = records(2, ['s'.repeat(1000)])
    const result = diagnose([a[0], b[0]])
    expect(result.blocks).toEqual([])
    expect(result.action).toBe('retry-batch')
    expect(result.diagnostics.some(issue => issue.action === 'supplement')).toBe(false)
  })
  it('does not compare earlier text when the same reply ends with a damaged replacement', () => {
    const same = 's'.repeat(1000), a = records(1, [same]), b = records(2, [same])
    const corrupt = { kind: 'reduced', block: 2, entries: [{ source: '2.1', text: undefined }] }
    const result = diagnose([...a, ...b, corrupt])
    expect(result.action).toBe('supplement')
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'required-data', source: '2.1' }))
  })
  it('includes previously accepted blocks in batch diagnosis', () => {
    const same = 's'.repeat(1000), a = records(1, [same])
    const accepted = validatePreparationRecords(a, targets.slice(0, 1), new Set()).blocks
    const result = diagnosePreparationBatch(records(2, [same]), targets.slice(0, 2), accepted)
    expect(result.action).toBe('retry-batch')
  })
  it('retains missing-data repair and monitoring as separate actions', () => {
    const a = records(1, ['Different first text.']), b = records(2, ['Different second text.'])
    a[0].entries[0] = { source:'9.1', text: 'Different first text.' }
    const repair = diagnose([...a, ...b.filter(record => record.kind !== 'minimal')])
    expect(repair.action).toBe('supplement')
    expect(repair.diagnostics.some(issue => issue.action === 'monitor')).toBe(true)
    const complete = diagnose([...a, ...b])
    expect(complete.action).toBe('accept')
    expect(complete.diagnostics.every(issue => issue.action === 'monitor')).toBe(true)
  })
  it('accepts empty content and a single block without overlap findings', () => {
    expect(diagnose([...records(1, []), ...records(2, [])]).action).toBe('accept')
    expect(diagnosePreparationBatch(records(1, ['s'.repeat(2000), 's'.repeat(2000)]), targets.slice(0, 1), []).action).toBe('accept')
  })
})

it('compares the original partial text with later blocks even if the model rewrites it', () => {
  const shared = 'a'.repeat(1000)
  const first = diagnose([records(1, [shared])[0]])
  const repair = diagnosePreparationBatch(
    [...records(1, ['rewrite']), ...records(2, [shared])],
    targets.slice(0, 2), [], first.recovered,
  )
  expect(repair.action).toBe('retry-batch')
  expect(repair.diagnostics[0]?.code).toBe('cross-block-repetition')
  const fresh = diagnose([...records(1, ['fresh']), ...records(2, [shared])])
  expect(fresh.action).toBe('accept')
  expect(fresh.blocks[0]?.reduced).toBe('fresh')
})
