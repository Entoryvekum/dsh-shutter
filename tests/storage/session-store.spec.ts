import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { linkRejectedEntry } from './fixtures/rejected-entry-link.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { waitForExecution } from '../../src/runtime/execution.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, rawCut, rawSeq } from '../../src/storage/primitives.js'
import { SESSION_READS } from '../../src/storage/core/schema.js'
import type { HeldTargetGuard, StoreCommit } from '../../src/storage/core/store-types.js'
import type { RawRefRange } from '../../src/storage/core/source-types.js'
import type { SessionStore as SessionStoreType } from '../../src/storage/session-store.js'
import { createFoundationFixture } from './fixture.js'

// The production worker URL is relative to this built sibling, including in an npm package.
// Typechecking only resolves the source contract; a clean typecheck never needs generated dist files.
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const resources: SessionStoreType[] = [], directories: string[] = []
afterEach(async () => {
  const closures = await Promise.all(resources.splice(0).map(resource => resource.close()))
  for (const closure of closures) expect(closure.release).toBe('released')
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
async function fixture(create = true) {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-store-')); directories.push(directory)
  const root = await materializeStorageRoot(directory), paths = sessionPaths(root, 'owner')
  if (create) createFoundationFixture(paths)
  // This isolates the SQL/worker boundary. Actual kernel guard + DSH owner/pin integration is a separate formal chain.
  const guard: HeldTargetGuard = Object.freeze({ paths, assertHeld() {} })
  function open(onCommitted?: (change: StoreCommit) => void, meterSignature = 'fixture-meter') {
    const store = SessionStore.open({ guard, meterSignature, ...(onCommitted === undefined ? {} : { onCommitted }) })
    resources.push(store)
    return store
  }
  function inspect<T>(read: (database: DatabaseSync) => T): T {
    const database = new DatabaseSync(paths.databasePath, { readOnly: true })
    try { return read(database) } finally { database.close() }
  }
  return { directory, paths, open, inspect }
}

describe('actual foundation worker domain transactions', () => {
  it('commits independent choices, rolls back conflicting references, and resumes a real silence once', async () => {
    const f = await fixture(), commits: StoreCommit[] = []
    const store = f.open(change => { commits.push(change) })
    expect(store.paths).toEqual(f.paths)
    expect(await store.ready).toEqual({ sessionId: 'owner', meterSignature: 'fixture-meter', parentSessionId: null, enrollmentActivityId: null })
    expect(await store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: null })
    const [first, second] = await Promise.all([store.acceptSilence({ referenceTaskStartActivityId: null, reason: 'failed' }),
      store.acceptSilence({ referenceTaskStartActivityId: null, reason: 'failed' })])
    expect(first.activityId).toBeLessThan(second.activityId)
    expect(await store.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction: second })
    await expect(store.acceptResume({ resumesActivityId: first.activityId, reason: null })).rejects.toThrow('current silence')
    await expect(store.acceptSilence({ referenceTaskStartActivityId: activityId(999), reason: 'bad source' }))
      .rejects.toMatchObject({ message: 'Instruction has the wrong source type', name: 'DomainCommandRejected' })
    expect(f.inspect(database => database.prepare('SELECT count(*) AS n FROM activities').get()!.n)).toBe(2)
    expect(commits).toHaveLength(2)
    const [resume, same] = await Promise.all([store.acceptResume({ resumesActivityId: second.activityId, reason: null }),
      store.acceptResume({ resumesActivityId: second.activityId, reason: null })])
    expect(same).toEqual(resume)
    expect(commits).toHaveLength(3)
    await expect(store.acceptResume({ resumesActivityId: second.activityId, reason: 'different completion' })).rejects.toThrow('Conflicting')
    expect(await store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: resume })
    const later = await store.acceptSilence({ referenceTaskStartActivityId: null, reason: { b: 2, a: 1.5 } })
    expect(await store.acceptResume({ resumesActivityId: second.activityId, reason: null })).toEqual(resume)
    expect(await store.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction: later })
    expect(commits).toHaveLength(4)
    const closing = store.close()
    expect(store.close()).toBe(closing)
    expect(await closing).toEqual({ release: 'released', errors: [] })
    await expect(store.readIdentity()).rejects.toThrow('closing')
    const reopened = f.open()
    await reopened.ready
    expect(await reopened.readMaintenanceMode()).toEqual({ mode: 'silenced', instruction: later })
  })

  it('notifies only after the committed instruction is visible to an independent SQLite reader', async () => {
    const f = await fixture(), committed: number[] = []
    const store = f.open(change => {
      expect(f.inspect(database => database.prepare('SELECT activityId FROM maintenance_instructions WHERE activityId=?').get(change.activityId))).toBeDefined()
      committed.push(change.activityId)
    })
    await store.ready
    const accepted = await store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })
    expect(committed).toEqual([accepted.activityId])
  })

  it('cancels a waiter before ready while the exact accepted request still commits and drains once', async () => {
    const f = await fixture(), store = f.open(), caller = new AbortController()
    const actual = store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })
    const waiting = waitForExecution(actual, caller.signal)
    caller.abort(new Error('caller detached'))
    await expect(waiting).rejects.toThrow('caller detached')
    const closing = store.close()
    expect(await actual).toMatchObject({ kind: 'silence' })
    expect(await closing).toEqual({ release: 'released', errors: [] })
    expect(f.inspect(database => database.prepare('SELECT count(*) AS n FROM maintenance_instructions').get()!.n)).toBe(1)
  })

  it('rejects bad JSON before issuing work and bounds raw lookups to the requested indexed range', async () => {
    const f = await fixture(), raw = new DatabaseSync(f.paths.databasePath)
    try {
      raw.exec('PRAGMA foreign_keys=ON')
      for (const seq of [0, 1, 2]) {
        const id = raw.prepare("INSERT INTO activities(kind) VALUES ('raw-event')").run().lastInsertRowid
        raw.prepare('INSERT INTO raw_events VALUES (?,?,?,?)').run(id, seq, 'user/message', String(seq).repeat(64))
      }
    } finally { raw.close() }
    const store = f.open(); await store.ready
    const found = await store.readRawRefs({ fromSeq: rawSeq(1), toSeq: rawCut(2) })
    expect(found).toHaveLength(1); expect(found[0]!.seq).toBe(1)
    expect(Object.isFrozen(found)).toBe(true); expect(Object.isFrozen(found[0])).toBe(true)
    await expect(store.readRawRefs({ fromSeq: -0 as RawRefRange['fromSeq'], toSeq: rawCut(1) })).rejects.toThrow('Invalid raw sequence')
    await expect(store.acceptSilence({ referenceTaskStartActivityId: null, reason: { invalid: -0 } })).rejects.toThrow('lossless')
    expect(await store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: null })
    expect(f.inspect(database => database.prepare('SELECT count(*) AS n FROM activities').get()!.n)).toBe(3)
    expect(f.inspect(database => database.prepare('EXPLAIN QUERY PLAN ' + SESSION_READS.rawRefs).all(1, 2))
      .some(row => /SEARCH raw USING (?:COVERING )?INDEX .* \(seq>\? AND seq<\?\)/.test(String(row.detail)))).toBe(true)
  })

  it('retains opening errors while closing acquired resources, and never materializes a missing database', async () => {
    const f = await fixture(), mismatch = f.open(undefined, 'wrong-meter')
    await expect(mismatch.ready).rejects.toThrow('signature mismatch')
    expect(await mismatch.closed).toEqual({ release: 'released', errors: [] })
    expect(f.inspect(database => database.prepare('SELECT meterSignature FROM session_metadata').get()!.meterSignature)).toBe('fixture-meter')
    const absent = await fixture(false), missing = absent.open()
    await expect(missing.ready).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await missing.closed).toEqual({ release: 'released', errors: [] })
    expect(await readdir(absent.directory)).toEqual([])
  })

  it('refuses dangling and nonregular recovery entries without opening the candidate database', async () => {
    const dangling = await fixture(), directory = await fixture()
    await linkRejectedEntry(join(dangling.directory, 'absent-source'), dangling.paths.recoveryPath)
    await mkdir(directory.paths.recoveryPath)
    for (const f of [dangling, directory]) {
      const store = f.open()
      await expect(store.ready).rejects.toThrow('Recovery source must be resolved')
      expect(await store.closed).toEqual({ release: 'released', errors: [] })
      expect(f.inspect(db => db.prepare('SELECT count(*) AS n FROM activities').get()!.n)).toBe(0)
    }
  })

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('propagates the recovery lstat permission failure instead of probing another candidate', async () => {
    const f = await fixture()
    await chmod(f.directory, 0o000)
    try {
      const store = f.open()
      await expect(store.ready).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(f.paths.recoveryPath) })
      expect(await store.closed).toEqual({ release: 'released', errors: [] })
    } finally { await chmod(f.directory, 0o700) }
  })

  it('rejects an external SQLite lock without poisoning the valid connection', async () => {
    const f = await fixture(), store = f.open(); await store.ready
    const competitor = new DatabaseSync(f.paths.databasePath)
    try {
      competitor.exec('BEGIN EXCLUSIVE')
      await expect(store.acceptSilence({ referenceTaskStartActivityId: null, reason: null }))
        .rejects.toMatchObject({ code: 'ERR_SQLITE_ERROR', errcode: 5 })
      competitor.exec('ROLLBACK')
      expect(await store.readMaintenanceMode()).toEqual({ mode: 'normal', instruction: null })
      expect(await store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })).toMatchObject({ kind: 'silence' })
    } finally { if (competitor.isTransaction) competitor.exec('ROLLBACK'); competitor.close() }
  })

  it('closes on corrupted persisted evidence and retains the fatal error through actual native close and exit', async () => {
    const f = await fixture(), corrupt = new DatabaseSync(f.paths.databasePath)
    try {
      corrupt.exec("PRAGMA ignore_check_constraints=ON; INSERT INTO activities(kind) VALUES ('maintenance-instruction'); INSERT INTO maintenance_instructions VALUES (1,'silence',NULL,NULL,'not-json')")
    } finally { corrupt.close() }
    const store = f.open(); await store.ready
    await expect(store.readMaintenanceMode()).rejects.toMatchObject({ name: 'SyntaxError' })
    const closure = await store.closed
    expect(closure.release).toBe('released')
    expect(closure.errors).toHaveLength(1)
    expect(closure.errors[0]).toMatchObject({ name: 'SyntaxError' })
    await expect(store.readMaintenanceMode()).rejects.toBe(closure.errors[0])
  })

  it('does not reinterpret a corrupted raw mapping as a valid or missing source', async () => {
    const f = await fixture(), corrupt = new DatabaseSync(f.paths.databasePath)
    try {
      corrupt.exec("PRAGMA ignore_check_constraints=ON; INSERT INTO activities(kind) VALUES ('raw-event'); INSERT INTO raw_events VALUES (1,0,'user/message','bad-hash')")
    } finally { corrupt.close() }
    const store = f.open(); await store.ready
    await expect(store.readRawRefs({ fromSeq: rawSeq(0), toSeq: rawCut(1) })).rejects.toThrow('Invalid persisted raw identity')
    expect((await store.closed).errors).toHaveLength(1)
  })

  it.each([{ label: 'Error', failure: new Error('publication listener failed') }, { label: 'undefined', failure: undefined }])('keeps a committed fact when notification fails ($label) and still proves graceful native close plus exit', async ({ failure }) => {
    const f = await fixture(), store = f.open(() => { throw failure })
    await store.ready
    await expect(store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })).rejects.toBe(failure)
    expect(await store.closed).toEqual({ release: 'released', errors: [failure] })
    await expect(store.readIdentity()).rejects.toBe(failure)
    const reopened = f.open(); await reopened.ready
    expect((await reopened.readMaintenanceMode()).mode).toBe('silenced')
  })
})
