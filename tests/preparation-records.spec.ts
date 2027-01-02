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
  const parsed = parsePreparationJson(example)
  expect(parsed.complete).toBe(true)
  const result = validate(...parsed.records)
  expect(result.issues).toEqual([])
  expect(result.diagnostics).toEqual([])
  expect(result.blocks[0]).toMatchObject({
    reduced: [
      "The user requested a regression test for parsePort(input: string): number. The string '0' must return 0. An empty string must throw RangeError.",
      'Edit only tests/port.test.ts. Leave the parser and existing assertions unchanged. Run npm test -- port before replying and report any failing cases.',
      "Ran rg -n 'parsePort' tests to find existing coverage.",
      "tests/port.test.ts:18 checks '80'. The other matches here use parsePort to set up integration tests.",
    ].join('\n\n'),
    minimal:
      "Pending parsePort tests cover two cases. '0' returns 0, empty input throws RangeError. Edit only tests/port.test.ts, preserve existing assertions, run npm test -- port before replying and report failures.",
    rating: { retentionLevel: 1 },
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

describe('damaged reduced entry boundaries', () => {
  const entries = [
    { source: '7.1', text: 'before' },
    { source: '7.2', text: 'after' },
    { source: '7.3', text: 'last' },
  ]
  const record = { kind: 'reduced', block: 7, entries }
  const original = JSON.stringify({ records: [record, minimal, rating] })

  it.each(['},},', '],', '}],', ',', '}'])('isolates adjacent objects with %s between them', separator => {
    const parsed = parsePreparationJson(original.replace('before"},', 'before"' + separator))
    expect(parsed.complete).toBe(false)
    expect(parsed.records).toStrictEqual([record, minimal, rating])
    const result = validate(...parsed.records)
    expect(result.issues).toEqual([])
    expect(result.blocks[0]?.reduced).toBe('before\n\nafter\n\nlast')
  })

  it.each(['\n', '\r\n', '\r'])('quarantines only the broken string at %j', newline => {
    const parsed = parsePreparationJson(original.replace('before', 'bad' + newline + 'line \\"x\\" },{'))
    const result = validate(...parsed.records)
    expect(result.issues).toEqual([expect.objectContaining({ source: '7.1', path: ['entries', 0, 'text'] })])
    expect(result.contents[0]?.entries).toEqual(entries.slice(1))
    const retry = { ...record, entries: [entries[0]] }
    expect(validate(...parsed.records, retry).blocks[0]?.audit[0].entries).toEqual(entries)
  })

  it('does not consume a later record, loose entry or embedded metadata as a sibling', () => {
    const other = { ...record, block: 8, entries: [{ source: '7.1', text: 'foreign' }] }
    const extra = { source: '7.9', text: 'never promote' }
    const first = { ...record, entries: [{ ...entries[0], extra }, ...entries.slice(1)] }
    const rows = [first, extra, other, minimal, rating]
    const parsed = parsePreparationJson(JSON.stringify({ records: rows }).replace('after"},', 'after"},},'))
    expect(parsed.records).toStrictEqual(rows)
    expect(validate(...parsed.records).blocks[0]?.audit[0].entries).toEqual(entries)
  })

  it('never joins a source to a second text property or an adjacent object without a source', () => {
    const parsed = parsePreparationJson(original.replace('"before"', '"before","text":"ambiguous"').replace('"source":"7.2",', ''))
    const result = validate(...parsed.records)
    expect(result.issues).toEqual([expect.objectContaining({ source: '7.1' })])
    expect(result.contents[0]?.entries).toEqual([{ source: '', text: 'after' }, entries[2]])
  })
})

describe('repairs across separate replies', () => {
  it('fills only unreadable occurrences and keeps empty entries, minimal and L0', () => {
    const first = validate({
      ...reduced, entries: [
        { source: '7.1', text: '' }, { source: '7.2', text: 'first' },
        { source: '7.2', text: null }, { source: '7.3', text: null },
      ],
    }, minimal, rating)
    const second = validatePreparationRecords([{
      ...reduced, entries: [
        { source: '7.1', text: 'changed' }, { source: '7.2', text: 'second' },
        { source: '7.4', text: 'not requested' },
      ],
    }, { ...minimal, text: 'changed' }, { ...rating, retentionLevel: 4 }], [target], new Set(), first.contents)
    expect(second.issues).toMatchObject([{ source: '7.3' }])
    expect(second.diagnostics.length).toBeGreaterThan(0)
    const last = validatePreparationRecords([{
      ...reduced, entries: [{ source: '7.2', text: null }, { source: '7.3', text: 'third' }],
    }], [target], new Set(), second.contents)
    expect(last.blocks[0]).toMatchObject({
      reduced: 'first\n\nsecond\n\nthird', minimal: 'memory', rating: { retentionLevel: 0 },
    })
    expect(last.blocks[0]!.audit[0].entries[0]).toEqual({source: '7.1', text: ''})
    expect(first.contents[0]!.entries).toHaveLength(2)
  })

  it('does not count replays as a repair of an entry truncated before its ID', () => {
    const first = validate({ ...reduced, entries: [{ source: '7.1', text: 'kept' }, {}] }, minimal, rating)
    const replay = validatePreparationRecords([
      { ...reduced, entries: [{ source: '7.1', text: 'rewrite' }] },
      { ...minimal, text: null }, { ...rating, retentionLevel: -1 },
    ], [target], new Set(), first.contents)
    expect(replay.issues).toMatchObject([{ source: '' }])
    expect(replay.contents).toEqual(first.contents)
    const last = validatePreparationRecords([
      { ...reduced, entries: [{ source: '7.2', text: 'fixed' }] },
    ], [target], new Set(), replay.contents)
    expect(last.blocks[0]!.reduced).toBe('kept\n\nfixed')
  })
})
