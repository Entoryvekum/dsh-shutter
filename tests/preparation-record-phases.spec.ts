import { expect, it } from 'vitest'
import { validatePreparationRecords } from '../src/maintenance/preparation-records.js'
import { summaryRecords } from './preparation-record-fixture.js'

const target = { number: 1, hash: 'EXAMPLE1', sources: [{ source: 1, kind: 'user_text' }] }

it('isolates scalar bodies and ignores metadata while canonicalizing the model response', () => {
  class Row {
    kind = 'reduced'
    block = 1
    entries = [{ source: '1.1', text: 12 }]
    extra = true
  }
  const result = validatePreparationRecords(
    [
      new Row(),
      { kind: 'minimal', block: 1, text: false },
      { kind: 'rating', block: 1, retentionLevel: 1 },
    ],
    [target],
    new Set(),
  )
  expect(result.blocks[0]).toMatchObject({ reduced: '12', minimal: 'false' })
  expect(result.blocks[0]!.audit[0]).not.toHaveProperty('extra')
})
it('does not decode accepted targets and keeps pending targets in original order', () => {
  const accepted = {
    block: 1,
    kind: 'reduced',
    get entries(): never {
      throw new Error('accepted body must not be decoded')
    },
  }
  const targets = [
    target,
    { ...target, number: 2, hash: 'EXAMPLE2' },
    { ...target, number: 3, hash: 'EXAMPLE3' },
  ]
  const rows = [accepted, ...summaryRecords(3, 'EXAMPLE3'), ...summaryRecords(2, 'EXAMPLE2')]
  const result = validatePreparationRecords(rows, targets, new Set([1]))
  expect(result.contents.map((block) => block.number)).toEqual([2, 3])
  expect(result.blocks.map((block) => block.number)).toEqual([2, 3])
  expect(result.issues).toEqual([])
  expect(result.diagnostics).not.toEqual([])
})
it('treats a broken internal source index as an invariant failure', () => {
  expect(() =>
    validatePreparationRecords(
      [],
      [{ ...target, sources: [{ source: 2, kind: 'tool_return' }] }],
      new Set(),
    ),
  ).toThrow('incomplete or unordered')
  expect(() => validatePreparationRecords([], [target, target], new Set())).toThrow('distinct')
})
