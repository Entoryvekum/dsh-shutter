import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { activityId, blockNumber, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { SESSION_NEEDS_RECOVERY, SESSION_READ_NOT_INITIALIZED } from '../../src/storage/core/store-types.js'
import { archiveReaderFixture } from '../archive-reader-fixture.js'
import { offlineSessionFixture, offlineFileBytes, expectOfflineGuardAvailable } from './offline-session-fixture.js'
import type { RawRef, RawRefRange } from '../../src/storage/core/source-types.js'

const { withOfflineSessionReader, SESSION_SOURCE_NOT_READY } = await import(new URL('../../dist/storage/core/offline-session-read.js', import.meta.url).href) as typeof import('../../src/storage/core/offline-session-read.js')
const { SessionReadStore } = await import(new URL('../../dist/storage/session-read-store.js', import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const { getStorageFaultRetention } = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

/** Real existing SQL/JSONL and real read-only workers. These queries do not generate,
 * resume, reconstruct, adopt prices or certify Native facts supplied by another fixture. */
describe('aligned offline product read scope', () => {
  it('queries real product domains after exactly one public read and preserves SQL/persistence bytes', async () => {
    const f = await offlineSessionFixture(270), before = await offlineFileBytes(f.directory)
    const original = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence)
    let reads = 0, closes = 0
    const observed: ReturnType<typeof SessionReadStore.open>[] = [], refs: RawRefRange[] = [], anchors: Promise<RawRef | null>[] = []
    const open = SessionReadStore.open.bind(SessionReadStore)
    vi.spyOn(SessionReadStore, 'open').mockImplementation(options => {
      const reader = open(options)
      if (options.guard.paths.canonicalRoot === f.root && options.guard.paths.sessionId === f.specification.sessionId) {
        observed.push(reader) // Register the actual reader before observing its own methods.
        const raw = reader.readRawRefs.bind(reader), anchor = reader.readRecoveryAnchor.bind(reader)
        vi.spyOn(reader, 'readRawRefs').mockImplementation(range => { refs.push(structuredClone(range)); return raw(range) })
        vi.spyOn(reader, 'readRecoveryAnchor').mockImplementation(input => { const actual = anchor(input); anchors.push(actual); return actual })
      }
      return reader
    })
    vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      const reader = await original(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
      reader.read = async (...parameters) => { reads++; return read(...parameters) }
      reader.close = async () => { closes++; await close() }
      return reader
    })
    try {
      const result = await withOfflineSessionReader(f.ctx, f.specification, async reader => {
        const overview = await reader.readOverview(), blocks = await reader.readBlocks({ afterNumber: null, limit: 2 })
        const block = await reader.readBlock({ number: blockNumber(1) })
        const archive = await reader.readArchiveSelection({ rawEnd: rawCut(f.events.length), selection: { kind: 'fetch', number: blockNumber(1), detail: 'raw' } })
        const selection = { rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(f.events.length) }, afterStartActivityId: null, limit: 2, openTaskStartActivityIds: [] }
        const summary = await reader.readSummaryTasks(selection), decision = await reader.readDecisionTasks(selection)
        await expect(reader.readCallDetails({ kind: 'call', startActivityId: activityId(999_999) })).rejects.toThrow()
        expect(await reader.readOverview()).toEqual(overview)
        return { overview, blocks, block, archive, summary, decision }
      })
      expect(result.overview.sessionId).toBe(f.specification.sessionId)
      expect(result.blocks.blocks).toHaveLength(1); expect(result.block?.blockNumber).toBe(1)
      expect(result.archive).toMatchObject({ kind: 'fetch', block: null }) // Open raw is not an archive.
      expect(result.summary.items).toEqual([]); expect(result.decision.items).toEqual([])
      expect(reads).toBe(1); expect(closes).toBe(1)
      expect(anchors).toHaveLength(1)
      expect(refs).toEqual([
        { fromSeq: 0, toSeq: 128 }, { fromSeq: 128, toSeq: 256 }, { fromSeq: 256, toSeq: f.events.length },
      ])
      expect(await offlineFileBytes(f.directory)).toEqual(before)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
      await expectOfflineGuardAvailable(f.paths)
      expect(observed).toHaveLength(1)
      expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })

  it('uses the genuine accepted driver receipt as an anchor and compares only its later raw suffix', async () => {
    const f = await archiveReaderFixture('offline-products-real-anchor')
    try {
      const beforeSuffix = f.handle.agent.session.seq
      for (const text of ['first actual suffix', 'second actual suffix']) f.handle.agent.session.append('user/message',
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
      await f.intake.receivedRaw
      const expected = await f.binding.ordered.captureCurrent(() => f.binding.store.readOverview())
      const identity = await f.binding.store.readIdentity()
      expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
      const rawEnd = f.handle.agent.session.seq
      expect((await f.binding.drain()).release).toBe('released')
      await f.handle.dispose(); expect((await f.owner.closed).release).toBe('released')
      expect(f.ctx.agents.get(f.handle.agent.id)).toBeUndefined()
      const observed: ReturnType<typeof SessionReadStore.open>[] = [], refs: RawRefRange[] = [], anchors: Promise<RawRef | null>[] = []
      const open = SessionReadStore.open.bind(SessionReadStore)
      vi.spyOn(SessionReadStore, 'open').mockImplementation(options => {
        const reader = open(options)
        if (options.guard.paths.canonicalRoot === f.paths.canonicalRoot && options.guard.paths.sessionId === f.handle.agent.id) {
          observed.push(reader) // The real returned reader owns the original ACK/exit proof.
          const raw = reader.readRawRefs.bind(reader), anchor = reader.readRecoveryAnchor.bind(reader)
          vi.spyOn(reader, 'readRawRefs').mockImplementation(range => { refs.push(structuredClone(range)); return raw(range) })
          vi.spyOn(reader, 'readRecoveryAnchor').mockImplementation(input => { const actual = anchor(input); anchors.push(actual); return actual })
        }
        return reader
      })
      try {
        const actual = await withOfflineSessionReader(f.ctx, { storageRoot: f.paths.canonicalRoot,
          sessionId: f.handle.agent.id, meterSignature: identity.meterSignature }, reader => reader.readOverview())
        expect(actual).toEqual(expected)
        expect(anchors).toHaveLength(1)
        const receipt = await anchors[0]!
        expect(receipt).not.toBeNull()
        expect(refs).toEqual([{ fromSeq: receipt!.seq + 1, toSeq: rawEnd }])
        // The real request also appends its assistant/step-end after the receipt.
        // The offline comparison includes that genuine tail as well as our two appends.
        expect(receipt!.seq).toBeLessThan(beforeSuffix)
        expect(beforeSuffix - receipt!.seq - 1).toBe(2)
        expect(rawEnd - beforeSuffix).toBe(2)
        expect(rawEnd - receipt!.seq - 1).toBe(4)
        expect(observed).toHaveLength(1)
        expect(await observed[0]!.closed).toEqual({ release: 'released', errors: [] })
      } finally { vi.restoreAllMocks() }
    } finally { await f.dispose() }
  })

  it.each(['different', 'ahead', 'behind'] as const)('refuses a %s public prefix without invoking a product query or retaining healthy resources', async mode => {
    const f = await offlineSessionFixture(4, mode === 'different')
    try {
      if (mode === 'ahead') await f.appendDurableOnly()
      if (mode === 'behind') await f.appendSqlOnly()
      const consume = vi.fn(reader => reader.readOverview())
      await expect(withOfflineSessionReader(f.ctx, f.specification, consume)).rejects.toMatchObject({ code: SESSION_NEEDS_RECOVERY })
      expect(consume).not.toHaveBeenCalled()
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
      await expectOfflineGuardAvailable(f.paths)
    } finally { await f.dispose() }
  })

  it.each([
    { name: 'Error', A: new Error('actual product consumer failure') },
    { name: 'undefined', A: undefined },
  ])('propagates the product query’s original $name rejection while fulfilled physical cleanup releases its guard', async ({ A }) => {
    const f = await offlineSessionFixture()
    try {
      await expect(withOfflineSessionReader(f.ctx, f.specification, async reader => { await reader.readOverview(); throw A })).rejects.toBe(A)
      expect(getStorageFaultRetention().read({ canonicalRoot: f.root })).toEqual([])
      await expectOfflineGuardAvailable(f.paths)
      expect((await withOfflineSessionReader(f.ctx, f.specification, reader => reader.readBlock({ number: blockNumber(99) })))).toBeUndefined()
    } finally { await f.dispose() }
  })

  it('cancels only a waiter while the issued public read and lexical close still own the guard', async () => {
    const f = await offlineSessionFixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const open = f.ctx.sessionPersistence.open.bind(f.ctx.sessionPersistence), caller = new AbortController(), A = new Error('offline product waiter cancelled')
    let actual: Promise<unknown> | undefined, closeCalls = 0
    vi.spyOn(f.ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      const reader = await open(...args), read = reader.read.bind(reader), close = reader.close.bind(reader)
      reader.read = async (...parameters) => { const result = await read(...parameters); entered.resolve(); await release.promise; return result }
      reader.close = async () => { closeCalls++; await close() }
      return reader
    })
    try {
      const consume = vi.fn(reader => reader.readOverview())
      actual = withOfflineSessionReader(f.ctx, f.specification, consume, caller.signal)
      const waiting = waitForExecution(actual, caller.signal)
      await Promise.race([entered.promise, actual.then(() => { throw new Error('Actual product public-read gate was bypassed') })])
      caller.abort(A); await expect(waiting).rejects.toBe(A)
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      expect(closeCalls).toBe(0); expect(consume).not.toHaveBeenCalled()
      release.resolve(); await expect(actual).rejects.toBe(A)
      expect(closeCalls).toBe(1); expect(consume).not.toHaveBeenCalled()
      await expectOfflineGuardAvailable(f.paths)
    } finally { release.resolve(); await actual?.catch(() => undefined); vi.restoreAllMocks(); await f.dispose() }
  })

  it('does not create absent management files or bypass a live unpublished Agent', async () => {
    const f = await offlineSessionFixture()
    try {
      const absent = join(f.directory, 'no-management')
      await expect(withOfflineSessionReader(f.ctx, { ...f.specification, storageRoot: absent }, reader => reader.readOverview()))
        .rejects.toMatchObject({ code: SESSION_READ_NOT_INITIALIZED })
      await expect(lstat(absent)).rejects.toMatchObject({ code: 'ENOENT' })
      const handle = await f.ctx.agents.resume({ resumeSessionId: f.specification.sessionId })
      try {
        const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
        expect(() => withOfflineSessionReader(f.ctx, f.specification, reader => reader.readOverview()))
          .toThrowError(expect.objectContaining({ code: SESSION_SOURCE_NOT_READY }))
        expect(open).not.toHaveBeenCalled()
      } finally { vi.restoreAllMocks(); await handle.dispose() }
    } finally { await f.dispose() }
  })
})
