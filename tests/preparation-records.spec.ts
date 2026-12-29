import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { preparationPrompt } from '../src/maintenance/preparation-prompt.js'
import {
  inspectPreparationAudit,
  PreparationAuditSchema,
  validatePreparationRecords,
} from '../src/maintenance/preparation-records.js'
import { parsePreparationJson } from '../src/maintenance/preparation-json.js'
import { summaryRecords, auditFixture } from './preparation-record-fixture.js'

const target = {
  number: 7,
  hash: 'EXAMPLE7',
  sources: Array.from({ length: 4 }, (_, i) => ({
    source: i + 1,
    kind: 'user_text',
    excerpts: ['quoted $& ' + i],
    continuation: i > 0,
  })),
}
const [reduced, minimal, rating] = summaryRecords(
  7,
  target.hash,
  'detail',
  'memory',
  0,
  target.sources.map(({ source }) => ({ source: '7.' + source })),
)
const validate = (...rows: unknown[]) => validatePreparationRecords(rows, [target], new Set())

it('substitutes only the source list, preserves literal replacement characters and accepts the authored example', () => {
  const original = readFileSync(new URL('../prompt/batch.md', import.meta.url), 'utf8').replaceAll(
    '\r\n',
    '\n',
  )
  const prompt = preparationPrompt([{ ...target, startExcerpt: 'start', endExcerpt: 'end' }])
  const hint = [
    {
      id: 7,
      hash: 'EXAMPLE7',
      start_excerpt: 'start',
      end_excerpt: 'end',
      source_units: [
        [
          'user_text',
          ['7.1', 'quoted $& 0'],
          ['7.2', 'quoted $& 1'],
          ['7.3', 'quoted $& 2'],
          ['7.4', 'quoted $& 3'],
        ],
      ],
    },
  ]
  expect(prompt).toBe(original.split('${JSON.stringify(block_index)}').join(JSON.stringify(hint)))
  const example = original.match(/```json\n([\s\S]*?)\n```/)![1]!
  const result = validate(...parsePreparationJson(example).records)
  expect(result.issues).toEqual([])
  expect(result.diagnostics).toEqual([])
  expect(result.blocks[0]).toMatchObject({
    reduced:
      'The user requested a regression test.\n\nThe assistant proposed testing empty input.\n\nThe test runner failed during setup. The proposed behavior remains unverified.',
    rating: { retentionLevel: 2 },
  })
  expect(result.blocks[0]!.audit).toHaveLength(3)
})

describe('summary content and references', () => {
  it('assembles in numeric source order, ignoring empty entries without changing the response', () => {
    const sources = Array.from({ length: 12 }, (_, i) => ({
      source: i + 1,
      kind: 'assistant_reasoning',
    }))
    const entries = sources
      .map(({ source }) => ({ source: '7.' + source, text: source === 3 ? '' : String(source) }))
      .reverse()
    const result = validatePreparationRecords(
      [rating, minimal, { ...reduced, entries }],
      [{ ...target, sources }],
      new Set(),
    )
    expect(result.blocks[0]!.reduced).toBe('1\n\n2\n\n4\n\n5\n\n6\n\n7\n\n8\n\n9\n\n10\n\n11\n\n12')
    expect(entries[0]!.source).toBe('7.12')
    expect(result.diagnostics.length).toBeGreaterThan(0)
  })
  it('monitors incomplete, duplicate or foreign IDs while keeping readable text with the specified block', () => {
    const result = validate(
      {
        ...reduced,
        hash: 'FAKEHASH',
        entries: [
          { source: '7.1', text: 'A' },
          { source: '7.1', text: 'B' },
          { text: 'C' },
          { source: '3.2', text: 'D' },
        ],
      },
      minimal,
      rating,
    )
    expect(result.issues).toEqual([])
    expect(result.diagnostics).not.toEqual([])
    expect(result.blocks[0]!.reduced).toBe('A\n\nB\n\nC\n\nD')
    expect(result.blocks[0]!.audit[0].hash).toBe(target.hash)
  })
  it('replaying an identical truncated record with damaged IDs makes no new progress', () => {
    const partial = {
      ...reduced,
      entries: [
        { text: 'kept' },
        { source: '7.2', text: 'first' },
        { source: '7.2', text: 'second' },
      ],
    }
    const previous = validate(partial)
    const repeated = validate(partial, partial)
    expect(repeated.contents).toEqual(previous.contents)
    expect(validate(partial, partial, minimal, rating).blocks[0]!.reduced).toBe(
      'kept\n\nfirst\n\nsecond',
    )
  })
  it('permits empty rewrites, literal whitespace minimal, and L0', () => {
    const result = validate(
      { ...reduced, entries: [{ source: '7.1', text: '' }] },
      { ...minimal, text: ' ' },
      rating,
    )
    expect(result.blocks).toMatchObject([
      { reduced: '', minimal: ' ', rating: { retentionLevel: 0 } },
    ])
  })
  it.each([null, undefined, '7', 8, 0, 7.1])(
    'cannot infer target identity from an entry when block is %s',
    (block) => {
      expect(validate({ ...reduced, block }, minimal, rating).blocks).toEqual([])
    },
  )
  it.each([
    undefined,
    [],
    null,
    [{ source: '7.2', text: '\ud800' }],
    [{ source: '7.2', text: null }],
  ])('requires readable reduced data (%j)', (entries) => {
    expect(validate({ ...reduced, entries }, minimal, rating).blocks).toEqual([])
  })
  it.each([null, '', '\ud800', {}])(
    'never silently resurrects prior minimal text after damage %j',
    (text) => {
      const rows = [reduced, minimal, rating, { ...minimal, text }]
      expect(validate(...rows).blocks).toEqual([])
      expect(validate(...rows, minimal).blocks[0]!.minimal).toBe('memory')
    },
  )
  it.each([null, -1, 5, 0.1, '2', {}])(
    'requires an integer rating and retains other records for repair %j',
    (retentionLevel) => {
      const rows = [reduced, minimal, { ...rating, retentionLevel }]
      expect(validate(...rows).blocks).toEqual([])
      expect(
        validate(...rows, { ...rating, retentionLevel: 4 }).blocks[0]!.rating.retentionLevel,
      ).toBe(4)
    },
  )
  it('keeps completed entry text across a truncated string and asks for the damaged entry alone', () => {
    const partial = parsePreparationJson(
      '{"records":[{"kind":"reduced","block":7,"entries":[{"source":"7.1","text":"kept"},{"source":"7.2","text":"trunca',
    )
    const rows = [...partial.records, minimal, rating]
    const incomplete = validate(...rows)
    expect(incomplete.issues).toMatchObject([{ source: '7.2' }])
    expect(incomplete.blocks).toEqual([])
    const result = validate(...rows, { ...reduced, entries: [{ source: '7.2', text: 'fixed' }] })
    expect(result.blocks[0]!.reduced).toBe('kept\n\nfixed')
  })
  it('can finish a truncated entry even if its source string was cut in half', () => {
    const partial = parsePreparationJson(
      '{"records":[{"kind":"reduced","block":7,"entries":[{"source":"7.1","text":"kept"},{"source":"7.',
    )
    const rows = [...partial.records, minimal, rating]
    expect(validate(...rows).blocks).toEqual([])
    const result = validate(...rows, { ...reduced, entries: [{ source: '7.2', text: 'repaired' }] })
    expect(result.blocks[0]!.reduced).toBe('kept\n\nrepaired')
  })
  it('replays a strict three-record audit and rejects a mixed identity, invalid text or obsolete envelope', () => {
    const audit = auditFixture(7, target.hash)
    expect(inspectPreparationAudit(PreparationAuditSchema.parse(audit))).toEqual({
      reduced: 'reduced',
      minimal: 'minimal',
      rating: { retentionLevel: 0 },
    })
    for (const invalid of [
      [...audit, {}],
      [audit[0], { ...audit[1], block: 8 }, audit[2]],
      [audit[0], { ...audit[1], text: '\ud800' }, audit[2]],
      [{ type: 'inventory' }, ...audit, { type: 'submit' }],
    ])
      expect(PreparationAuditSchema.safeParse(invalid).success).toBe(false)
  })
})
