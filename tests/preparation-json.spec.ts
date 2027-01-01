import { describe, expect, it } from 'vitest'
import { parsePreparationJson } from '../src/maintenance/preparation-json.js'

describe('normal-output JSON boundary', () => {
  it('parses escapes, nested arrays, Unicode, literals and exponent numbers exactly', () => {
    const records = [{ id: 1, text: '🙂\n"quoted"\\end', nested: [true, false, null, { number: -1.23e10 }] }]
    expect(parsePreparationJson(JSON.stringify({ records }, null, 2))).toEqual({ records, complete: true })
  })
  it('recovers complete values from every prefix without inventing an unfinished string', () => {
    const a = { id: 1, text: 'A\\"中🙂' }, b = { id: 2, text: 'B\n', nested: [1, { value: false }] }
    const prefix = '{"records":[' + JSON.stringify(a), full = prefix + ',' + JSON.stringify(b) + ']}'
    for (let length = 0; length < full.length; length++) {
      const parsed = parsePreparationJson(full.slice(0, length))
      expect(parsed.complete).toBe(false)
      for (const value of parsed.records as { text?: string }[]) if (value.text !== undefined) expect([a.text, b.text]).toContain(value.text)
    }
  })
  it.each([
    '{"records":[{"id":1,"id":2}]}', '{"records":[{"id":1,"\\u0069d":2}]}',
    '{"records":[{"x":{"same":1,"same":2}}]}', '{"records":[],"records":[]}',
    '{"records":[{"v":1},]}', '{"records":[{"v":01}]}', '{"records":[{"v":tru}]}',
    '{"records":[{"v":"bad\\q"}]}', '{"records":[{"v":"bad\n"}]}',
    '{"records":[{"v":[1,]}]}', '{"records":[]} suffix', '```json\n{"records":[]}\n```',
  ])('keeps syntax diagnostics even when the data is locally recoverable: %s', text => {
    expect(parsePreparationJson(text)).toMatchObject({ complete: false, issue: { kind: 'syntax' } })
  })
  it.each(['{"records":[{"v":-', '{"records":[{"v":1e+', '{"records":[{"v":0.', '{"records":[{"v":tru', '{"records":[{"v":"\\u00'])('distinguishes truncation at %s', text => {
    expect(parsePreparationJson(text)).toMatchObject({ complete: false, issue: { kind: 'truncated' } })
  })
  it.each(['1e1e', '1.2.', '1e2.', '1.2e3e+', '1e-2E-', '1.2.3'])('does not classify an invalid number suffix as truncation: %s', number => {
    expect(parsePreparationJson('{"records":[{"v":' + number)).toMatchObject({ complete: false, issue: { kind: 'syntax' } })
  })
  it('scans deeply nested external JSON without exhausting the JavaScript call stack', () => {
    const nested = '['.repeat(10000) + '0' + ']'.repeat(10000)
    expect(parsePreparationJson('{"records":[{"value":' + nested + '}]}').complete).toBe(true)
    const duplicate = '['.repeat(10000) + '{"same":1,"same":2}' + ']'.repeat(10000)
    expect(parsePreparationJson('{"records":[{"value":' + duplicate + '}]}')).toMatchObject({
      complete: false, issue: { kind: 'syntax', message: 'Duplicate JSON property "same"' },
    })
  })
  it('recovers readable records after a malformed record', () => {
    const result = parsePreparationJson('{"records":[{"id":1},{"id":2,wrong},{"id":3}]}')
    expect(result.records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]); expect(result.issue?.kind).toBe('syntax')
  })
  it('recovers the premature outer closure observed in the real API response', () => {
    const a = { kind: 'reduced', block: 1, entries: [] }, b = { kind: 'minimal', block: 1, text: 'kept' }
    const input = '```json\n{"records":[' + JSON.stringify(a) + ']},\n' + JSON.stringify(b) + '\n```'
    expect(parsePreparationJson(input).records).toEqual([a, b])
  })
  it('repairs separators and closing punctuation without rewriting quoted content', () => {
    const input = '{"records":[{"kind":"minimal" "block":1,"text":"literal { and }",}, {"kind":"rating","block":1,"retentionLevel":2}'
    expect(parsePreparationJson(input).records).toEqual([
      { kind: 'minimal', block: 1, text: 'literal { and }' },
      { kind: 'rating', block: 1, retentionLevel: 2 },
    ])
  })
  it('does not extract fake records from quoted prose or nested record metadata', () => {
    const value = { kind: 'minimal', block: 1, text: '{"kind":"rating","block":99}', extra: { kind: 'rating', block: 2 } }
    expect(parsePreparationJson('```json\n' + JSON.stringify({ records: [value] }) + '\n```').records).toEqual([value])
  })
  it('does not promote nested metadata to records when the containing record is malformed', () => {
    const input = '{"records":[{"kind":"minimal","block":1,"extra":{"kind":"rating","block":99},"text":"unfinished'
    const result = parsePreparationJson(input)
    expect(result.records).toEqual([{ kind: 'minimal', block: 1, extra: { kind: 'rating', block: 99 } }])
  })

  it('does not certify a quoted prefix or lose following entries after unescaped code quotes', () => {
    const input = '{"records":[{"kind":"reduced","block":37,"entries":['
      + '{"source":"37.3","text":"and `("(" + label + number + ")")` for negative op."},'
      + '{"source":"37.4","text":"Indirect reads remain intact."},'
      + '{"source":"37.5","text":"Indirect writes remain intact."}]}]}'
    const parsed = parsePreparationJson(input)
    expect(parsed.complete).toBe(false)
    expect(parsed.records).toEqual([{ kind: 'reduced', block: 37, entries: [
      expect.objectContaining({ source: '37.3', text: undefined }),
      { source: '37.4', text: 'Indirect reads remain intact.' },
      { source: '37.5', text: 'Indirect writes remain intact.' },
    ] }])
    const entry = (parsed.records[0] as { entries: { text?: string }[] }).entries[0]!
    expect(Object.hasOwn(entry, 'text')).toBe(true)
  })

  it.each(['1e+', '1e1e', '1.2.3'])('does not reuse the numeric prefix of %s in objects or arrays', value => {
    for (const literal of [value, '[' + value + ']']) {
      const [record] = parsePreparationJson('{"records":[{"id":1,"value":' + literal + '}]}').records as { value: unknown }[]
      expect(record!.value).toEqual(literal.startsWith('[') ? [undefined] : undefined)
    }
  })

  it('does not promote __proto__ from model data to an object prototype', () => {
    const parsed = parsePreparationJson('{"records":[{"id":1 "__proto__":{"text":"not inherited"}}]}')
    const [record] = parsed.records as Record<string, unknown>[]
    expect(Object.hasOwn(record!, '__proto__')).toBe(true)
    expect(record!.text).toBeUndefined()
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype)
  })

  it('reports malformed excessive external nesting without leaking a parser stack overflow', () => {
    const result = parsePreparationJson('{"records":[{"value":' + '['.repeat(10000))
    expect(result.complete).toBe(false)
    expect(result.issue).toBeDefined()
  })
  it('keeps complete earlier records when a later malformed record exceeds the library stack', () => {
    const first = { kind: 'minimal', block: 1, text: 'Preserved first record.' }
    const result = parsePreparationJson('{"records":[' + JSON.stringify(first) + ',{"id":2,"value":' + '['.repeat(10000))
    expect(result.records).toContainEqual(first)
    expect(result.complete).toBe(false)
  })
  it('does not accept a field after unexplained tokens preceding its value', () => {
    const result = parsePreparationJson('{"records":[{"id":1,"text":??? "do not guess"}]}')
    expect(result.records).toEqual([{ id: 1, text: undefined }])
  })
  it('retains both readable record arrays when the root records property is repeated', () => {
    const a = { kind: 'minimal', block: 1, text: 'first' }, b = { kind: 'minimal', block: 2, text: 'second' }
    const parsed = parsePreparationJson('{"records":[' + JSON.stringify(a) + '],"records":[' + JSON.stringify(b) + ']}')
    expect(parsed.records).toEqual([a, b])
    expect(parsed.issue?.message).toContain('Duplicate JSON property')
  })

})

it('resumes at a complete sibling after a missing end quote and tolerates an extra close between records', () => {
  const input = '{"records":[{"kind":"reduced","block":1,"entries":['
    + '{"source":"1.1","text":"missing end quote\n  },\n { "source": "1.2", "text":"intact"}]},\n},'
    + '{"kind":"minimal","block":1,"text":"also intact"}]}'
  expect(parsePreparationJson(input).records).toStrictEqual([
    { kind: 'reduced', block: 1, entries: [{ source: '1.1', text: undefined }, { source: '1.2', text: 'intact' }] },
    { kind: 'minimal', block: 1, text: 'also intact' },
  ])
})

it('does not elevate an object under a malformed metadata key into a separate entry', () => {
  const entry = '{"source":"1.1","text":"real","meta" {"source":"1.2","text":"nested"}}'
  const parsed = parsePreparationJson('{"records":[{"kind":"reduced","block":1,"entries":[' + entry + ']}]}')
  expect(parsed.records).toStrictEqual([{ kind: 'reduced', block: 1, entries: [{ source: '1.1', text: 'real' }] }])
})

it('keeps a reversed field order without treating the next record as an entry', () => {
  const input = '{"records":[{"kind":"reduced","block":1,"entries":['
    + '{"source":"1.1","text":"first"},},{"text":"second","source":"1.2"}},'
    + '{"text":"brief","kind":"minimal","block":1}]}'
  expect(parsePreparationJson(input).records).toStrictEqual([
    { kind: 'reduced', block: 1, entries: [{ source: '1.1', text: 'first' }, { source: '1.2', text: 'second' }] },
    { text: 'brief', kind: 'minimal', block: 1 },
  ])
})
