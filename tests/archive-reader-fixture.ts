import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { expect } from 'vitest'
import { applicationDriverFixture } from './application-driver-fixture.js'
import { duringApplicationRequest } from './application-request-fixture.js'
import { SearchIndex } from '../src/retrieval/search-index.js'
import { SessionArchiveReader } from '../src/retrieval/context-retrieval.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { rawCut, rawSeq } from '../src/storage/primitives.js'

/** Actual initialized source, real driver receipts/after, public alignment and published
 * methods. Only summary/decision model observations come from the existing fixture. This
 * component composition is separate from the production Startup/recovery integration. */
export async function archiveReaderFixture(id = 'archive-reader', sharedIndex?: SearchIndex, withInitialMetadata = false) {
  const f = await applicationDriverFixture(['reduced', 'minimal', 'hidden'], id, withInitialMetadata)
  const index = sharedIndex ?? new SearchIndex(nativeArtifacts.search)
  const archive = new SessionArchiveReader({ binding: f.binding, intake: f.intake, index })
  try {
    await duringApplicationRequest(f, position => f.driver.run(f.intake, f.controls, f.d, position, undefined, undefined))
    expect((await f.binding.store.readPendingApplications({ decisionActivityId: f.d })).applications).toEqual([])
    expect(await f.ctx.sessions.flush(f.handle.agent.session)).toBe(true)
    async function publish(binding: typeof f.binding, intake: typeof f.intake, reader: SessionArchiveReader) {
      // One protected capture supplies this bootstrap's public prefix; no second body read or
      // fabricated publication gate is used. Pin/Native source responsibility remains real.
      const source = await intake.capture(f.controls, [])
      const refs = await binding.ordered.captureCurrent(() => binding.store.readRawRefs({ fromSeq: rawSeq(0), toSeq: rawCut(source.rawPrefix.length) }))
      expect(source.rawPrefix.map(event => canonicalJsonHash(event).hash)).toEqual(refs.map(ref => ref.eventHash))
      binding.assertCurrent()
      if (f.handle.agent.session.seq !== source.rawPrefix.length || f.faults.length !== 0) throw new Error('Archive publication lost its aligned source')
      binding.publishRuntime(reader)
      return reader
    }
    const readers = await publish(f.binding, f.intake, archive)
    return { ...f, index, archive, readers,
      async remountArchive() {
        const next = await f.remount(), reader = new SessionArchiveReader({ binding: next.binding, intake: next.intake, index })
        return { ...next, archive: reader, readers: await publish(next.binding, next.intake, reader) }
      },
      async dispose() { try { await f.close() } finally { if (sharedIndex === undefined) await index.dispose() } } }
  } catch (cause: unknown) {
    const outcomes = await Promise.allSettled([f.close()])
    if (sharedIndex === undefined) outcomes.push(...await Promise.allSettled([index.dispose()]))
    const errors = outcomes.flatMap(value => value.status === 'rejected' ? [value.reason] : [])
    if (errors.length !== 0) throw new AggregateError([cause, ...errors], 'Archive fixture and cleanup failed')
    throw cause
  }
}
