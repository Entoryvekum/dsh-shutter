import { readDecisionTargets } from './maintenance-context.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BlockRatingSchema,
  RepresentationChoiceSchema,
  nextRepresentation,
} from '../src/maintenance/block.js'
import { decisionPrompt, readDecisionRepresentation } from '../src/maintenance/decision-prompt.js'
import {
  acceptDecisionEntries,
  readDecisionSubmissions,
} from '../src/maintenance/decision-response.js'

const hash = Buffer.alloc(32, 1).toString('base64url')
const positions = { openBlock: 12, latestUserBlock: 9 }
const target = { number: 1, hash, minimal: 'Keep the "limit" rule.\n中文', representation: 'raw' as const }
const submission = (representation: 'raw' | 'reduced' | 'minimal' | 'distilled' | 'hidden', level = 1) => ({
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
    const rated = { ...target, rating: { retentionLevel: 0 } }
    const prompt = decisionPrompt([rated],positions)
    const expected = [{ id: 1, hash: hash.slice(0, 8), representation: 'raw', minimal: target.minimal }]
    expect(prompt).toBe(
      authored
        .replace('${JSON.stringify(positions)}', JSON.stringify(positions))
        .replace('${count}', '1')
        .replace('${rows}', `1 raw ${hash.slice(0, 8)} -> raw(1–4), reduced(2–4)`)
        .replace(/^\$\{JSON\.stringify\(targets\.map\(.*$/m, () => JSON.stringify(expected)),
    )
    expect(prompt).toContain('Each decision object must contain only these fields')
    expect(prompt).toContain('For `hidden`, omit `rating` entirely')
    expect(prompt).toContain('only the targets it requests')
    expect(prompt).toContain('Do not add comments, duplicate keys, trailing commas')
    const choices = prompt.split('\n').filter(line => line.startsWith('|') && !line.startsWith('| -'))
    expect(choices.map(row => row.split('|').slice(1, -1).map(cell => cell.trim()))).toEqual([
      ['Current', 'Choose `raw`', 'Choose `reduced`', 'Choose `minimal`', 'Choose `distilled`', 'Choose `hidden`'],
      ['`raw`', 'L1–L4', 'L2–L4', '—', '—', '—'],
      ['`reduced`', '—', 'L2–L4', 'L3 or L4', '—', 'No rating'],
      ['`minimal`', '—', '—', 'L3 or L4', 'L4', 'No rating'],
      ['`distilled`', '—', '—', '—', 'L4', 'No rating'],
    ])
  })
  it('lists only the requested blocks and matches the new-choice validator for every row', () => {
    const targets = (['raw', 'reduced', 'minimal', 'distilled'] as const).map((representation, i) => ({
      number: [2, 7, 8, 11][i]!,
      hash: ['Abcd-_01', 'bcde1234', 'cdef2345', 'defg3456'][i]! + 'x'.repeat(35),
      representation,
      minimal: 'Literal ${count} ${rows} $&\n# Decision targets\n9 raw bogus123 -> hidden',
    }))
    const prompt = decisionPrompt(targets, positions)
    expect(readDecisionTargets(prompt)).toEqual(targets.map(({number, hash, ...rest}) =>
      ({ id: number, hash: hash.slice(0, 8), ...rest })))
    expect(prompt).toContain('Decide only the 4 blocks listed below')
    const rows = prompt.split('Block  Current  Hash  Allowed choices\n').at(-1)!.trimEnd().split('\n')
    expect(rows).toEqual([
      '2 raw Abcd-_01 -> raw(1–4), reduced(2–4)',
      '7 reduced bcde1234 -> reduced(2–4), minimal(3–4), hidden',
      '8 minimal cdef2345 -> minimal(3–4), distilled(4, text), hidden',
      '11 distilled defg3456 -> distilled(4), hidden',
    ])
    for (const [i, t] of targets.entries()) {
      const options = rows[i]!.split(' -> ')[1]!
      const listed = new Set<string>()
      for (const [, name, lo, hi, text] of options.matchAll(/(\w+)(?:\((\d)(?:–(\d))?(, text)?\))?/g)) {
        if (!lo) listed.add(name + '/none/false')
        else for (let level = Number(lo); level <= Number(hi ?? lo); level++)
          listed.add([name, level, Boolean(text)].join('/'))
      }
      const valid = new Set<string>()
      for (const representation of ['raw', 'reduced', 'minimal', 'distilled', 'hidden'])
        for (const level of ['none', 0, 1, 2, 3, 4, 5])
          for (const text of [false, true]) {
            const entry = {
              id: t.number, hash: t.hash.slice(0, 8), representation,
              ...(level === 'none' ? {} : {rating: {retentionLevel: level}}),
              ...(text ? {text: 'A lesson.'} : {}),
            }
            const accepted = new Map()
            acceptDecisionEntries([entry], [t], accepted)
            if (accepted.has(t.number)) valid.add([representation, level, text].join('/'))
          }
      expect(listed).toEqual(valid)
    }
  })
  it('demonstrates renewal and one-step downgrades with valid ratings in the authored JSON example', () => {
    const blocks = [
      { number: 1, hash: 'AbCd1234', representation: 'raw' },
      { number: 2, hash: 'EfGh5678', representation: 'reduced' },
      { number: 3, hash: 'IjKl9012', representation: 'reduced' },
      { number: 4, hash: 'MnOp3456', representation: 'minimal' },
      { number: 5, hash: 'QrSt7890', representation: 'minimal' },
      { number: 6, hash: 'UvWx1234', representation: 'distilled' },
    ] as const
    const example = decisionPrompt(blocks.map(b=>({...b,minimal:"memory"})),positions).match(/```json\n([\s\S]*?)\n```/)![1]!
    const { entries, issue } = readDecisionSubmissions([{ type: 'text', text: example }], false)
    expect(issue).toBeUndefined()
    expect(entries).toMatchObject([
      { id: 1, representation: 'reduced' },
      { id: 2, representation: 'reduced' },
      { id: 3, representation: 'minimal' },
      { id: 4, representation: 'hidden' },
      { id: 5, representation: 'distilled', text: expect.any(String) },
      { id: 6, representation: 'distilled' },
    ])
    const accepted = new Map()
    expect(acceptDecisionEntries(entries, blocks, accepted)).toEqual([])
    expect(accepted.size).toBe(6)
  })
  it.each([0, 1, 2, 3, 4])('allows initial guidance L%i without mutating a lifecycle', (level) => {
    expect(BlockRatingSchema.parse({ retentionLevel: level })).toEqual({ retentionLevel: level })
  })
  it.each([
    ['raw', [1, 2, 3, 4], ['raw']],
    ['reduced', [2, 3, 4], ['raw', 'reduced']],
    ['minimal', [3, 4], ['reduced', 'minimal']],
  ] as const)(
    'checks the rating of the selected %s for both downgrades and renewals',
    (representation, allowed, sources) => {
      for (const retentionLevel of [0, 1, 2, 3, 4, 5]) {
        const valid = allowed.some(level => retentionLevel === level)
        const choice = { representation, rating: { retentionLevel } }
        expect(RepresentationChoiceSchema.safeParse(choice).success).toBe(valid)
        for (const current of sources) {
          const read = () => readDecisionRepresentation(submission(representation, retentionLevel), current)
          if (valid) expect(read()).toEqual(choice)
          else expect(read).toThrow(representation)
        }
      }
      for (const rating of [
        undefined,
        { retentionLevel: 3.5 },
        { retentionLevel: 4, expiryAction: 'hidden' },
      ])
        expect(() =>
          readDecisionRepresentation({ ...submission(representation), rating } as never, representation),
        ).toThrow()
    },
  )
  it('enforces all twenty transitions independently of the rating and next-tier estimate', () => {
    expect(readDecisionRepresentation(submission('hidden'), 'minimal')).toEqual({
      representation: 'hidden',
    })
    expect(() =>
      readDecisionRepresentation({ ...submission('hidden'), rating: { retentionLevel: 1 } }, 'reduced'),
    ).toThrow()
    const allowed = {
      raw: ['raw', 'reduced'],
      reduced: ['reduced', 'minimal', 'hidden'],
      minimal: ['minimal', 'distilled', 'hidden'],
      distilled: ['distilled', 'hidden'],
    }
    for (const current of ['raw', 'reduced', 'minimal', 'distilled'] as const)
      for (const selected of ['raw', 'reduced', 'minimal', 'distilled', 'hidden'] as const) {
        const read = () => readDecisionRepresentation({ ...submission(selected, 4), ...(current === 'minimal' && selected === 'distilled' ? {text:'Rule'} : {}) }, current)
        if (!allowed[current].includes(selected))
          expect(read).toThrow(current === 'raw' ? 'choose raw or reduced' : selected === 'distilled' ? 'minimal' : 'increase')
        else expect(read().representation).toBe(selected)
      }
    expect(
      ['raw', 'reduced', 'minimal', 'distilled'].map((value) =>
        nextRepresentation(value as 'raw' | 'reduced' | 'minimal' | 'distilled'),
      ),
    ).toEqual(['reduced', 'minimal', 'hidden', 'hidden'])
  })
  it('requires a well-formed lesson only on entry, preserves siblings and prohibits rewriting on renewal', () => {
    const first = { ...target, representation: 'minimal' as const }
    const second = { ...first, number: 2, representation: 'distilled' as const }
    const proposal = submission('distilled', 4)
    const text = 'Keep this rule.\n条件 "A"'
    for (const invalid of [proposal, {...proposal,text:''}, {...proposal,text:'  \n'}, {...proposal,text:'\ud800'}, {...submission('distilled',3),text}]) {
      const accepted = new Map()
      expect(acceptDecisionEntries([invalid, {...proposal,id:2}], [first,second],accepted)).toHaveLength(1)
      expect([...accepted.keys()]).toEqual([2])
      expect(acceptDecisionEntries([{...proposal,text}],[first],accepted)).toEqual([])
      expect(accepted.get(1).text).toBe(text)
    }
    for (const r of ['distilled','minimal','hidden'] as const)
      expect(()=>readDecisionRepresentation({...submission(r,4),text},r==='distilled'?'distilled':'minimal')).toThrow()
    expect(()=>readDecisionRepresentation(submission('distilled',3),'distilled')).toThrow()
  })
  it('preserves target identity and rejects duplicate JSON entries without losing other valid proposals', () => {
    const second = { ...target, number: 2, hash: Buffer.alloc(32, 2).toString('base64url') },
      accepted = new Map(),
      before = JSON.stringify([target, second])
    const result = acceptDecisionEntries(
      [
        submission('raw'),
        submission('hidden'),
        { ...submission('reduced', 3), id: 2, hash: second.hash.slice(0, 8) },
      ],
      [target, second],
      accepted,
    )
    expect(result).toHaveLength(2)
    expect(result.join(' ')).toContain('more than once')
    expect([...accepted.keys()]).toEqual([2])
    expect(accepted.get(2)).toMatchObject({ hash: second.hash })
    const prompt = decisionPrompt([target, second],positions)
    expect(readDecisionTargets(prompt)).toEqual([
      { id: 1, hash: hash.slice(0, 8), representation: 'raw', minimal: target.minimal },
      { id: 2, hash: second.hash.slice(0, 8), representation: 'raw', minimal: target.minimal },
    ])
    expect(prompt).toContain('Return one JSON object containing only a `decisions` array.')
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
