import { describe, expect, it } from 'vitest'
import {
  inspectPreparationAudit,
  PreparationAuditSchema,
  validatePreparationRecords,
} from '../src/maintenance/preparation-records.js'
import { auditFixture } from './preparation-record-fixture.js'

const target = {
  number: 1,
  hash: 'EXAMPLE1',
  sources: [{ source: 1, texts: ['Original.'], hint: { source: 1, kind: 'user_text' as const } }],
}

describe('preparation record phase boundaries', () => {
  it('recovers structural class rows and scalar bodies without requiring plain JSON metadata', () => {
    class MinimalRow {
      readonly id = '1'
      readonly text = false
      ignored() { return 'not a model field' }
    }
    const audit = auditFixture(1, target.hash, 'kept', 'old minimal', 0)
    const row = new MinimalRow()
    const result = validatePreparationRecords(
      [audit[0], audit[1], row, audit[3]], [target], new Set(),
    )
    expect(result.issues).toEqual([])
    expect(result.blocks[0]).toMatchObject({
      number: 1, reduced: 'kept', minimal: 'false', rating: { retentionLevel: 0 },
    })
    expect(result.blocks[0]!.audit[2]).toEqual({
      type: 'minimal', id: 1, hash: 'EXAMPLE1', text: 'false',
    })
    expect(row.text).toBe(false)
    expect(result.diagnostics.map(issue => issue.message).slice(0, 2)).toEqual([
      'Identity metadata normalized from the frozen target',
      'Record type recovered from its content fields',
    ])
  })

  it('keeps emission, replay, source and assembly monitoring ordered without rejecting readable text', () => {
    const audit = auditFixture(1, target.hash)
    audit[0].entries = [{ id: '9.1', anchor: 'x'.repeat(33), text: 'retained text' }]
    audit[1].paragraphs = [['absent']]
    const canonical = PreparationAuditSchema.parse(audit)
    const result = inspectPreparationAudit(canonical, [1])
    expect(result.reduced).toBe('retained text')
    expect(result.issues.map(issue => issue.message)).toEqual([
      'Fragment/check emission order differs from the requested procedure',
      'Missing source check',
      'Anchor exceeds 32 characters',
      'Fragment has no matching source number',
      'Unknown or deleted fragment reference',
      'Unreferenced fragment appended in emission order',
    ])
  })

  it('does not decode an accepted target body while preserving target order for remaining work', () => {
    const accepted = {
      id: 1,
      hash: target.hash,
      get entries(): never { throw new Error('accepted body must not be decoded') },
    }
    const second = { ...target, number: 2, hash: 'EXAMPLE2' }
    const records = auditFixture(2, second.hash, 'second', 'minimal second', 0)
    const result = validatePreparationRecords(
      [accepted, ...records], [target, second], new Set([1]),
    )
    expect(result.blocks.map(block => block.number)).toEqual([2])
    expect(result.contents.map(content => content.number)).toEqual([2])
    expect(result.issues).toEqual([])
  })
})
