import { testSession } from './test-session.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { createBlockEnd, createBlockStart, readBlockTag, tagText } from '../src/source/block-tag.js'
import { readShutterProjectionSource, ShutterProjectionMetadata, projectShutterContext, readShutterSourceRanges } from '../src/source/shutter-context-projection.js'
import type { ShutterBlockSources, ShutterContextNode } from '../src/source/shutter-context-projection.js'

const h7 = Buffer.alloc(32, 7).toString('base64url'), h8 = Buffer.alloc(32, 8).toString('base64url'), h9 = Buffer.alloc(32, 9).toString('base64url')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const node = (seq: number, message: Message | null): ShutterContextNode => Object.freeze({ seq, message })
const end = (start: Message) => createBlockEnd(readBlockTag(start)!)
const original8 = [13, 14, 15, 16, 17]
const sources8 = (hash: string = h8, seqs = original8): ShutterBlockSources => ({
  blockNumber: 8, hash, representation: 'raw', rawSourceSeqs: seqs, receiptSeq: null,
})
function fixture() {
  const s7 = createBlockStart(7, h7), s8 = createBlockStart(8, h8)
  const nodes = Object.freeze([node(1, user('unmanaged prefix')), node(10, s7), node(11, user('block7 body')), node(12, end(s7)),
    node(13, s8), node(14, user('body X')), node(15, user('body Y')), node(16, user('Z')), node(17, end(s8))])
  return { rawEnd: 18, nodes }
}
function carrier(representation: 'reduced' | 'minimal' | 'hidden') {
  return buildReplacementCarrier({ decisionKey: '["original",7]', ownerSessionId: 'projection-owner',
    choice: { blockNumber: 7, hash: h7, targetRepresentation: representation }, text: representation === 'hidden' ? null : 'summary' })
}
/** Complete event counterparts for these pure positional vectors. They are not SQL facts or
 * a DSH lifecycle replay; real Session/replacement/persistence behavior is protected separately. */
function prefixEvents(capture: { readonly rawEnd: number; readonly nodes: readonly ShutterContextNode[] }): readonly SessionEvent[] {
  const messages = new Map(fixture().nodes.map(node => [node.seq, node.message]))
  for (const node of capture.nodes) messages.set(node.seq, node.message)
  return Array.from({ length: capture.rawEnd }, (_, seq) => {
    if (!messages.has(seq)) return { seq, time: seq, type: 'turn/start', data: { turn: seq + 1 } } as SessionEvent
    const message = messages.get(seq) ?? (seq === 50 ? carrier('hidden') : createSystemMessage(''))
    const operation = seq === 50 ? { surfaceOp: { op: 'replace', startSeq: 10, endSeq: 12 }, sourceEventSeqs: [10, 11, 12] } : { surfaceOp: 'append' }
    return { seq, time: seq, ...operation, ...(message.role === 'user' ? { type: 'user/message', data: message }
      : { type: `${message.role}/message`, data: { turn: 1, step: 1, message } }) } as SessionEvent
  })
}
const ranges = (capture: { readonly rawEnd: number; readonly nodes: readonly ShutterContextNode[] },
  projection: ReturnType<typeof projectShutterContext>, sources: readonly ShutterBlockSources[]) =>
  readShutterSourceRanges(capture, projection, sources, prefixEvents(capture))

const seqs = (nodes: readonly ShutterContextNode[]) => nodes.map(n => n.seq)

it('does not turn an ordinary null before start1 into a hidden boundary or absorb the visible prefix', () => {
  const session = testSession(SessionId('ordinary-null-before-start'))
  const turn = session.append('turn/start', { turn: 1 })
  const step = session.append('step/start', { turn: 1, step: 1 })
  const head = session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
  const prefix = session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('visible initial policy') }, { surfaceOp: 'append' })
  const start = session.append('user/message', createBlockStart(1, h7), { surfaceOp: 'append' })
  const body = session.append('user/message', user('first managed input'), { surfaceOp: 'append' })
  const terminal = session.append('user/message', end(start.data), { surfaceOp: 'append' })
  const events = [turn, step, head, prefix, start, body, terminal], capture = modelSurfaceFixture(session), projection = projectShutterContext(capture, 2, seq => readShutterProjectionSource(events[seq]!))
  expect(capture.nodes[0]).toMatchObject({ seq: head.seq, message: null })
  expect(seqs(projection.nodes)).toEqual([prefix.seq, start.seq, body.seq, terminal.seq])
  expect(projection.blocks[0]!.messageIndices).toEqual([1, 2, 3])
  expect(readShutterSourceRanges(capture, projection, [{ blockNumber: 1, hash: h7, representation: 'raw',
    rawSourceSeqs: [start.seq, body.seq, terminal.seq], receiptSeq: null }], events)[0]!.modelMessageIndices).toEqual([1, 2, 3])
})

it('requires the exact same-cut source and rejects a projected carrier without its actual envelope', () => {
  const capture = fixture(), events = prefixEvents(capture)
  expect(() => projectShutterContext(capture, 10, seq => readShutterProjectionSource(({ ...events[seq]!, seq: 18 }) as SessionEvent))).toThrow('exact fixed surface source')
  const forged = { ...capture, nodes: [capture.nodes[0]!, node(10, carrier('minimal'))] }
  expect(() => projectShutterContext(forged, 10, seq => readShutterProjectionSource(events[seq]!))).toThrow('matching actual source')
  const hidden = { rawEnd: 51, nodes: [capture.nodes[0]!, node(50, null), ...capture.nodes.slice(4)] }
  const proof = prefixEvents(hidden)
  expect(() => projectShutterContext(hidden, 10, seq => readShutterProjectionSource(seq === 50 ? events[12]! : proof[seq]!))).toThrow('exact fixed surface source')
})

it('keeps actual start and member order, preserving raw membership and wrapper identity', () => {
  const capture = fixture(), before = JSON.stringify(capture)
  const result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual([1, 10, 11, 12, 13, 14, 15, 16, 17])
  for (const projected of result.nodes) expect(projected).toBe(capture.nodes.find(n => n.seq === projected.seq))
  expect(result.blocks).toEqual([
    { blockNumber: 7, hash: h7, representation: 'raw', messageIndices: [1, 2, 3] },
    { blockNumber: 8, hash: h8, representation: 'raw', messageIndices: [4, 5, 6, 7, 8] },
  ])
  const [range] = ranges(capture, result, [sources8()])
  expect(range).toEqual({ blockNumber: 8, rawSourceSeqs: original8, surfaceSourceSeqs: original8,
    surfaceStartIndex: 4, surfaceEndIndexExclusive: 9, modelMessageIndices: [4, 5, 6, 7, 8] })
  expect(capture.nodes[range!.surfaceStartIndex!]!.seq).toBe(13)
  expect(result.nodes[range!.modelMessageIndices[0]!]!.seq).toBe(13)
  expect(JSON.stringify(capture)).toBe(before)
  expect(Object.isFrozen(result.nodes)).toBe(true)
})

it('keeps a legal end-only prefix fixed without inventing a future block or borrowing its later start', () => {
  const complete = fixture(), old = { rawEnd: 13, nodes: complete.nodes.slice(0, 4) }
  const fixed = projectShutterContext(old, 10, seq => readShutterProjectionSource(prefixEvents(old)[seq]!))
  expect(seqs(fixed.nodes)).toEqual(seqs(old.nodes))
  expect(fixed.blocks.map(block => block.blockNumber)).toEqual([7])
  projectShutterContext(complete, 10, seq => readShutterProjectionSource(prefixEvents(complete)[seq]!))
  expect(seqs(fixed.nodes)).toEqual(seqs(old.nodes))
  expect(() => ranges(old, fixed, [sources8()])).toThrow('original block source')
  expect(() => ranges(complete, fixed, [sources8()])).toThrow('another fixed raw prefix')
})

it.each([false, true])('rejects a body between an end and the successor even when a later start exists (null=%s)', nullBody => {
  const raw = fixture()
  const nodes = [...raw.nodes.slice(0, 4), node(13, nullBody ? null : user('illegal body')), node(14, createBlockStart(8, h8))]
  const complete = { rawEnd: 15, nodes }
  const old = { rawEnd: 14, nodes: nodes.slice(0, -1) }
  for (const capture of [old, complete]) {
    expect(() => projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!)))
      .toThrow('before its successor start')
  }
})

it('keeps the initial unmanaged prefix in place and requires an explicit raw enrollment boundary', () => {
  const s1 = createBlockStart(1, h7)
  const capture = { rawEnd: 13, nodes: [node(1, user('old A')), node(2, user(tagText(readBlockTag(s1)!))), node(10, s1), node(11, user('managed')), node(12, end(s1))] }
  const result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual(seqs(capture.nodes))
  expect(result.blocks[0]!.messageIndices).toEqual([2, 3, 4])
  expect(() => projectShutterContext(capture, undefined as unknown as number, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))).toThrow('projection position')
  expect(() => projectShutterContext(capture, 14, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))).toThrow('exceeds')
  expect(() => ranges(capture, result, [{ blockNumber: 1, hash: h7, representation: 'raw', rawSourceSeqs: [1, 2, 10, 11, 12], receiptSeq: null }])).toThrow('original block source')
})

it.each(['reduced', 'minimal'] as const)('preserves an actual %s carrier and nonmonotone surface seqs', representation => {
  const raw = fixture(), replacement = node(50, carrier(representation))
  const capture = { rawEnd: 51, nodes: [raw.nodes[0]!, replacement, ...raw.nodes.slice(4)] }
  const result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual([1, 50, 13, 14, 15, 16, 17])
  expect(result.nodes[1]).toBe(replacement)
  const resultRanges = ranges(capture, result, [
    { blockNumber: 7, hash: h7, representation, rawSourceSeqs: [10, 11, 12], receiptSeq: 50 }, sources8(),
  ])
  expect(resultRanges[0]).toMatchObject({ rawSourceSeqs: [10, 11, 12], surfaceSourceSeqs: [50], surfaceStartIndex: 1, surfaceEndIndexExclusive: 2, modelMessageIndices: [1] })
  expect(resultRanges[1]).toMatchObject({ rawSourceSeqs: original8, surfaceStartIndex: 2, surfaceEndIndexExclusive: 7, modelMessageIndices: [2, 3, 4, 5, 6] })
  // Cold original membership came from separate fixed metadata, not the carrier
  // spelling, its new seq50 or the new model range. No raw reader was called.
  expect(resultRanges[0]!.rawSourceSeqs).not.toContain(50)
})

it('uses a hidden/null node as the only prior managed boundary without assigning it a model position', () => {
  const raw = fixture(), hidden = node(50, null)
  const capture = { rawEnd: 51, nodes: [raw.nodes[0]!, hidden, ...raw.nodes.slice(4)] }
  const result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual([1, 13, 14, 15, 16, 17])
  expect(result.nodes).not.toContain(hidden)
  expect(result.blocks.map(block => block.blockNumber)).toEqual([8])
  const resultRanges = ranges(capture, result, [
    { blockNumber: 7, hash: h7, representation: 'hidden', rawSourceSeqs: [10, 11, 12], receiptSeq: 50 }, sources8(),
  ])
  expect(resultRanges[0]).toMatchObject({ rawSourceSeqs: [10, 11, 12], surfaceStartIndex: 1, surfaceEndIndexExclusive: 2, modelMessageIndices: [] })
  expect(resultRanges[1]!.modelMessageIndices).toEqual([1, 2, 3, 4, 5])
})

it('retains legal null raw members in the original surface range while excluding their model nodes', () => {
  const raw = fixture(), nodes = [...raw.nodes]
  nodes[5] = node(14, null)
  const capture = { rawEnd: 18, nodes }, result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual([1, 10, 11, 12, 13, 15, 16, 17])
  expect(ranges(capture, result, [sources8()])[0]).toMatchObject({
    rawSourceSeqs: original8, surfaceStartIndex: 4, surfaceEndIndexExclusive: 9, modelMessageIndices: [4, 5, 6, 7],
  })
  expect(() => ranges(capture, result, [sources8(h8, [13, 15, 16, 17])])).toThrow('unchanged original member')
})

it('keeps multiple blocks in actual order and never treats copied marker text as producer metadata', () => {
  const raw = fixture(), s9 = createBlockStart(9, h9)
  const nodes = [...raw.nodes]
  nodes[5] = node(14, user(tagText(readBlockTag(nodes[4]!.message!)!)))
  const capture = { rawEnd: 23, nodes: [...nodes, node(18, s9), node(19, user('body9-A')), node(20, user('body9-B')), node(21, user('body9')), node(22, end(s9))] }
  const result = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  expect(seqs(result.nodes)).toEqual([1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22])
  expect(result.nodes.filter(n => readBlockTag(n.message)?.kind === 'shutter-block-start')).toHaveLength(3)
  expect(result.nodes.find(n => n.seq === 14)).toBe(nodes[5])
  expect(result.blocks.map(block => block.blockNumber)).toEqual([7, 8, 9])
})

it('rejects forged producer content and mismatched tag identities instead of guessing a range', () => {
  const raw = fixture(), forged = createUserMessage({ source: { kind: 'shutter-block-start', number: 8, hash: h8, representation: 'raw' }, content: [{ type: 'text', text: 'not the producer marker' }] })
  expect(() => projectShutterContext({ ...raw, nodes: [...raw.nodes.slice(0, 6), node(15, forged)] }, 10, seq => readShutterProjectionSource(prefixEvents(raw)[seq]!))).toThrow('invalid Shutter tag content')
  const other = createBlockStart(7, h8)
  expect(() => projectShutterContext({ ...raw, nodes: [raw.nodes[1]!, raw.nodes[2]!, node(12, end(other))] }, 10, seq => readShutterProjectionSource(prefixEvents({ ...raw, nodes: [raw.nodes[1]!, raw.nodes[2]!, node(12, end(other))] })[seq]!))).toThrow('matching current start')
  expect(() => projectShutterContext({ rawEnd: 52, nodes: [...raw.nodes.slice(0, 6), node(50, carrier('reduced'))] }, 10, seq => readShutterProjectionSource(prefixEvents({ rawEnd: 52, nodes: [...raw.nodes.slice(0, 6), node(50, carrier('reduced'))] })[seq]!))).toThrow('current Shutter block')
})

it('rejects incomplete or foreign source metadata without pretending model order proves raw completeness', () => {
  const capture = fixture(), projection = projectShutterContext(capture, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))
  // A source omitting the true start or earlier body loses original members even
  // when the remaining indices are contiguous.
  expect(() => ranges(capture, projection, [sources8(h8, [13, 16, 17])])).toThrow('unchanged original member')
  expect(() => ranges(capture, projection, [{ blockNumber: 7, hash: h7, representation: 'hidden', rawSourceSeqs: original8, receiptSeq: null }])).toThrow('another block')
  expect(() => ranges(capture, projection, [{ ...sources8(), receiptSeq: 50 }])).toThrow('cannot carry')
  expect(() => projectShutterContext({ ...capture, nodes: [...capture.nodes, capture.nodes[4]!] }, 10, seq => readShutterProjectionSource(prefixEvents(capture)[seq]!))).toThrow('repeats')
  const foreign = { ...projection, nodes: projection.nodes.map(n => ({ ...n })) }
  expect(() => ranges(capture, foreign, [sources8()])).toThrow('actual capture order and identities')
  const reordered = { ...projection, nodes: [...projection.nodes.slice(0, 5), projection.nodes[6]!, projection.nodes[5]!, ...projection.nodes.slice(7)] }
  expect(() => ranges(capture, reordered, [sources8()])).toThrow('actual capture order and identities')
})


describe('narrow fixed projection source metadata', () => {
  it('retains old source authentication through later replacement and live-index release without retaining bodies', () => {
    const old = fixture(), prefix = prefixEvents(old), metadata = new ShutterProjectionMetadata(prefix)
    const readOld = metadata.capture(old), original = projectShutterContext(old, 10, readOld)
    const message = carrier('minimal'), later = { rawEnd: 51, nodes: [old.nodes[0]!, node(50, message), ...old.nodes.slice(4)] }
    const future = prefixEvents(later)
    for (const event of future.slice(prefix.length)) metadata.observe(event)
    const readLater = metadata.capture(later), expected = projectShutterContext(later, 10, readLater)
    expect(readOld(10)).toMatchObject({ kind: 'start', number: 7, hash: h7 })
    const narrow = readLater(50)!
    expect(Object.isFrozen(narrow)).toBe(true)
    expect(narrow.kind).toBe('carrier')
    if (narrow.kind !== 'carrier') throw new Error('Actual carrier lost its narrow classification')
    expect(narrow.marker.ownerSessionId).toBe('projection-owner') // Inherited producers are never re-signed.
    expect(narrow.bodyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(narrow.marker)).toBe(true)
    expect(Object.keys(narrow).sort()).toEqual(['bodyHash', 'kind', 'marker', 'seq', 'surfaceType'])
    expect(JSON.stringify(narrow)).not.toContain('summary')
    metadata.clear(); metadata.clear()
    expect(projectShutterContext(old, 10, readOld)).toEqual(original)
    expect(projectShutterContext(later, 10, readLater)).toEqual(expected)
    expect(() => metadata.capture(old)).toThrow('exact fixed surface source')
    expect(() => readOld(50)).toThrow('fixed surface source')
  })

  it('requires real ordinary surface identity and an observed cut while allowing legal custom ordinary body projection', () => {
    const capture = fixture(), prefix = prefixEvents(capture), metadata = new ShutterProjectionMetadata(prefix)
    expect(() => metadata.capture({ ...capture, rawEnd: capture.rawEnd + 1 })).toThrow('observed source prefix')
    expect(() => metadata.capture({ rawEnd: capture.rawEnd, nodes: [node(0, null)] })).toThrow('exact fixed surface source')
    expect(() => metadata.observe({ ...prefix[0]!, seq: 19 } as SessionEvent)).toThrow('not contiguous')
    const source = metadata.capture(capture), ordinary = readShutterProjectionSource(prefix[1]!)!
    expect(ordinary).toEqual({ seq: 1, surfaceType: 'user/message', kind: 'ordinary' })
    const custom = { ...user('legal custom ordinary projection'), id: capture.nodes[0]!.message!.id }
    const changed = { ...capture, nodes: [node(1, custom), ...capture.nodes.slice(1)] }
    expect(projectShutterContext(changed, 10, source).nodes[0]!.message).toBe(custom)
    expect(() => projectShutterContext(capture, 10, () => undefined)).toThrow('exact fixed surface source')
    expect(() => projectShutterContext({ ...capture, nodes: [capture.nodes[0]!, node(10, null), ...capture.nodes.slice(2)] }, 10, source)).toThrow('Actual block tag is missing')
    expect(() => projectShutterContext({ ...capture, nodes: capture.nodes.map(value => value.seq === 13 ? node(13, carrier('minimal')) : value) }, 10, source)).toThrow('matching actual source')
  })

  it.each(['decisionKey', 'ownerSessionId', 'body'] as const)('rejects a current carrier with changed %s against its actual narrow source', field => {
    const raw = fixture(), actual = carrier('minimal'), capture = { rawEnd: 51, nodes: [raw.nodes[0]!, node(50, actual), ...raw.nodes.slice(4)] }
    const metadata = new ShutterProjectionMetadata(prefixEvents(capture)), source = metadata.capture(capture)
    const changed = buildReplacementCarrier({ decisionKey: field === 'decisionKey' ? 'different-decision' : '["original",7]',
      ownerSessionId: field === 'ownerSessionId' ? 'different-owner' : 'projection-owner',
      choice: { blockNumber: 7, hash: h7, targetRepresentation: 'minimal' }, text: field === 'body' ? 'summary ' : 'summary' })
    expect(() => projectShutterContext({ ...capture, nodes: capture.nodes.map(value => value.seq === 50 ? node(50, changed) : value) }, 10, source)).toThrow('Current carrier differs')
  })

  it('distinguishes an ordinary null, a true hidden carrier and an accepted empty reduced body', () => {
    const raw = fixture(), ordinary = { seq: 18, time: 18, type: 'system/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: createSystemMessage('') } } as SessionEvent
    expect(readShutterProjectionSource(ordinary)).toMatchObject({ kind: 'ordinary', surfaceType: 'system/message' })
    const hidden = { rawEnd: 51, nodes: [raw.nodes[0]!, node(50, null), ...raw.nodes.slice(4)] }
    const hiddenSource = readShutterProjectionSource(prefixEvents(hidden)[50]!)!
    expect(hiddenSource).toMatchObject({ kind: 'carrier', bodyHash: null, marker: { representation: 'hidden' } })
    const empty = buildReplacementCarrier({ decisionKey: '["original",7]', ownerSessionId: 'projection-owner',
      choice: { blockNumber: 7, hash: h7, targetRepresentation: 'reduced' }, text: '' })
    const visible = { ...hidden, nodes: hidden.nodes.map(value => value.seq === 50 ? node(50, empty) : value) }
    const visibleSource = readShutterProjectionSource(prefixEvents(visible)[50]!)!
    expect(visibleSource).toMatchObject({ kind: 'carrier', bodyHash: expect.any(String), marker: { representation: 'reduced' } })
    expect(() => projectShutterContext(hidden, 10, new ShutterProjectionMetadata(prefixEvents(hidden)).capture(hidden))).not.toThrow()
    expect(() => projectShutterContext(visible, 10, new ShutterProjectionMetadata(prefixEvents(visible)).capture(visible))).not.toThrow()
  })
})
