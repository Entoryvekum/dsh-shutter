import workerThreads from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import * as sqlite from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { observeRealConstructor, hookInstanceMethod } from './real-resource-hooks.mjs'

// Classification and unrelated actual Workers are observed but never faulted. The role
// and mode are copied through fixture environment data, not production workerData.
const key = '__shutterOfflineSourceClose'
if (workerThreads.isMainThread) {
  const control = { state: new Int32Array(new SharedArrayBuffer(6 * 4)), mode: 'success' }
  const workers = new Set(), Actual = workerThreads.Worker
  Object.defineProperty(globalThis, key, { value: control })
  workerThreads.setEnvironmentData(key, control)
  const observed = observeRealConstructor(Actual, (worker, [, options]) => {
    workers.add(worker)
    const selected = options?.workerData?.role === (control.role ?? 'reconstruction-source')
    if (selected) Atomics.add(control.state, 4, 1)
    worker.once('exit', () => {
      workers.delete(worker)
      if (selected) { Atomics.add(control.state, 3, 1); Atomics.notify(control.state, 3) }
    })
  })
  workerThreads.Worker = observed; syncBuiltinESMExports()
  process.prependOnceListener('beforeExit', () => {
    if (workers.size !== 0 || workerThreads.Worker !== observed) throw new Error('Offline boundary still owns an actual Worker')
    workerThreads.Worker = Actual; workerThreads.setEnvironmentData(key, undefined); syncBuiltinESMExports()
  })
} else {
  const control = workerThreads.getEnvironmentData(key)
  if (workerThreads.workerData.role === (control.role ?? 'reconstruction-source')) {
    const state = control.state, hooks = [], databases = new Set()
    const restoreDatabase = sqlite.observeSqliteDatabases(database => {
      databases.add(database) // Register the real resource before installing any method hook.
      hooks.push(hookInstanceMethod(database, 'close', {
        before() {
          Atomics.add(state, 5, 1)
          Atomics.store(state, 0, 1); Atomics.notify(state, 0)
          while (Atomics.load(state, 1) === 0) Atomics.wait(state, 1, 0)
          if (control.mode === 'throw') {
            Atomics.store(state, 2, -1)
            throw new Error('Injected actual offline source DatabaseSync.close failure')
          }
        },
        after() {
          Atomics.store(state, 2, 1)
          // Actual native close ACK remains separate from this independent exit diagnostic.
          if (control.mode === 'diagnostic') process.exitCode = 1
        },
      }))
    })
    process.prependOnceListener('beforeExit', () => {
      for (const hook of [...hooks].reverse()) hook.restore()
      restoreDatabase(); databases.clear()
    })
  }
}
