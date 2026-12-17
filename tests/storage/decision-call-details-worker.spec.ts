import { fixtureDirectory } from '../fixture-directory.js'
import { pathToFileURL } from 'node:url'
import { backup, DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { buildReplacementCarrier } from '../../src/source/replacement-carrier.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { activityId, rawCut } from '../../src/storage/primitives.js'
import type { StoreCommit } from '../../src/storage/core/store-types.js'
import type { SessionStore as Store } from '../../src/storage/session-store.js'
import type { SessionReadStore as ReadStore } from '../../src/storage/session-read-store.js'
import { applicationsFixture } from './applications-fixture.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'

import { hookInstanceMethod } from './fixtures/real-resource-hooks.mjs'

// Isolated test-module constructor boundary; every selected instance/IO remains native.
const nativeSqlWorkers=vi.hoisted(()=>new Set<import('node:worker_threads').Worker>())
vi.mock('node:worker_threads',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:worker_threads')>()
  const {observeRealConstructor}=await import('./fixtures/real-resource-hooks.mjs')
  return {...actual,Worker:observeRealConstructor(actual.Worker,(worker,args)=>{
    if(String(args[0])!==new URL('../../dist/storage/worker.js',import.meta.url).href) return
    nativeSqlWorkers.add(worker) // Register before installing any per-instance method hook.
    worker.once('exit',()=>nativeSqlWorkers.delete(worker))
  })}
})

const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { SessionReadStore } = await import(new URL('../../dist/storage/session-read-store.js', import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const retained: unknown[] = [] // Unproven real resource/guard ownership lasts until the formal process exits.

async function fixture() {
  const source = await applicationsFixture(), accepted = source.complete(), directory = await mkdtemp(join(tmpdir(), 'shutter-decision-details-'))
  const paths = sessionPaths(await materializeStorageRoot(directory), source.paths.sessionId); await backup(source.db, paths.databasePath)
  return { source, accepted, directory, paths, async close() { await source.close(); await rm(directory, { recursive: true, force: true }) } }
}

describe('actual RW/RO worker addressed decision detail command', () => {
  it('fixes input, reads d/m/a and real late final after, reopens through RO, and keeps reads silent', async () => {
    const f = await fixture(), guard = (await tryAcquireTargetGuard(f.paths, false))!, resources: (Store | ReadStore)[] = [], changes: StoreCommit[] = []
    try {
      const store = SessionStore.open({ guard, meterSignature: 'decision-meter', onCommitted: change => changes.push(change) }); resources.push(store); await store.ready
      const selection = { kind: 'decision-task' as const, taskStartActivityId: f.accepted.task.started.taskStartActivityId }, actual = store.readCallDetails(selection)
      selection.taskStartActivityId = activityId(999999)
      const original = await actual
      expect(original.decision).toMatchObject({ activityId: f.accepted.d, force: true, authorizedBlockNumbers: [1, 2] })
      expect(original.task).toMatchObject({ kind: 'decision', source: { compression: { before: null, completion: null } } })
      expect(Object.isFrozen(original.decision!.amounts)).toBe(true); expect(changes).toEqual([])
      let posted=0
      expect(nativeSqlWorkers.size).toBe(1)
      const [worker]=nativeSqlWorkers
      const post=hookInstanceMethod(worker!,'postMessage',{before(){posted++}})
      try { await expect(store.readCallDetails({ ...selection, all: true } as never)).rejects.toThrow(TypeError); expect(posted).toBe(0) } finally { await post.join();post.restore() }
      await expect(store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.accepted.task.call.startActivityId })).rejects.toMatchObject({ name: 'DomainCommandRejected' })
      expect((await store.readIdentity()).sessionId).toBe(f.paths.sessionId)
      const before = await store.adoptBefore(f.source.reading(f.accepted.d)), address = { kind: 'decision-task' as const, taskStartActivityId: f.accepted.task.started.taskStartActivityId }
      for (let index = 0; index < 2; index++) {
        const pending = (await store.readPendingApplications({ decisionActivityId: f.accepted.d })).applications[0]!, target = pending.targets[0]!, nodes = f.source.session.surface.nodes
        const start = nodes.indexOf(SessionSeq(target.original[0]!.seq)), end = nodes.indexOf(SessionSeq(target.original.at(-1)!.seq)), seqs = nodes.slice(start, end + 1)
        const message = buildReplacementCarrier({ decisionKey: pending.decisionKey, ownerSessionId: f.paths.sessionId, choice: target.choice as Parameters<typeof buildReplacementCarrier>[0]['choice'], text: null })
        if (message.role !== 'system' || start < 0 || end < start) throw new Error('Formal current actual carrier source')
        const event = f.source.session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: { op: 'replace', startSeq: seqs[0]!, endSeq: seqs.at(-1)! }, sourceEventSeqs: seqs })
        const receipt = await store.acceptReplacement({ decisionActivityId: f.accepted.d, blockNumber: target.choice.blockNumber, event,
          after: index === 0 ? null : { beforeMeasurementActivityId: before.measurementActivityId, inputTokens: 80, rawEnd: rawCut(event.seq + 1), history: { measurementActivityId: pending.before!.measurement.foregroundHistoryMeasurementActivityId } } })
        const count = changes.length, detail = await store.readCallDetails(address)
        expect(changes).toHaveLength(count); expect(detail.decision!.receipts).toHaveLength(index + 1)
        if (detail.task?.kind !== 'decision') throw new Error('Actual details lost their decision-task union')
        expect(detail.task).toMatchObject({ source: { compression: { before: { measurementActivityId: before.measurementActivityId, adoptionActivityId: before.adoptionActivityId, inputTokens: 299 } } } })
        if (index === 0) expect(detail.task?.source.compression?.completion).toBeNull()
        else expect(detail.task).toMatchObject({ source: { compression: { completion: { receipt: receipt.raw, afterMeasurementActivityId: receipt.afterMeasurementActivityId, inputTokens: 80 } } } })
      }
      const final = await store.readCallDetails(address), count = changes.length
      expect(await store.close()).toEqual({ release: 'released', errors: [] })
      const bytes = await readFile(f.paths.databasePath), reader = SessionReadStore.open({ guard, meterSignature: 'decision-meter' }); resources.push(reader); await reader.ready
      expect(await reader.readCallDetails(address)).toEqual(final); expect(await reader.close()).toEqual({ release: 'released', errors: [] })
      expect(changes).toHaveLength(count); expect(await readFile(f.paths.databasePath)).toEqual(bytes)
    } finally {
      const closures = await Promise.all(resources.map(resource => resource.close()))
      if (closures.some(closure => closure.release !== 'released')) retained.push({ f, guard, resources })
      else { await guard.release(); await f.close() }
    }
  })

  it('fatal-closes a selected broken promised response parent while preserving its file and emitting no notification', async () => {
    const f = await fixture(), guard = (await tryAcquireTargetGuard(f.paths, false))!, changes: unknown[] = [], store = SessionStore.open({ guard, meterSignature: 'decision-meter', onCommitted: change => changes.push(change) })
    try {
      await store.ready
      const db = new DatabaseSync(f.paths.databasePath, { enableForeignKeyConstraints: false })
      try { db.prepare('DELETE FROM maintenance_responses WHERE endActivityId=?').run(f.accepted.task.end.endActivityId) } finally { db.close() }
      const bytes = await readFile(f.paths.databasePath)
      await expect(store.readCallDetails({ kind: 'decision-task', taskStartActivityId: f.accepted.task.started.taskStartActivityId })).rejects.toThrow('response')
      const proof = await store.closed; expect(proof.release).toBe('released'); expect(proof.errors).toHaveLength(1)
      expect(changes).toEqual([]); expect(await readFile(f.paths.databasePath)).toEqual(bytes)
    } finally {
      if ((await store.close()).release !== 'released') retained.push({ f, guard, store })
      else { await guard.release(); await f.close() }
    }
  })

  it('drains an already-issued paused detail after waiter cancellation before native close ACK/worker exit and joins actual child/stdio', async () => {
    const f = await fixture(), logs = pathToFileURL(join(fixtureDirectory, `cold-decision-detail-boundary-${randomUUID()}`) + '/'); await mkdir(logs, { recursive: true })
    let owner: ReturnType<typeof ownConstructionChild> | undefined, failed = false, primary: unknown
    const diagnostics: unknown[] = []
    try {
      const input = { paths: f.paths, task: f.accepted.task.started.taskStartActivityId }; await writeFile(new URL('input.json', logs), JSON.stringify({ node: process.version, input }, null, 2))
      const child = fork(new URL('./fixtures/decision-detail-boundary-child.mjs', import.meta.url), [JSON.stringify(input)], { execArgv: ['--import', new URL('./fixtures/decision-detail-boundary-preload.mjs', import.meta.url).href], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      owner = ownConstructionChild(child, createWriteStream(new URL('stdout.log', logs)), createWriteStream(new URL('stderr.log', logs)))
      expect(await owner.next()).toEqual({ kind: 'entered', cancelled: true, closed: false, settled: [false, false], nativeClosed: 0, workerExited: 0 })
      await expect(tryAcquireTargetGuard(f.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
      child.send({ kind: 'release' })
      expect(await owner.next()).toEqual({ kind: 'closed', release: 'released', errors: [], settled: [true, true], notifications: 0, nativeClosed: 1, workerExited: 1,
        task: f.accepted.task.started.taskStartActivityId, decision: f.accepted.d, frozen: true, sessionId: f.paths.sessionId })
    } catch (cause) { failed = true; primary = cause }
    finally {
      if (owner !== undefined) {
        const cleanup = await owner.close()
        try { await writeFile(new URL('observations.json', logs), JSON.stringify({ messages: owner.messages, cleanup }, null, 2)) } catch (cause) { diagnostics.push(cause) }
        try { expect(cleanup).toMatchObject({ actual: { code: 0, signal: null }, exit: { code: 0, signal: null }, spawned: true, errors: [] }); expect(await owner.closed).toEqual({ code: 0, signal: null }) } catch (cause) { diagnostics.push(cause) }
      }
      try { await f.close() } catch (cause) { diagnostics.push(cause) }
    }
    if (failed) { if (diagnostics.length) throw new AggregateError([primary, ...diagnostics], 'Detail assertion and actual cleanup failed', { cause: primary }); throw primary }
    if (diagnostics.length) throw new AggregateError(diagnostics, 'Detail actual cleanup failed')
  })
})
