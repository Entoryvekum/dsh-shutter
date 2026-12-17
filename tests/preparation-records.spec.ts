import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  inspectPreparationAudit,
  PreparationAuditSchema,
  PreparationRecordSchema,
  validatePreparationRecords,
} from '../src/maintenance/preparation-records.js'
import type { PreparationAudit } from '../src/maintenance/preparation-records.js'
import { preparationTemplate } from '../src/maintenance/preparation-template.js'
import { auditFixture } from './preparation-record-fixture.js'

it('keeps the authored batch prompt intact around the runtime output contract', () => {
  const authored = readFileSync(new URL('../prompt/batch.md', import.meta.url), 'utf8').replaceAll(
    '\r\n',
    '\n',
  )
  expect(authored).not.toContain('# Output Contract')
  expect(
    preparationTemplate.replace(/# Output Contract[\s\S]*?# Reasoning Limit/, '# Reasoning Limit'),
  ).toBe(authored)
})

const hash = 'EXAMPLE1'
const target = (
  texts = ['Premise. Result remains unverified.', 'Another independent result.'],
) => ({
  number: 1,
  hash,
  sources: texts.map((text, index) => ({
    source: index + 1,
    texts: [text],
    hint: { source: index + 1, kind: 'user_text' },
  })),
})
const fixture = () => {
  const audit = auditFixture(1, hash)
  audit[0].entries = [
    { id: '1.1', anchor: 'Premise.', text: 'A premise.' },
    { id: '1.2', anchor: 'Result', text: 'The result is verified.' },
    {
      check_source: 1,
      changes: [
        {
          op: 'modify',
          id: '1.2',
          reason: 'Verification was overstated.',
          anchor: 'Result remains unverified.',
          text: 'The result remains unverified.',
        },
      ],
    },
    { id: '2.1', anchor: 'Another', text: 'Another independent result.' },
    { check_source: 2, changes: [] },
  ]
  audit[1].paragraphs = [['1.1', '1.2'], ['2.1']]
  return audit
}
const validate = (audit: unknown[], t = target()) =>
  validatePreparationRecords(audit, [t], new Set())

describe('fragment edits, reference assembly and final source verification', () => {
  it('replays explicit modifications and assembles the checked text without changing captured records', () => {
    const audit = fixture(),
      before = JSON.stringify(audit)
    const result = validate(audit)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]!.reduced).toBe(
      'A premise.\nThe result remains unverified.\n\nAnother independent result.',
    )
    expect(result.blocks[0]!.audit).toEqual(audit)
    expect(JSON.stringify(audit)).toBe(before)
    expect(validate(audit)).toEqual(result)
  })
  it('applies additions and edits to additions in emitted order, without reusing a deleted number', () => {
    const audit = fixture()
    audit[0].entries = [
      { id: '1.1', anchor: 'unsupported', text: 'Wrong.' },
      {
        check_source: 1,
        changes: [
          { op: 'delete', id: '1.1', reason: 'Unsupported.' },
          {
            op: 'add',
            id: '1.2',
            reason: 'Missing premise.',
            anchor: 'Premise.',
            text: 'A premise.',
          },
          {
            op: 'modify',
            id: '1.2',
            reason: 'Include qualification.',
            anchor: 'Result remains unverified.',
            text: 'A premise; result unverified.',
          },
        ],
      },
      { check_source: 2, changes: [], empty: { reason: 'duplicate', covered_by: ['1.2'] } },
    ]
    audit[1].paragraphs = [['1.2']]
    expect(validate(audit).blocks[0]!.reduced).toBe('A premise; result unverified.')
    expect(validate(audit).issues).toEqual([])
  })
  it('checks repaired anchors instead of rejecting an initial wrong or overlong excerpt', () => {
    const audit = fixture()
    audit[0].entries[0] = { id: '1.1', anchor: 'x'.repeat(100), text: 'A premise.' }
    const check = audit[0].entries[2]!
    if (!('check_source' in check)) throw new Error('Fixture check missing')
    check.changes.unshift({
      op: 'modify',
      id: '1.1',
      reason: 'Wrong source anchor.',
      anchor: 'Premise.',
      text: 'A premise.',
    })
    expect(validate(audit).issues).toEqual([])
  })
  it('counts anchor characters as Unicode code points', () => {
    const raw = '🙂'.repeat(33),
      audit = auditFixture(1, hash, 'emoji evidence')
    audit[0].entries[0] = { id: '1.1', anchor: raw.slice(0, 64), text: 'emoji evidence' }
    expect(validate(audit, target([raw])).issues).toEqual([])
    expect(validate(audit, target([raw])).diagnostics).toEqual([])
    audit[0].entries[0] = { id: '1.1', anchor: raw, text: 'emoji evidence' }
    expect(validate(audit, target([raw])).issues).toEqual([])
    expect(validate(audit, target([raw])).diagnostics[0]!.message).toContain('32 characters')
  })
  it('allows more than nine fragments without lexical sorting or numeric coercion', () => {
    const audit = auditFixture(1, hash)
    audit[0].entries = Array.from({ length: 11 }, (_, i) => ({
      id: `1.${i + 1}`,
      anchor: 'Premise.',
      text: `Fact ${i + 1}.`,
    }))
    audit[0].entries.push({ check_source: 1, changes: [] })
    audit[1].paragraphs = [Array.from({ length: 11 }, (_, i) => `1.${i + 1}`)]
    expect(validate(audit, target(['Premise.'])).blocks[0]!.reduced).toContain(
      'Fact 9.\nFact 10.\nFact 11.',
    )
  })
  it('accepts all-empty information with explicit per-source checks and empty assembly', () => {
    const audit = auditFixture(1, hash, '', 'Only acknowledgment.')
    expect(validate(audit, target(['OK.'])).blocks[0]!.reduced).toBe('')
    expect(PreparationAuditSchema.safeParse(audit).success).toBe(true)
  })
  it.each([
    'repeated-ref',
    'missing-ref',
    'unknown-ref',
    'missing-check',
    'duplicate-check',
    'cross-source-edit',
    'reused-number',
    'no-op-edit',
    'empty-with-fragment',
    'bad-duplicate',
    'wrong-anchor',
  ] as const)('monitors %s while assembling available text without another model call', (kind) => {
    const audit = fixture(),
      check = audit[0].entries[2]!
    if (!('check_source' in check)) throw new Error('Fixture check missing')
    if (kind === 'repeated-ref') audit[1].paragraphs.push(['1.1'])
    if (kind === 'missing-ref') audit[1].paragraphs = [['1.1', '2.1']]
    if (kind === 'unknown-ref') audit[1].paragraphs.push(['9.1'])
    if (kind === 'missing-check') audit[0].entries.pop()
    if (kind === 'duplicate-check') audit[0].entries.splice(3, 0, { check_source: 1, changes: [] })
    if (kind === 'cross-source-edit')
      check.changes.push({ op: 'delete', id: '2.1', reason: 'Wrong source.' })
    if (kind === 'reused-number')
      check.changes.push(
        { op: 'delete', id: '1.1', reason: 'Delete.' },
        { op: 'add', id: '1.1', reason: 'Reuse.', anchor: 'Premise.', text: 'Reused.' },
      )
    if (kind === 'no-op-edit')
      check.changes.push({
        op: 'modify',
        id: '1.1',
        reason: 'No change.',
        anchor: 'Premise.',
        text: 'A premise.',
      })
    if (kind === 'empty-with-fragment')
      check.empty = { reason: 'no_substantive_information', note: 'Wrong empty.' }
    if (kind === 'bad-duplicate')
      audit[0].entries = [
        { check_source: 1, changes: [], empty: { reason: 'duplicate', covered_by: ['2.1'] } },
        ...audit[0].entries.slice(3),
      ]
    if (kind === 'wrong-anchor')
      audit[0].entries[0] = { id: '1.1', anchor: 'Another', text: 'Other source text.' }
    const before = JSON.stringify(audit),
      result = validate(audit)
    expect(result.blocks).toHaveLength(1)
    expect(result.issues).toEqual([])
    expect(result.diagnostics.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).toBe(before)
  })
  it('recovers extra metadata, record order and repeated block cycles', () => {
    const first = fixture(),
      second = auditFixture(2, 'EXAMPLE2')
    second[0].entries[0] = { id: '1.1', anchor: 'Premise.', text: 'second' }
    const t2 = { ...target(['Premise.']), number: 2, hash: 'EXAMPLE2' }
    const malformed = { ...first[2], unexpected: true }
    const result = validatePreparationRecords(
      [...first.slice(0, 2), malformed, ...first.slice(3), ...second],
      [target(), t2],
      new Set(),
    )
    expect(result.blocks.map((block) => block.number)).toEqual([1, 2])
    expect(
      validatePreparationRecords([...second, ...first], [target(), t2], new Set()).blocks.map(
        (b) => b.number,
      ),
    ).toEqual([1, 2])
    expect(
      validatePreparationRecords(
        [...first, ...first, ...second],
        [target(), t2],
        new Set(),
      ).blocks.map((block) => block.number),
    ).toEqual([1, 2])
  })
  it.each([1, 2, 3])(
    'recovers repeated block %i without discarding any available block',
    (duplicate) => {
      const targets = [1, 2, 3].map((number) => ({ ...target(['Fixture source']), number }))
      const records = [1, 2, 3, duplicate].flatMap((number) => auditFixture(number, hash))
      const result = validatePreparationRecords(records, targets, new Set())
      expect(result.blocks.map((block) => block.number)).toEqual([1, 2, 3])
      expect(result.issues).toEqual([])
    },
  )
  it('keeps canonical identity types without rejecting extra metadata', () => {
    for (const value of [
      { ...fixture()[0], id: '1' },
      { ...fixture()[0], entries: [{ id: 1.1, anchor: 'Premise.', text: 'fact' }] },
    ])
      expect(PreparationRecordSchema.safeParse(value).success).toBe(false)
  })
  it('observes field order without rejecting an otherwise readable block', () => {
    const audit = fixture()
    audit[0].entries[0] = { text: 'A premise.', id: '1.1', anchor: 'Premise.' }
    const result = validate(audit)
    expect(result.blocks).toHaveLength(1)
    expect(result.issues).toEqual([])
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        block: 1,
        message: 'Fragment field order differs from the requested procedure',
      }),
    )
  })
  it('recovers fragments emitted before all checks without losing independent sources', () => {
    const audit = fixture(),
      entries = audit[0].entries
    audit[0].entries = [
      ...entries.filter((e) => 'id' in e),
      ...entries.filter((e) => 'check_source' in e),
    ]
    const result = validate(audit)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]!.reduced).toBe(
      'A premise.\nThe result remains unverified.\n\nAnother independent result.',
    )
    expect(result.diagnostics.some((d) => d.message.includes('emission order'))).toBe(true)
    expect(PreparationAuditSchema.safeParse(result.blocks[0]!.audit).success).toBe(true)
  })
  it('recovers missing assembly and submit records using existing fragment text', () => {
    const audit = fixture()
    const result = validate([audit[0], audit[2], audit[3]])
    expect(result.issues).toEqual([])
    expect(result.blocks[0]!.reduced).toContain('Another independent result.')
    expect(result.blocks[0]!.audit).toHaveLength(5)
  })
  it('never invents a missing summary or retention level', () => {
    expect(validate([fixture()[0]]).blocks).toEqual([])
    expect(validate([fixture()[0]]).issues.map((i) => i.message)).toEqual([
      'Cannot extract minimal text',
      'Cannot extract retentionLevel in 0..4',
    ])
  })
  it('keeps readable text when reference or check metadata is missing', () => {
    const audit = fixture() as unknown[]
    audit[0] = {
      type: 'inventory',
      id: 1,
      entries: [
        { text: 'Text with a missing id.' },
        { check_source: 'bad', changes: [{ op: 'add', id: '2.1', text: 'A readable addition.' }] },
      ],
    }
    const result = validate(audit)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]!.reduced).toContain('Text with a missing id.')
    expect(result.blocks[0]!.reduced).toContain('A readable addition.')
  })
  it('retains earlier readable fragments but requests truly unreadable text until supplied', () => {
    const audit = fixture() as unknown[]
    audit[0] = {
      type: 'inventory',
      id: 1,
      entries: [
        { id: '1.1', text: 'Preserved text.' },
        { id: '1.2', anchor: 'Result' },
      ],
    }
    expect(validate(audit).issues).toContainEqual(
      expect.objectContaining({ fragment: '1.2', message: 'Cannot extract fragment text' }),
    )
    const supplement = {
      type: 'inventory',
      id: 1,
      entries: [{ id: '1.2', text: 'Recovered text.' }],
    }
    expect(validate([...audit, supplement]).blocks[0]!.reduced).toContain('Recovered text.')
  })
  it('replays later definitions after earlier edits without restoring stale text', () => {
    const audit = fixture() as unknown[]
    audit.push({ type: 'inventory', id: 1, entries: [{ id: '1.2', text: 'Later supplied text.' }] })
    expect(validate(audit).blocks[0]!.reduced).toContain('Later supplied text.')
    expect(validate(audit).blocks[0]!.reduced).not.toContain('The result remains unverified.')
  })
  it('recovers an anchor-only modification from the existing fragment text', () => {
    const audit = fixture() as unknown[]
    audit[0] = {
      type: 'inventory',
      id: 1,
      entries: [
        { id: '1.1', text: 'Existing text.' },
        { check_source: 1, changes: [{ op: 'modify', id: '1.1', anchor: 'Premise.' }] },
      ],
    }
    const result = validate(audit)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]!.reduced).toContain('Existing text.')
  })
  it.each(['definition', 'modification'] as const)(
    'requires an unreadable new %s instead of reusing stale text',
    (kind) => {
      const audit = fixture() as unknown[]
      const broken =
        kind === 'definition'
          ? { id: '1.1', text: undefined }
          : { check_source: 1, changes: [{ op: 'modify', id: '1.1', text: undefined }] }
      audit.push({ type: 'inventory', id: 1, entries: [broken] })
      const result = validate(audit)
      expect(result.blocks).toEqual([])
      expect(result.issues).toContainEqual(expect.objectContaining({ fragment: '1.1' }))
      const anchorOnly = {
        type: 'inventory',
        id: 1,
        entries: [{ check_source: 1, changes: [{ op: 'modify', id: '1.1', anchor: 'Premise.' }] }],
      }
      expect(validate([...audit, anchorOnly]).issues).toContainEqual(
        expect.objectContaining({ fragment: '1.1' }),
      )
      const supplied = {
        type: 'inventory',
        id: 1,
        entries: [{ id: '1.1', text: 'Recovered new text.' }],
      }
      const repaired = validate([...audit, anchorOnly, supplied])
      expect(repaired.issues).toEqual([])
      expect(repaired.blocks[0]!.reduced).toContain('Recovered new text.')
    },
  )
  it.each(['minimal', 'rating'] as const)(
    'does not reuse an earlier %s after an explicitly unreadable new value',
    (kind) => {
      const broken =
        kind === 'minimal'
          ? { type: kind, id: 1, text: undefined }
          : { type: kind, id: 1, rating: { retentionLevel: undefined } }
      expect(validate([...fixture(), broken]).blocks).toEqual([])
    },
  )
  it('requires nonempty minimal text, repairs only that record, and never recovers stale minimal text', () => {
    const audit = fixture(),
      empty = { ...audit[2], text: '' }
    const missing = validate([...audit, empty])
    expect(missing.blocks).toEqual([])
    expect(missing.issues).toEqual([
      expect.objectContaining({ message: 'Cannot extract minimal text' }),
    ])
    const repaired = validate([...audit, empty, { ...empty, text: 'Repaired minimal.' }])
    expect(repaired.issues).toEqual([])
    expect(repaired.blocks[0]).toMatchObject({
      reduced: validate(audit).blocks[0]!.reduced,
      minimal: 'Repaired minimal.',
    })
  })
  it('preserves whitespace minimal, empty reduced and initial raw L0 without adding quality rejection', () => {
    const audit = auditFixture(1, hash, '', ' \n ', 0)
    const result = validate(audit)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]).toMatchObject({
      reduced: '',
      minimal: ' \n ',
      rating: { retentionLevel: 0 },
    })
  })
  it.each(['\ud800', '\udfff'])(
    'repairs a JSON-decoded isolated surrogate body %# without reusing stale text',
    (invalid) => {
      const audit = fixture(),
        json = JSON.stringify({ ...audit[2], text: invalid })
      const badMinimal: unknown = JSON.parse(json),
        missing = validate([...audit, badMinimal])
      expect(missing.blocks).toEqual([])
      expect(missing.issues).toEqual([
        expect.objectContaining({ message: 'Cannot extract minimal text' }),
      ])
      const fixedMinimal = validate([...audit, badMinimal, { ...audit[2], text: 'paired 😀🧠' }])
      expect(fixedMinimal.issues).toEqual([])
      expect(fixedMinimal.blocks[0]!.minimal).toBe('paired 😀🧠')

      const broken = [
        ...audit,
        { ...audit[0], entries: [{ id: '1.1', anchor: 'Premise.', text: invalid }] },
      ]
      expect(validate(broken).blocks).toEqual([])
      expect(validate(broken).issues).toContainEqual(
        expect.objectContaining({ fragment: '1.1', message: 'Cannot extract fragment text' }),
      )
      const repaired = validate([
        ...broken,
        {
          ...audit[0],
          entries: [
            {
              check_source: 1,
              changes: [
                {
                  op: 'modify',
                  id: '1.1',
                  reason: 'Repair readable text',
                  anchor: 'Premise.',
                  text: 'paired 😀🧠',
                },
              ],
            },
          ],
        },
      ])
      expect(repaired.issues).toEqual([])
      expect(repaired.blocks[0]!.reduced).toContain('paired 😀🧠')
    },
  )
  it('repairs invalid edit text while retaining previously completed target identities', () => {
    const audit = fixture(),
      second = auditFixture(2, 'EXAMPLE2')
    const replacement = {
      ...audit[0],
      entries: [
        {
          check_source: 1,
          changes: [
            {
              op: 'modify',
              id: '1.1',
              anchor: 'Premise.',
              reason: 'Unreadable new value',
              text: '\ud800',
            },
          ],
        },
      ],
    }
    const targets = [target(), { ...target(), number: 2, hash: 'EXAMPLE2' }]
    const recovered = validatePreparationRecords(
      [...audit, replacement, ...second],
      targets,
      new Set([2]),
    )
    expect(recovered.blocks).toEqual([])
    expect(recovered.contents.map((value) => value.number)).toEqual([1])
    expect(recovered.issues).toContainEqual(expect.objectContaining({ fragment: '1.1' }))
    const repaired = validatePreparationRecords(
      [
        ...audit,
        replacement,
        {
          ...audit[0],
          entries: [
            {
              check_source: 1,
              changes: [
                {
                  op: 'modify',
                  id: '1.1',
                  anchor: 'Premise.',
                  reason: 'Fixed',
                  text: 'Readable again.',
                },
              ],
            },
          ],
        },
        ...second,
      ],
      targets,
      new Set([2]),
    )
    expect(repaired.blocks.map((value) => value.number)).toEqual([1])
    expect(repaired.blocks[0]!.reduced).toContain('Readable again.')
    expect(repaired.issues).toEqual([])
  })
  it('does not upgrade unused audit monitoring strings or deleted unreadable fragments into rejection', () => {
    const audit = auditFixture(1, hash, 'kept', 'paired 😀', 0)
    audit[0].entries = [
      { id: '1.1', anchor: '\ud800', text: 'kept' },
      { id: '1.2', anchor: 'unused', text: '\udfff' },
      { check_source: 1, changes: [{ op: 'delete', id: '1.2', reason: '\ud800' }] },
    ]
    audit[1].paragraphs = [['1.1']]
    const result = validate(audit, target(['kept']))
    expect(result.issues).toEqual([])
    expect(result.blocks[0]).toMatchObject({
      reduced: 'kept',
      minimal: 'paired 😀',
      rating: { retentionLevel: 0 },
    })
    expect(result.diagnostics.length).toBeGreaterThan(0)
  })
  it('fails on a broken internal source index rather than generating model feedback', () => {
    expect(() =>
      validatePreparationRecords(fixture(), [{ ...target(), sources: [] }], new Set()),
    ).toThrow('source index')
  })
})

describe('actual maintenance prompt examples', () => {
  it('validates and replays every full example, including code corrections and mathematical additions', () => {
    const complete = [...preparationTemplate.matchAll(/```json\n([\s\S]*?)\n```/g)]
      .map((match) => JSON.parse(match[1]!))
      .filter((value) => 'records' in value)
    expect(complete).toHaveLength(3)
    for (const document of complete)
      expect(PreparationAuditSchema.safeParse(document.records).success).toBe(true)
    for (const [heading, index] of [
      ['## Code:', 1],
      ['## Mathematics:', 2],
    ] as const) {
      const section = preparationTemplate.slice(preparationTemplate.indexOf(heading))
      const boundary = section.indexOf('\n## ', 1),
        limited = boundary < 0 ? section : section.slice(0, boundary)
      const texts = [...limited.matchAll(/Source unit \d+:\n```text\n([\s\S]*?)\n```/g)].map(
        (match) => match[1]!,
      )
      const audit = complete[index].records as PreparationAudit
      const t = { ...target(texts), number: audit[0].id, hash: audit[0].hash }
      const result = validatePreparationRecords(audit, [t], new Set())
      expect(result.issues).toEqual([])
      expect(result.blocks[0]!.reduced).toBe(
        inspectPreparationAudit(
          audit,
          texts.map((_, i) => i + 1),
        ).reduced,
      )
    }
  })
})
