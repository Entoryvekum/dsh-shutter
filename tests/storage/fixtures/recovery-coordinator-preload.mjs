import workers from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import * as sqlite from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { observeRealConstructor, hookInstanceMethod } from './real-resource-hooks.mjs'

// Real Worker options and SQL/close protocol stay intact. Only each returned native
// instance receives this subprocess's finite boundary; no ACK or resource is fabricated.
const key = '__shutterRecoveryCoordinatorBoundary'
if (workers.isMainThread) {
  const { mode } = JSON.parse(process.argv[2]), state = new Int32Array(new SharedArrayBuffer(7 * 4))
  const actualWorkers = new Set(), Actual = workers.Worker
  Object.defineProperty(globalThis, key, { value: { state } })
  workers.setEnvironmentData(key, { buffer: state.buffer, mode })
  const observed = observeRealConstructor(Actual, (worker, [, options]) => {
    actualWorkers.add(worker)
    const selected = options?.workerData?.role === (mode.startsWith('source-') ? 'reconstruction-source' : 'construct-target')
      && !mode.startsWith('public-')
    if (selected) Atomics.add(state, 4, 1)
    worker.once('exit', () => {
      actualWorkers.delete(worker)
      if (selected) { Atomics.add(state, 3, 1); Atomics.notify(state, 3) }
    })
  })
  workers.Worker = observed; syncBuiltinESMExports()
  process.prependOnceListener('beforeExit', () => {
    if (actualWorkers.size !== 0 || workers.Worker !== observed) throw new Error('Recovery boundary still owns an actual Worker')
    workers.Worker = Actual; workers.setEnvironmentData(key, undefined); syncBuiltinESMExports()
  })
} else {
  const { buffer, mode } = workers.getEnvironmentData(key), state = new Int32Array(buffer)
  const selected = workers.workerData.role === (mode.startsWith('source-') ? 'reconstruction-source' : 'construct-target')
    && !mode.startsWith('public-')
  if (selected) {
    const hooks = [], databases = new Set()
    const gate = () => {
      Atomics.store(state, 0, 1); Atomics.notify(state, 0)
      while (Atomics.load(state, 1) === 0) Atomics.wait(state, 1, 0)
    }
    const restoreDatabase = sqlite.observeSqliteDatabases(database => {
      databases.add(database) // Register the real resource before installing any method hook.
      hooks.push(hookInstanceMethod(database, 'exec', { before([sql]) {
        if (sql === 'COMMIT') { Atomics.add(state, 6, 1); if (mode === 'waiter-commit') gate() }
      } }))
      hooks.push(hookInstanceMethod(database, 'close', {
        before() {
          Atomics.add(state, 5, 1)
          if (mode !== 'waiter-commit') gate()
          if (mode === 'source-close') {
            Atomics.store(state, 2, -1)
            throw new Error('Actual recovery source native close B')
          }
        },
        after() {
          Atomics.store(state, 2, 1)
          if (mode === 'constructor-no-ack') process.exit(0) // Genuine close, deliberately no ACK.
          if (mode === 'source-diagnostic') process.exitCode = 1 // Actual ACK plus exit diagnostic.
        },
      }))
    })
    process.prependOnceListener('beforeExit', () => {
      for (const hook of [...hooks].reverse()) hook.restore()
      restoreDatabase(); databases.clear()
    })
  }
}
