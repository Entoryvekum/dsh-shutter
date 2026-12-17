import { testSession } from '../test-session.js'
import { mkdtemp, rm, readdir, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect } from 'vitest'
import { createBlockStart } from '../../src/source/block-tag.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { rawCut } from '../../src/storage/primitives.js'
import { createStartupTestContext } from '../startup-context.js'
const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const { tryAcquireTargetGuard } = await import(new URL('../../dist/storage/core/target-guard.js', import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

/** Real public Session/JSONL and actual complete SQL initialization/intake. No Agent is
 * created or resumed, and the opaque tag hash is not a Native/hash-construction claim. */
export async function offlineSessionFixture(count = 4, divergent = false, hash = 'A'.repeat(43)) {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-offline-source-'))
  const host = await createStartupTestContext(false, { storageRoot: join(directory, 'kv'), persistenceRoot: join(directory, 'sessions') })
  const id = SessionId('offline-source'), session = testSession(id)
  const root = await materializeStorageRoot(join(directory, 'management')), paths = sessionPaths(root, id)
  const guard = await tryAcquireTargetGuard(paths, false)
  if (guard === undefined) throw new Error('Explicit fixture guard disappeared')
  const store = SessionStore.initialize({ guard, meterSignature: 'offline-meter' }, {
    routes: [{ provider: 'p', model: 'm', price: { fixedCost: 1, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }], rawEvents: [],
  })
  const events: SessionEvent[] = []
  try {
    await store.ready
    events.push(session.append('user/message', createBlockStart(1, hash), { surfaceOp: 'append' }))
    for (let index = 0; index < count; index++) events.push(session.append('user/message', user(index === count - 1 ? 'large final body '.repeat(7000) : 'raw ' + index), { surfaceOp: 'append' }))
    for (const event of events) await store.acceptRaw({ kind: 'ordinary', event })
    const writer = await host.ctx.sessionPersistence.create(session.header)
    try {
      const persisted = structuredClone(events)
      if (divergent) persisted[persisted.length - 1] = { ...persisted.at(-1)!, time: persisted.at(-1)!.time + 1 }
      await writer.append(persisted); await writer.flush()
    } finally { await writer.close() }
  } finally { await store.close(); await guard.release() }
  expect(host.ctx.agents.list()).toEqual([])
  const specification = { storageRoot: root, sessionId: id, meterSignature: 'offline-meter' }
  const request = (end = events.length) => ({ mode: 'same-session' as const, rawEnd: rawCut(end), initialRoutes: null })
  return { ...host, directory, root, paths, specification, request, session, events,
    async appendDurableOnly() {
      const event = session.append('user/message', user('durable unaccepted tail'), { surfaceOp: 'append' })
      const writer = await host.ctx.sessionPersistence.open(id, 'write')
      try { await writer.append([event]); await writer.flush() } finally { await writer.close() }
      return event
    },
    async appendSqlOnly() {
      const event = session.append('user/message', user('accepted but lost durable tail'), { surfaceOp: 'append' })
      const guard = await tryAcquireTargetGuard(paths, true)
      if (guard === undefined) throw new Error('Stable fixture guard disappeared')
      const store = SessionStore.open({ guard, meterSignature: specification.meterSignature })
      try { await store.ready; await store.acceptRaw({ kind: 'ordinary', event }) } finally { await store.close(); await guard.release() }
      return event
    },
    async dispose() { try { await host.dispose() } finally { await rm(directory, { recursive: true, force: true }) } },
  }
}

export async function offlineFileBytes(directory: string): Promise<Record<string, { bytes: string; mtime: string }>> {
  const entries = await readdir(directory, { withFileTypes: true }), result: Record<string, { bytes: string; mtime: string }> = {}
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      for (const [name, value] of Object.entries(await offlineFileBytes(path))) result[join(entry.name, name)] = value
    } else if (entry.isFile()) result[entry.name] = { bytes: (await readFile(path)).toString('base64'), mtime: (await lstat(path, { bigint: true })).mtimeNs.toString() }
  }
  return result
}
export async function expectOfflineGuardAvailable(paths: ReturnType<typeof sessionPaths>) {
  const guard = await tryAcquireTargetGuard(paths, true)
  if (guard === undefined) throw new Error('Stable guard disappeared')
  await guard.release()
}

