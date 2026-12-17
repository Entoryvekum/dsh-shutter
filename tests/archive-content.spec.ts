import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { createMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { archiveIdentity, archiveMessages, archiveSearchDocument, validateArchiveOriginals } from '../src/retrieval/archive-content.js'
import { SearchIndex } from '../src/retrieval/search-index.js'
import { readArchiveSelection } from '../src/storage/reads/archive.js'
import { canonicalJson, canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { readPayloads } from '../src/storage/accounting/payloads.js'
import { blockNumber, rawSeq } from '../src/storage/primitives.js'
import type { ArchiveSelection } from '../src/storage/reads/archive-types.js'
import { archiveContentFixture as fixture } from './archive-content-fixture.js'

describe('fixed archive content from actual SQL and public persistence', () => {
  it('keeps gap/null members and true full identities through hidden, reading the original log only once', async () => {
    const f = await fixture()
    try {
      const selection = readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'search', indexed: [] } })
      if (selection.kind !== 'search') throw new Error('Expected search source')
      const events = await f.readOriginals(selection.rawEnd)
      const before = canonicalJson(events)
      validateArchiveOriginals(selection, events)
      expect(selection.blocks.map(block => block.representation)).toEqual(['reduced', 'minimal', 'hidden'])
      for (const block of selection.blocks) {
        const messages = archiveMessages(block, events)
        expect(messages.some(message => message.seq === block.startRaw.seq || message.seq === block.endRaw.seq)).toBe(false)
        expect(messages.some(message => message.content.some(part => part.type === 'text' && part.text.includes('block source')))).toBe(true)
        const key = archiveIdentity(f.session.id, block, 'minimal')
        expect(key.hash).toBe(block.hash)
        expect(key.startTag).toBe(`<shutter_block_start:${block.blockNumber}|${block.hash.slice(0, 8)}|minimal>`)
      }
      const second = selection.blocks[1]!
      if (second.sources.kind !== 'raw') throw new Error('Expected original members')
      expect(second.sources.refs[0]!.seq).toBe(second.startRaw.seq)
      expect(archiveMessages(second, events).some(message => message.seq === f.gaps[0]!.seq)).toBe(false)
      const hidden = selection.blocks[2]!
      expect(f.db.prepare('SELECT currentRatingActivityId FROM blocks WHERE number=3').get()!.currentRatingActivityId).toBeNull()
      expect(readPayloads(f.db, { payloadIds: [hidden.summary!.minimalPayloadId] })[0]!.value).toBe('minimal 3: complete original memory. '.repeat(10))
      expect(canonicalJson(events)).toBe(before)
      expect(f.readCount()).toBe(1)
      expect(f.host.adapter.requests).toHaveLength(f.requestCount)
    } finally { await f.dispose() }
  })

  it('preserves literal reasoning/tool arguments/results, copied tags and recorded attachment references without executing them', async () => {
    const f = await fixture(true)
    try {
      const selection = readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'fetch', number: blockNumber(6), detail: 'raw' } })
      if (selection.kind !== 'fetch' || selection.block === null || f.data === undefined) throw new Error('Expected complete original block')
      const events = await f.readOriginals(selection.rawEnd)
      validateArchiveOriginals(selection, events)
      const block = selection.block, messages = archiveMessages(block, events), document = archiveSearchDocument(block, events)
      expect(messages.find(message => message.seq === f.data!.gap.seq)!.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('shutter_block_start:999') })
      expect(messages.find(message => message.seq === f.data!.assistant.seq)!.content).toEqual([
        { type: 'reasoning', text: 'reasoningneedle: a hypothesis, not verified' },
        { type: 'tool-call', id: 'recorded-archive-call', name: 'inspect', arguments: '{"z":2, "a":1}' },
      ])
      expect(messages.find(message => message.seq === f.data!.result.seq)).toMatchObject({ role: 'tool', toolCallId: 'recorded-archive-call', isError: true })
      expect(document.text).toContain('inspect\n{"z":2, "a":1}')
      expect(f.toolCalls()).toBe(1)
      const files = readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'fetch', number: blockNumber(7), detail: 'raw' } })
      if (files.kind !== 'fetch' || files.block === null) throw new Error('Missing recorded attachment block')
      validateArchiveOriginals(files, events)
      const fileDocument = archiveSearchDocument(files.block, events)
      expect(fileDocument.text).toContain('File recorded.txt\n12 bytes\nsha256:')
      expect(fileDocument.text).toContain('Image \n32x64\nsha256:')
      expect(document.spans.map(span => span.seq)).toEqual(messages.map(message => message.seq))
      expect(document.spans.at(-1)!.end).toBe([...document.text].length)
      expect(document.spans.map((span, index) => span.start)).toEqual(document.spans.map((_, index, all) => index === 0 ? 0 : all[index - 1]!.end))
      // Generic document rendering is independent of search admission: raw block 6 still does
      // not appear in the real SQL archive selection.
      expect(readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'search', indexed: [] } })).toMatchObject({ blocks: [{ blockNumber: 1 }, { blockNumber: 2 }, { blockNumber: 3 }] })
      expect(f.readCount()).toBe(1)
      expect(f.host.adapter.requests).toHaveLength(f.requestCount)
    } finally { await f.dispose() }
  })

  it('uses real Native Unicode windows and original message seqs from the same single-read documents', async () => {
    const f = await fixture(true)
    const index = new SearchIndex(nativeArtifacts.search)
    try {
      const selection = readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'fetch', number: blockNumber(6), detail: 'raw' } })
      if (selection.kind !== 'fetch' || selection.block === null || f.data === undefined) throw new Error('Expected original source')
      const events = await f.readOriginals(selection.rawEnd)
      validateArchiveOriginals(selection, events)
      const block = selection.block, document = archiveSearchDocument(block, events), corpus = index.borrowCorpus({})
      const first = corpus.search([{ ...document, hash: block.hash, sealActivityId: block.sealActivityId }], 'gapneedle', 5, new AbortController().signal)
      const hits = await first; await first.actual
      expect(hits).toHaveLength(1)
      expect(hits[0]!.window.text).toContain('gapneedle')
      expect(hits[0]!.window.text.isWellFormed()).toBe(true)
      expect([...hits[0]!.window.text].length).toBeLessThanOrEqual(50)
      expect(hits[0]!.window.sourceSeqs).toEqual([f.data.gap.seq])
      for (const query of ['reasoningneedle', 'resultneedle']) expect(await corpus.search([], query, 5, new AbortController().signal)).toHaveLength(1)
      await corpus.release()
      expect(f.readCount()).toBe(1)
      expect(f.host.adapter.requests).toHaveLength(f.requestCount)
    } finally { try { await index.dispose() } finally { await f.dispose() } }
  })

  it('rejects bad complete hashes, wrong true tags, unordered or future refs and mismatched source cuts', async () => {
    const f = await fixture()
    try {
      const selection = readArchiveSelection(f.db, { rawEnd: f.cut(), selection: { kind: 'search', indexed: [] } })
      if (selection.kind !== 'search') throw new Error('Expected search source')
      const events = await f.readOriginals(selection.rawEnd)
      const block = selection.blocks[1]!
      if (block.sources.kind !== 'raw') throw new Error('Missing original members')
      const members = block.sources.refs
      const changed = events.map(event => event.seq === f.gaps[0]!.seq && event.type === 'system/message'
        ? { ...event, data: { ...event.data, message: createMessage({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'changed body' }] }) } } : event)
      expect(() => validateArchiveOriginals(selection, changed)).toThrow('complete accepted envelope')
      const fixed = (replacement: typeof block): ArchiveSelection => ({ ...selection, blocks: [replacement] })
      expect(() => validateArchiveOriginals(fixed({ ...block, startRaw: members[1]! }), events)).toThrow('actual full block identity')
      expect(() => validateArchiveOriginals(fixed({ ...block, sources: { kind: 'raw', refs: [...members].reverse() } }), events)).toThrow('ordered source')
      const outside = { ...members[0]!, seq: rawSeq(selection.rawEnd) }
      expect(() => validateArchiveOriginals(fixed({ ...block, sources: { kind: 'raw', refs: [outside] } }), events)).toThrow('ordered source')
      expect(() => validateArchiveOriginals(selection, events.slice(1))).toThrow('fixed source cut')
      const first = selection.blocks[0]!
      if (first.sources.kind !== 'raw') throw new Error('Missing first block members')
      const earlierBody = first.sources.refs.find(ref => ref.seq !== first.startRaw.seq && ref.seq !== first.endRaw.seq)
      if (earlierBody === undefined) throw new Error('Actual earlier block has no original body')
      expect(() => validateArchiveOriginals(fixed({ ...block, sources: { kind: 'raw', refs: [earlierBody, ...members] } }), events))
        .toThrow('bounded by its actual start/end')
      // Move block 2's real start into block 1's members. All event hashes are genuine and
      // each seq still has one owner, but block 2 cannot borrow an earlier block's proof.
      const moved: ArchiveSelection = { ...selection, blocks: [
        { ...first, sources: { kind: 'raw', refs: [...first.sources.refs, block.startRaw] } },
        { ...block, sources: { kind: 'raw', refs: members.filter(ref => ref.seq !== block.startRaw.seq) } },
      ] }
      expect(() => validateArchiveOriginals(moved, events)).toThrow('bounded by its actual start/end')
      expect(() => validateArchiveOriginals(fixed({ ...block, sources: { kind: 'raw', refs: members.filter(ref => ref.seq !== block.startRaw.seq) } }), events))
        .toThrow('missing from its original members')
      const gap = members.find(ref => Number(ref.seq) === Number(f.gaps[0]!.seq))!
      expect(canonicalJsonHash(events[f.gaps[0]!.seq]).hash).toBe(gap.eventHash)
    } finally { await f.dispose() }
  })
})
