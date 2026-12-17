import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import type { StoreResponse } from "../../src/storage/core/command-protocol.js"
import { createFoundationFixture } from './fixture.js'

it('closes the real database worker on an unknown internal command instead of leaving it reusable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-worker-protocol-'))
  const paths = sessionPaths(await materializeStorageRoot(directory), 'owner')
  createFoundationFixture(paths)
  const worker = new Worker(new URL('../../dist/storage/worker.js', import.meta.url), { workerData: { role:'read-write', paths, meterSignature: 'fixture-meter' } })
  const ready = Promise.withResolvers<void>(), failed = Promise.withResolvers<StoreResponse>(), closed = Promise.withResolvers<StoreResponse>()
  const exit = once(worker, 'exit')
  worker.on('message', (response: StoreResponse) => {
    if (response.kind === 'ready') ready.resolve()
    if (response.kind === 'failed') failed.resolve(response)
    if (response.kind === 'database-closed') closed.resolve(response)
  })
  try {
    await ready.promise
    worker.postMessage({ kind: 'invalid-internal-command', id: 1 })
    expect(await failed.promise).toMatchObject({ kind: 'failed', id: 1, fatal: true, error: { message: 'Unknown session database command' } })
    expect(await closed.promise).toEqual({ kind: 'database-closed', proof: 'closed' })
    expect(await exit).toEqual([0])
  } finally {
    if (worker.threadId !== -1) worker.postMessage({ kind: 'close' })
    await exit
    await rm(directory, { recursive: true, force: true })
  }
})
