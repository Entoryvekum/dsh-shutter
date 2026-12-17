import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { prepareInitialization } from '../../src/storage/reconstruction/initialize.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import type { StoreResponse, StoreWorkerData } from "../../src/storage/core/command-protocol.js"

describe('actual worker initialization material ownership', () => {
  it('detaches its launch clone before ready and open failure without clearing caller material', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-init-material-'))
    const paths = sessionPaths(await materializeStorageRoot(directory), 'owner')
    const input: StoreWorkerData = { role:'read-write', paths, meterSignature: 'meter', initialization: prepareInitialization({
      routes: [{ provider: 'fixed', model: 'model', price: { fixedCost: 0, tiers: [
        { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0, missPrice: 1, outputPrice: 1 },
      ] } }], rawEvents: [{ seq: 0, type: 'model/selection', time: 1, data: { provider: 'fixed', model: 'model' } }],
    }) }
    try {
      for (const boundary of ['ready', 'open-failed'] as const) {
        const first = Promise.withResolvers<StoreResponse>(), read = Promise.withResolvers<StoreResponse>()
        const closed = Promise.withResolvers<StoreResponse>(), exit = Promise.withResolvers<number>()
        for (const pending of [first, read, closed, exit]) void pending.promise.catch(() => undefined)
        const worker = new Worker(new URL('../../dist/storage/worker.js', import.meta.url), {
          workerData: input, execArgv: ['--import', new URL('./fixtures/worker-initialization-observer.mjs', import.meta.url).href],
        })
        worker.on('message', (message: StoreResponse) => {
          if (message.kind === 'ready' || message.kind === 'open-failed') first.resolve(message)
          if (message.kind === 'result' || message.kind === 'failed') read.resolve(message)
          if (message.kind === 'database-closed') closed.resolve(message)
        })
        worker.on('error', cause => { first.reject(cause); read.reject(cause); closed.reject(cause); exit.reject(cause) })
        worker.on('exit', code => {
          const cause = new Error(`Initialization worker exited before its boundary (${code})`)
          first.reject(cause); read.reject(cause); closed.reject(cause); exit.resolve(code)
        })
        let closureRequested = false
        try {
          expect((await first.promise).kind).toBe(boundary)
          expect(JSON.parse(await readFile(`${paths.databasePath}.initialization-observed.json`, 'utf8')))
            .toEqual({ initialRawCount: 1, boundary, retained: false })
          expect(input.initialization!.raw).toHaveLength(1)
          if (boundary === 'ready') {
            worker.postMessage({kind: 'read-raw-refs',id: 1,input:{fromSeq:0,toSeq:1}})
            expect(await read.promise).toMatchObject({ kind: 'result', id: 1, value: [{ seq: 0, eventType: 'model/selection' }] })
            worker.postMessage({ kind: 'close' }); closureRequested = true
          }
          expect(await closed.promise).toEqual({ kind: 'database-closed', proof: 'closed' })
          expect(await exit.promise).toBe(0)
        } finally {
          if (boundary === 'ready' && !closureRequested) worker.postMessage({ kind: 'close' })
          await exit.promise
        }
      }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
})
