import './fixtures/node-script-executables.js'
import { describe, expect, it, vi } from 'vitest'
import { archiveReaderFixture } from './archive-reader-fixture.js'
import { archiveNativeFixture } from './archive-native-fixture.js'
import { executeTool } from './tool-fixture.js'
import { registerRetrievalTools } from '../src/retrieval/retrieval-tools.js'
import { tryAcquireTargetGuard } from '../src/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../src/storage/core/fault-retention.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'
import { blockNumber } from '../src/storage/primitives.js'
import type { ArchiveSelection } from '../src/storage/reads/archive-types.js'
import type { PayloadValue, ReadPayloads } from '../src/storage/core/source-types.js'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { readShutterProjectionSource, projectShutterContext, readShutterSourceRanges } from '../src/source/shutter-context-projection.js'

function pending(promise: Promise<unknown>) {
  const state = { settled: false }
  void promise.then(() => { state.settled = true }, () => { state.settled = true })
  return state
}

describe('actual fixed archive retrieval', () => {
  it('keeps ordinary null and visible initial metadata outside B1 through actual samples, Driver receipts and archive fetch', async () => {
    const f = await archiveReaderFixture('archive-initial-null', undefined, true)
    try {
      expect(f.initialMetadata).toHaveLength(3)
      expect(deriveEventMessage(f.initialMetadata[1]!)).toBeNull()
      const prefix = f.initialMetadata[2]!, first = f.source.capture.blocks.find(item => item.block.blockNumber === 1)!
      expect(first.sources.raw.every(ref => !f.initialMetadata.some(event => Number(event.seq) === Number(ref.seq)))).toBe(true)
      const projection = projectShutterContext(f.source.surface, f.source.capture.firstManagedRawBoundary, seq => readShutterProjectionSource(f.source.rawPrefix[seq]!))
      const projectedPrefix = projection.nodes.findIndex(node => node.seq === prefix.seq)
      const block = projection.blocks.find(item => item.blockNumber === 1)!
      expect(projectedPrefix).toBeGreaterThanOrEqual(0)
      expect(projectedPrefix).toBeLessThan(block.messageIndices[0]!)
      const [range] = readShutterSourceRanges(f.source.surface, projection, [{ blockNumber: 1, hash: first.block.hash,
        representation: 'raw', rawSourceSeqs: first.sources.raw.map(ref => ref.seq), receiptSeq: null }], f.source.rawPrefix)
      expect(range!.modelMessageIndices).toEqual(block.messageIndices)
      expect(range!.surfaceSourceSeqs).toEqual(first.sources.raw.map(ref => ref.seq))
      expect(f.changes.filter(change => change.kind === 'replacement-receipt')).toHaveLength(3)
      expect(f.observed.at(-1)).toMatchObject({ pending: 0, receipts: 3, completed: 1, after: { kind: 'after' } })
      const result = await f.readers.fetchBlock({ number: 1, detail: 'raw' })
      if (result.detail !== 'raw') throw new Error('Expected actual original archive')
      expect(result.messages.every(message => !f.initialMetadata.some(event => event.seq === message.seq))).toBe(true)
      expect(result.messages.some(message => message.seq > first.block.startTagSeq! && message.seq < first.block.endTagSeq!)).toBe(true)
      expect(f.faults).toEqual([])
    } finally { await f.dispose() }
  })

  it('runs both installed tool schemas against the actual calling agent published reader without exposing its lifecycle', async () => {
    const f = await archiveReaderFixture('archive-tools')
    const consumer = f.ctx.inject(['tools'], ctx => {
      registerRetrievalTools(ctx, agent => {
        if (agent !== f.handle.agent || f.owner.readRuntime() !== f.readers) throw new Error('No published archive reader for this calling agent')
        return f.readers
      })
    })
    try {
      await consumer.await()
      const signal = new AbortController().signal
      const raw = await executeTool(f.ctx, { agent: f.handle.agent, name: 'fetch_block', arguments: { number: 3, detail: 'raw' }, signal })
      expect(raw.isError).toBe(false)
      const fetched = JSON.parse(raw.content.filter(part => part.type === 'text').map(part => part.text).join(''))
      expect(fetched.source).toMatchObject({ number: 3, sessionId: f.handle.agent.id, hash: Buffer.alloc(32, 3).toString('base64url') })
      expect(fetched.messages.some((message: { content: { type: string; text?: string }[] }) => message.content.some(part => part.text?.includes('original 3 content')))).toBe(true)
      const search = await executeTool(f.ctx, { agent: f.handle.agent, name: 'search_block', arguments: { query: 'original', limit: 1 }, signal })
      expect(search.isError).toBe(false)
      const found = JSON.parse(search.content.filter(part => part.type === 'text').map(part => part.text).join(''))
      expect(found.matches).toHaveLength(1); expect(found.matches[0].minimal).toBe(`minimal ${found.matches[0].source.number - 1}`)
      const missingAgent = await executeTool(f.ctx, { name: 'fetch_block', arguments: { number: 1, detail: 'raw' }, signal })
      expect(missingAgent.isError).toBe(true)
      expect(missingAgent.content).toEqual([{ type: 'text', text: expect.stringContaining('calling agent') }])
      expect(f.owner.readRuntime()).toBe(f.readers); expect(f.faults).toEqual([])
    } finally { try { await consumer.dispose() } finally { await f.dispose() } }
  })

  it('fetches every accepted representation including hidden, preserves originals and cold-reads only requested text', async () => {
    const f = await archiveReaderFixture()
    try {
      const body = canonicalJson(f.events), requests = f.adapter.requests.length
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'), capture = vi.spyOn(f.binding.store, 'captureContext')
      const measure = vi.spyOn(f.meter, 'inspect'), payloads = vi.spyOn(f.binding.store, 'readPayloads')
      for (const number of [1, 2, 3]) {
        const result = await f.archive.fetchBlock({ number, detail: 'raw' })
        if (result.detail !== 'raw') throw new Error('Expected complete original archive messages')
        expect(result.source).toMatchObject({ sessionId: f.handle.agent.id, number, hash: Buffer.alloc(32, number).toString('base64url') })
        expect(result.messages.some(message => message.content.some(part => part.type === 'text' && part.text.includes(`original ${number} content`)))).toBe(true)
        expect(result.messages.some(message => message.content.some(part => part.type === 'text' && part.text.includes('<shutter_block_start:')))).toBe(false)
        expect(await f.archive.fetchBlock({ number, hash: result.source.hash, detail: 'minimal' })).toMatchObject({ text: `minimal ${number - 1}` })
        expect(await f.archive.fetchBlock({ hash: result.source.hash.slice(0, 8), detail: 'reduced' })).toMatchObject({ text: `reduced ${number - 1}` })
      }
      expect(open).toHaveBeenCalledTimes(3)
      expect(payloads).toHaveBeenCalledTimes(6)
      expect(payloads.mock.calls.every(([input]) => input.payloadIds.length === 1)).toBe(true)
      expect(capture).not.toHaveBeenCalled(); expect(measure).not.toHaveBeenCalled()
      expect(canonicalJson(f.events)).toBe(body); expect(f.adapter.requests).toHaveLength(requests)
      expect(f.faults).toEqual([])
    } finally { await f.dispose() }
  })

  it('builds all documents from one public read, batches only top-k minimal bodies and reuses exact corpus identities', async () => {
    const f = await archiveReaderFixture('archive-search')
    try {
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open'), payloads = vi.spyOn(f.binding.store, 'readPayloads')
      const select = vi.spyOn(f.binding.store, 'readArchiveSelection')
      const first = await f.archive.searchBlocks({ query: 'original', limit: 1 })
      expect(first.matches).toHaveLength(1)
      expect(first.matches[0]!.minimal).toBe(`minimal ${first.matches[0]!.source.number - 1}`)
      expect([...first.matches[0]!.window.text].length).toBeLessThanOrEqual(50)
      expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
      expect(payloads).toHaveBeenCalledTimes(1); expect(payloads.mock.calls[0]![0].payloadIds).toHaveLength(1)
      open.mockClear(); payloads.mockClear()
      const second = await f.archive.searchBlocks({ query: 'original', limit: 5 })
      expect(second.matches.map(match => match.source.number).sort()).toEqual([1, 2, 3])
      expect(open).not.toHaveBeenCalled()
      expect(payloads).toHaveBeenCalledTimes(1); expect(payloads.mock.calls[0]![0].payloadIds).toHaveLength(3)
      const selected: ArchiveSelection = await select.mock.results[1]!.value
      if (selected.kind !== 'search') throw new Error('Expected actual SQL archive search')
      expect(selected.blocks.every(block => block.sources.kind === 'not-requested')).toBe(true)
      payloads.mockClear(); expect(await f.archive.searchBlocks({ query: 'never_found_here' })).toEqual({ matches: [] })
      expect(payloads).not.toHaveBeenCalled()
      await expect(f.archive.searchBlocks({ query: '"unterminated' })).rejects.toThrow('Invalid search query')
      expect((await f.archive.searchBlocks({ query: 'original' })).matches).toHaveLength(3)
      await expect(f.archive.fetchBlock({ number: 1, hash: Buffer.alloc(32, 99).toString('base64url'), detail: 'raw' })).rejects.toThrow('No matching')
      expect((await f.archive.fetchBlock({ number: 3, detail: 'minimal' }))).toMatchObject({ text: 'minimal 2' })
      expect(f.faults).toEqual([])
    } finally { await f.dispose() }
  })

  it('does not let a cancelled queued search expose a later cut before its actual predecessor, while another corpus progresses', async () => {
    const f = await archiveReaderFixture('archive-tail'), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let other: Awaited<ReturnType<typeof archiveReaderFixture>> | undefined
    let first: ReturnType<typeof f.archive.searchBlocks> | undefined, third: typeof first
    try {
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), select = vi.spyOn(f.binding.store, 'readArchiveSelection')
      let reads = 0
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args), read = handle.read.bind(handle)
        handle.read = async (...parameters) => {
          const value = await read(...parameters)
          if (++reads === 1) { entered.resolve(); await deliver.promise }
          return value
        }
        return handle
      })
      first = f.archive.searchBlocks({ query: 'original' })
      await Promise.race([entered.promise, first.then(() => { throw new Error('Search exited before its original read gate') })])
      const caller = new AbortController(), reason = new Error('queued caller stopped')
      const second = f.archive.searchBlocks({ query: 'original' }, caller.signal)
      caller.abort(reason); await expect(second).rejects.toBe(reason)
      third = f.archive.searchBlocks({ query: 'original' })
      const later = pending(third)
      other = await archiveReaderFixture('archive-other-corpus', f.index)
      expect((await other.archive.searchBlocks({ query: 'original' })).matches).toHaveLength(3)
      expect(select).toHaveBeenCalledTimes(1); expect(later.settled).toBe(false)
      deliver.resolve()
      expect((await first).matches).toHaveLength(3); expect((await third).matches).toHaveLength(3)
      expect(select).toHaveBeenCalledTimes(2); expect(reads).toBe(1)
      expect(f.faults).toEqual([]); expect(other.faults).toEqual([])
    } finally {
      deliver.resolve(); await Promise.allSettled([first, third])
      try { await other?.dispose() } finally { await f.dispose() }
    }
  })

  it('keeps an issued public read and its Pin until true exit while caller cancellation and Binding drain finish separately', async () => {
    const f = await archiveReaderFixture('archive-cancel'), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let execution: ReturnType<typeof f.archive.fetchBlock> | undefined
    try {
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), storeClose = vi.spyOn(f.binding.store, 'close')
      const borrowed = vi.spyOn(f.binding, 'borrowSource')
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args), read = handle.read.bind(handle)
        handle.read = async (...parameters) => { const value = await read(...parameters); entered.resolve(); await deliver.promise; return value }
        return handle
      })
      const caller = new AbortController(), reason = new Error('fetch waiter stopped')
      execution = f.archive.fetchBlock({ number: 1, detail: 'raw' }, caller.signal)
      await Promise.race([entered.promise, execution.then(() => { throw new Error('Fetch exited before its original read gate') })])
      const pin = borrowed.mock.results[0]!.value, returned = pending(pin.released)
      caller.abort(reason); await expect(execution).rejects.toBe(reason)
      const closing = f.binding.drain(), closed = pending(closing)
      expect(returned.settled).toBe(false); expect(closed.settled).toBe(false); expect(storeClose).not.toHaveBeenCalled()
      deliver.resolve()
      expect((await closing).release).toBe('released')
      expect(returned.settled).toBe(true); expect(storeClose).toHaveBeenCalledTimes(1)
      expect(f.faults).toEqual([])
    } finally { deliver.resolve(); await Promise.allSettled([execution]); await f.dispose() }
  })

  it('seals the fixed text reader after consume and joins a cold read even if the consumer did not await it', async () => {
    const f = await archiveReaderFixture('archive-payload-scope'), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let execution: Promise<string> | undefined
    let escaped: ((input: ReadPayloads) => Promise<readonly PayloadValue[]>) | undefined
    let payloadId: string | undefined
    try {
      const original = f.binding.store.readPayloads.bind(f.binding.store), open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const cold = vi.spyOn(f.binding.store, 'readPayloads').mockImplementation(async input => {
        const result = await original(input); entered.resolve(); await deliver.promise; return result
      })
      const borrow = vi.spyOn(f.binding, 'borrowSource')
      execution = f.intake.withArchiveSelection({ kind: 'fetch', number: blockNumber(3), detail: 'minimal' }, async ({ selection }, read) => {
        if (selection.kind !== 'fetch' || selection.block?.summary === null || selection.block === null) throw new Error('Missing real hidden summary')
        escaped = read; payloadId = selection.block.summary.minimalPayloadId
        expect(() => read({ payloadIds: [selection.block!.summary!.auditPayloadId] })).toThrow('outside its fixed summary')
        void read({ payloadIds: [payloadId] })
        return 'consumer returned'
      }, new AbortController().signal)
      await Promise.race([entered.promise, execution.then(() => { throw new Error('Source exited before issued cold read') })])
      const result = pending(execution), returned = pending(borrow.mock.results[0]!.value.released)
      expect(result.settled).toBe(false); expect(returned.settled).toBe(false)
      expect(() => escaped!({ payloadIds: [payloadId!] })).toThrow('escaped its actual operation')
      expect(cold).toHaveBeenCalledTimes(1); expect(open).not.toHaveBeenCalled()
      deliver.resolve(); expect(await execution).toBe('consumer returned')
      expect(returned.settled).toBe(true); expect(f.faults).toEqual([])
    } finally { deliver.resolve(); await Promise.allSettled([execution]); await f.dispose() }
  })

  it('returns an old queued Binding without recapturing through a new published generation, then rebuilds only its new corpus', async () => {
    const f = await archiveReaderFixture('archive-generation'), entered = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>()
    let first: ReturnType<typeof f.archive.searchBlocks> | undefined, queued: typeof first
    try {
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), select = vi.spyOn(f.binding.store, 'readArchiveSelection')
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await original(...args), read = handle.read.bind(handle)
        handle.read = async (...parameters) => { const value = await read(...parameters); entered.resolve(); await deliver.promise; return value }
        return handle
      })
      first = f.archive.searchBlocks({ query: 'original' }); void first.catch(() => {})
      await Promise.race([entered.promise, first.then(() => { throw new Error('Search missed its public read gate') })])
      queued = f.archive.searchBlocks({ query: 'original' }); void queued.catch(() => {})
      const closing = f.binding.drain(), closed = pending(closing)
      expect(closed.settled).toBe(false); expect(select).toHaveBeenCalledTimes(1)
      deliver.resolve(); expect((await closing).release).toBe('released')
      await expect(first).rejects.toThrow(); await expect(queued).rejects.toThrow()
      expect(select).toHaveBeenCalledTimes(1)
      await expect(f.archive.fetchBlock({ number: 1, detail: 'minimal' })).rejects.toThrow()
      await expect(f.archive.searchBlocks({ query: 'original' })).rejects.toThrow()
      const fresh = await f.remountArchive()
      const corpus = f.index.borrowCorpus(fresh.binding.token)
      expect(corpus.readIndexed()).toEqual([])
      open.mockClear()
      expect((await fresh.archive.searchBlocks({ query: 'original' })).matches).toHaveLength(3)
      expect(open).toHaveBeenCalledExactlyOnceWith(f.handle.agent.id, 'read')
      expect(corpus.readIndexed()).toHaveLength(3)
      expect(f.owner.readRuntime()).toBe(fresh.readers)
      expect(f.faults).toEqual([])
    } finally { deliver.resolve(); await Promise.allSettled([first, queued]); await f.dispose() }
  })

  it('drops an actually used old corpus before Binding handoff and leaves another corpus usable', async () => {
    const f = await archiveReaderFixture('archive-retirement')
    let other: Awaited<ReturnType<typeof archiveReaderFixture>> | undefined
    try {
      const old = f.index.borrowCorpus(f.binding.token)
      const expected = await f.archive.searchBlocks({ query: 'original' })
      other = await archiveReaderFixture('archive-retirement-other', f.index)
      const expectedOther = await other.archive.searchBlocks({ query: 'original' })
      expect(old.readIndexed()).toHaveLength(3)
      expect((await f.binding.drain()).release).toBe('released')
      expect(() => old.readIndexed()).toThrow('retired')
      expect(await other.archive.searchBlocks({ query: 'original' })).toEqual(expectedOther)
      const fresh = await f.remountArchive()
      expect(f.index.borrowCorpus(fresh.binding.token).readIndexed()).toEqual([])
      expect(await fresh.archive.searchBlocks({ query: 'original' })).toEqual(expected)
      expect(f.faults).toEqual([]); expect(other.faults).toEqual([])
    } finally { try { await other?.dispose() } finally { await f.dispose() } }
  })

  it('joins a cancelled sent native search before Pin return, then waits for the actual corpus drop acknowledgement', async () => {
    const native = await archiveNativeFixture()
    let f: Awaited<ReturnType<typeof archiveReaderFixture>> | undefined
    let execution: Promise<unknown> | undefined, closing: ReturnType<NonNullable<typeof f>['binding']['drain']> | undefined
    try {
      f = await archiveReaderFixture('archive-native-cancel', native.index)
      const borrow = vi.spyOn(f.binding, 'borrowSource'), payloads = vi.spyOn(f.binding.store, 'readPayloads')
      const controller = new AbortController(), reason = new Error('sent search waiter stopped')
      execution = f.archive.searchBlocks({ query: 'original' }, controller.signal)
      await Promise.race([native.waitReply('search'), execution.then(() => { throw new Error('Search exited before native response gate') })])
      const returned = pending(borrow.mock.results[0]!.value.released)
      controller.abort(reason); await expect(execution).rejects.toBe(reason)
      closing = f.binding.drain(); const closed = pending(closing)
      expect(returned.settled).toBe(false); expect(closed.settled).toBe(false); expect(payloads).not.toHaveBeenCalled()
      await native.permit(1); await native.waitReply('drop-corpus')
      // The real Rust reply has now exited the source operation. Rust also really removed
      // the RAM corpus, but this Binding still owns its unacknowledged protocol operation.
      expect(returned.settled).toBe(true); expect(closed.settled).toBe(false)
      const events = await native.read()
      expect(events.filter(event => event.kind === 'request')).toHaveLength(2)
      await native.permit(2)
      expect((await closing).release).toBe('released')
      expect(payloads).not.toHaveBeenCalled(); expect(f.faults).toEqual([])
    } finally {
      await native.permit(999); await Promise.allSettled([execution, closing])
      try { await f?.dispose() } finally { await native.close() }
    }
  })

  it.each([['fetch', 'fulfilled'], ['search', 'fulfilled'], ['fetch', 'rejected'], ['search', 'rejected']] as const)('%s preserves original read failure independently from a %s public close proof', async (entry, proof) => {
    const f = await archiveReaderFixture('archive-source-failure-' + entry + '-' + proof)
    const readError = new Error('public original read failed after actual read'), closeError = new Error('public close rejected after actual delegate close')
    try {
      const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), borrowed = vi.spyOn(f.binding, 'borrowSource')
      let actuallyClosed = false
      vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementationOnce(async (...args) => {
        const handle = await original(...args), read = handle.read.bind(handle), close = handle.close.bind(handle)
        handle.read = async (...parameters) => { await read(...parameters); throw readError }
        handle.close = async () => { await close(); actuallyClosed = true; if (proof === 'rejected') throw closeError }
        return handle
      })
      const operation = entry === 'fetch' ? f.archive.fetchBlock({ number: 1, detail: 'raw' }) : f.archive.searchBlocks({ query: 'original' })
      const rejected = await operation.then(() => { throw new Error('Broken original read succeeded') }, cause => cause)
      if (proof === 'rejected') {
        expect(rejected).toBeInstanceOf(AggregateError)
        expect(rejected.errors).toEqual([readError, closeError]); expect(rejected.cause).toBe(readError)
      } else expect(rejected).toBe(readError)
      expect(actuallyClosed).toBe(true)
      await borrowed.mock.results[0]!.value.released
      expect(f.faults).toEqual([rejected])
      if (proof === 'rejected') {
        expect(f.owner.readRuntime()).toBeUndefined()
        await expect(f.archive.fetchBlock({ number: 1, detail: 'minimal' })).rejects.toThrow('draining')
      } else await expect(f.archive.fetchBlock({ number: 1, detail: 'minimal' })).rejects.toBe(readError)
      const closure = await f.binding.drain()
      expect(closure.release).toBe(proof === 'rejected' ? 'unproven' : 'released')
      if (proof === 'rejected') {
        expect(closure.errors).toContain(closeError)
        await expect(f.remountArchive()).rejects.toThrow('occupied')
      }
      await f.dispose()
      expect((await f.owner.closed).release).toBe(proof === 'rejected' ? 'unproven' : 'released')
      const faults = getStorageFaultRetention().read({ canonicalRoot: f.paths.canonicalRoot })
      if (proof === 'rejected') {
        expect(faults.some(fault => fault.source === 'binding-drain')).toBe(true)
        await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      } else {
        expect(faults).toEqual([])
        const guard = (await tryAcquireTargetGuard(f.paths, true))!; await guard.release()
      }
      // Even private knowledge that the delegate closed cannot upgrade rejected public close.
      // Real held FD/GC/process-exit evidence is also exercised by the archive Pin child modes.
    } finally { await f.dispose() }
  })
})
