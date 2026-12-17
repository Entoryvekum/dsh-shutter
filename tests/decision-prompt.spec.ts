import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BlockRatingSchema,
  RepresentationChoiceSchema,
  nextRepresentation,
  representationRank,
} from '../src/maintenance/block.js'
import { decisionPrompt, readDecisionRepresentation } from '../src/maintenance/decision-prompt.js'
import {
  acceptDecisionEntries,
  readDecisionSubmissions,
} from '../src/maintenance/decision-response.js'

const hash = Buffer.alloc(32, 1).toString('base64url')
const target = { number: 1, hash, representation: 'raw' as const, rating: { retentionLevel: 0 } }
const submission = (representation: 'raw' | 'reduced' | 'minimal' | 'hidden', level = 1) => ({
  id: 1,
  hash: hash.slice(0, 8),
  representation,
  ...(representation === 'hidden' ? {} : { rating: { retentionLevel: level } }),
})

/** Current pure model grammar only. SQL tasks/ratings/auth have their own real writer tests. */
describe('the current decision JSON grammar', () => {
  it('keeps the authored decision instructions synchronized with the runtime prompt', () => {
    const authored = readFileSync(new URL('../prompt/decision.md', import.meta.url), 'utf8')
      .replaceAll('\r\n', '\n')
    const prompt = decisionPrompt([target])
    const expected = [{ id: 1, hash: hash.slice(0, 8), representation: 'raw', rating: { retentionLevel: 0 } }]
    expect(prompt).toBe(authored.replace(/^\$\{JSON\.stringify\(targets\.map\(.*$/m, JSON.stringify(expected)))
    expect(prompt).toContain('Each decision object must contain only these fields')
    expect(prompt).toContain('For `hidden`, omit `rating` entirely')
    expect(prompt).toContain('only the targets it requests')
    expect(prompt).toContain('Do not add comments, duplicate keys, trailing commas')
    expect(prompt).toContain('choose a new rating from L1 through L4')
  })
  it.each([0, 1, 2, 3, 4])('allows initial guidance L%i without mutating a lifecycle', (level) => {
    expect(BlockRatingSchema.parse({ retentionLevel: level })).toEqual({ retentionLevel: level })
  })
  it.each(['raw', 'reduced', 'minimal'] as const)(
    'requires new %s ratings L1–4 and rejects L0, missing or obsolete fields',
    (representation) => {
      for (const retentionLevel of [1, 2, 3, 4])
        expect(
          RepresentationChoiceSchema.parse({ representation, rating: { retentionLevel } }),
        ).toEqual({ representation, rating: { retentionLevel } })
      for (const rating of [
        undefined,
        { retentionLevel: 0 },
        { retentionLevel: 5 },
        { retentionLevel: 1.5 },
        { retentionLevel: 1, expiryAction: 'hidden' },
      ])
        expect(() =>
          readDecisionRepresentation({ ...submission(representation), rating } as never, 'raw'),
        ).toThrow()
    },
  )
  it('keeps hidden rating absent and rejects any detail upgrade', () => {
    expect(readDecisionRepresentation(submission('hidden'), 'minimal')).toEqual({
      representation: 'hidden',
    })
    expect(() =>
      readDecisionRepresentation({ ...submission('hidden'), rating: { retentionLevel: 1 } }, 'raw'),
    ).toThrow()
    for (const current of ['raw', 'reduced', 'minimal'] as const)
      for (const selected of ['raw', 'reduced', 'minimal', 'hidden'] as const) {
        const read = () => readDecisionRepresentation(submission(selected), current)
        if (representationRank[selected] > representationRank[current])
          expect(read).toThrow('increase')
        else expect(read().representation).toBe(selected)
      }
    expect(
      ['raw', 'reduced', 'minimal'].map((value) =>
        nextRepresentation(value as 'raw' | 'reduced' | 'minimal'),
      ),
    ).toEqual(['reduced', 'minimal', 'hidden'])
  })
  it('preserves target identity and rejects duplicate JSON entries without losing other valid proposals', () => {
    const second = { ...target, number: 2, hash: Buffer.alloc(32, 2).toString('base64url') },
      accepted = new Map(),
      before = JSON.stringify([target, second])
    const result = acceptDecisionEntries(
      [
        submission('raw'),
        submission('hidden'),
        { ...submission('minimal', 3), id: 2, hash: second.hash.slice(0, 8) },
      ],
      [target, second],
      accepted,
    )
    expect(result).toHaveLength(2)
    expect(result.join(' ')).toContain('more than once')
    expect([...accepted.keys()]).toEqual([2])
    expect(accepted.get(2)).toMatchObject({ hash: second.hash })
    const prompt = decisionPrompt([target, second])
    expect(prompt).toContain('"retentionLevel":0')
    expect(prompt).toContain(hash.slice(0, 8))
    expect(prompt).toContain('Return one valid JSON object')
    expect(prompt).not.toContain('Call shutter_decide_block')
    expect(JSON.stringify([target, second])).toBe(before)
  })
  it('reads JSON decision entries and preserves complete entries before a truncated tail', () => {
    const blocks = (text: string) => [{ type: 'text' as const, text }]
    const full = readDecisionSubmissions(
      blocks(JSON.stringify({ decisions: [submission('reduced'), submission('hidden')] })),
      false,
    )
    expect(full.issue).toBeUndefined()
    expect(full.entries).toHaveLength(2)
    const partial = readDecisionSubmissions(
      blocks(
        '{"decisions":[' +
          JSON.stringify(submission('reduced')) +
          ',' +
          JSON.stringify(submission('hidden')),
      ),
      true,
    )
    expect(partial.issue).toContain('incomplete')
    expect(partial.entries).toHaveLength(2)
    expect(readDecisionSubmissions(blocks('```json\\n{}\\n```'), false).entries).toEqual([])
    expect(
      readDecisionSubmissions(
        blocks('{"decisions":[{"id":1,"id":1,"hash":"AbCd1234","representation":"hidden"}]}'),
        false,
      ).entries,
    ).toEqual([])
    const limited = readDecisionSubmissions(
      blocks(
        '{"decisions":[' + JSON.stringify({ ...submission('hidden'), note: 'brace } inside text' }),
      ),
      true,
    )
    expect(limited.entries).toHaveLength(1)
    expect(readDecisionSubmissions(blocks('{"decisions":[]} trailing'), true).entries).toEqual([])
  })
})
