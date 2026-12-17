import workerThreads from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import * as sqlite from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { observeRealConstructor, hookInstanceMethod } from './real-resource-hooks.mjs'

const key = '__shutterFormalConstructionBoundary'
// This isolated boundary observes actual constructor results. Worker options, transaction
// IO and native close/ACK remain unchanged; restoring hooks is never an exit proof.
if (workerThreads.isMainThread) {
  const input = JSON.parse(process.argv[2]), state = new Int32Array(new SharedArrayBuffer(8 * 4))
  const workers = new Set(), Actual = workerThreads.Worker
  Object.defineProperty(globalThis, key, { value: state })
  workerThreads.setEnvironmentData(key, { buffer: state.buffer, mode: input.mode })
  const observed = observeRealConstructor(Actual, (worker, [, options]) => {
    workers.add(worker)
    worker.once('exit', () => {
      workers.delete(worker)
      if (options?.workerData?.role === 'construct-target') {
        Atomics.store(state, 3, 1); Atomics.notify(state, 3)
      }
    })
  })
  workerThreads.Worker = observed; syncBuiltinESMExports()
  process.prependOnceListener('beforeExit', () => {
    if (workers.size !== 0 || workerThreads.Worker !== observed) throw new Error('Construction boundary still owns an actual Worker')
    workerThreads.Worker = Actual; workerThreads.setEnvironmentData(key, undefined); syncBuiltinESMExports()
  })
} else if (workerThreads.workerData.role === 'construct-target') {
  const { buffer, mode } = workerThreads.getEnvironmentData(key), state = new Int32Array(buffer)
  const hooks = [], databases = new Set()
  const gate = index => {
    Atomics.store(state, 0, index); Atomics.notify(state, 0)
    while (Atomics.load(state, 1) === 0) Atomics.wait(state, 1, 0)
  }
  const restoreDatabase = sqlite.observeSqliteDatabases(database => {
    databases.add(database) // Register the real resource before installing any method hook.
    // Own the actual native instance before installing its finite test boundaries.
    hooks.push(hookInstanceMethod(database, 'exec', {
      before([sql]) {
        if (sql !== 'COMMIT') return
        if (mode === 'commit' || mode === 'crash' || mode === 'primary-and-close') gate(1)
        if (mode === 'crash') process.exit(37)
        if (mode === 'primary-and-close') throw new Error('Injected construction COMMIT failure')
      },
      after(_result, [sql]) { if (sql === 'COMMIT') Atomics.store(state, 4, 1) },
    }))
    hooks.push(hookInstanceMethod(database, 'close', {
      before() {
        Atomics.store(state, 5, Object.hasOwn(workerThreads.workerData, 'construction') ? -1 : 1)
        Atomics.add(state, 6, 1)
        if (mode === 'close' || mode === 'throw-close') gate(2)
        if (mode === 'throw-close' || mode === 'primary-and-close') throw new Error('Injected construction native close failure')
      },
      after() { Atomics.store(state, 2, 1) },
    }))
  })
  process.prependOnceListener('beforeExit', () => {
    for (const hook of [...hooks].reverse()) hook.restore()
    restoreDatabase(); databases.clear()
  })
}
