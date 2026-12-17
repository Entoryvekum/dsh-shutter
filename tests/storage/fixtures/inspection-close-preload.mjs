import fs from 'node:fs'
import workerThreads from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import * as sqlite from './observed-sqlite.mjs'
import './sqlite-worker-boundary.mjs'
import { observeRealConstructor, hookInstanceMethod } from './real-resource-hooks.mjs'

// Formal process isolation only. Production retains its actual URL, data and native IO.
const key = '__shutterFormalInspectionClose'
if (workerThreads.isMainThread) {
  const control = { state: new Int32Array(new SharedArrayBuffer(8 * 4)), mode: 'native' }
  const workers = new Set(), Actual = workerThreads.Worker
  Object.defineProperty(globalThis, key, { value: control })
  workerThreads.setEnvironmentData(key, control)
  const observed = observeRealConstructor(Actual, (worker, [url]) => {
    workers.add(worker)
    worker.once('exit', () => {
      workers.delete(worker)
      if (String(url) === new URL('../../../dist/storage/file-inspection-worker.js', import.meta.url).href) {
        Atomics.store(control.state, 4, 1); Atomics.notify(control.state, 4)
      }
    })
  })
  workerThreads.Worker = observed; syncBuiltinESMExports()
  process.prependOnceListener('beforeExit', () => {
    if (workers.size !== 0 || workerThreads.Worker !== observed) throw new Error('Inspection boundary still owns an actual Worker')
    workerThreads.Worker = Actual; workerThreads.setEnvironmentData(key, undefined); syncBuiltinESMExports()
  })
} else if (Object.hasOwn(workerThreads.workerData, 'access')) {
  const control = workerThreads.getEnvironmentData(key), state = control.state
  const open = fs.openSync, close = fs.closeSync, hooks = [], databases = new Set()
  fs.openSync = function (path, ...args) {
    const fd = Reflect.apply(open, this, [path, ...args])
    if (path === workerThreads.workerData.paths[workerThreads.workerData.role === 'database' ? 'databasePath' : 'recoveryPath']) Atomics.store(state, 6, fd)
    return fd
  }
  const gate = () => {
    Atomics.store(state, 0, 1); Atomics.notify(state, 0)
    while (Atomics.load(state, 1) === 0) Atomics.wait(state, 1, 0)
  }
  const restoreDatabase = sqlite.observeSqliteDatabases(database => {
    databases.add(database) // Register the real resource before installing any method hook.
    hooks.push(hookInstanceMethod(database, 'close', {
      before() {
        Atomics.add(state, 5, 1)
        if (control.mode === 'native' || control.mode === 'throw-native' || control.mode === 'exit') {
          // A genuine SQLite read transaction is held at this actual close boundary.
          database.exec('BEGIN;SELECT name FROM sqlite_schema LIMIT 1'); gate()
        }
        if (control.mode === 'exit') process.exit(0)
        if (control.mode === 'throw-native') { Atomics.store(state, 2, -1); throw new Error('Injected actual inspection DatabaseSync.close failure') }
      },
      after() { Atomics.store(state, 2, 1) },
    }))
  })
  fs.closeSync = function (fd) {
    if (fd !== Atomics.load(state, 6)) return Reflect.apply(close, this, [fd])
    Atomics.add(state, 7, 1)
    if (control.mode === 'fd' || control.mode === 'throw-fd') gate()
    if (control.mode === 'throw-fd') { Atomics.store(state, 3, -1); throw new Error('Injected actual inspection fd.close failure') }
    const value = Reflect.apply(close, this, [fd]); Atomics.store(state, 3, 1); return value
  }
  syncBuiltinESMExports()
  process.prependOnceListener('beforeExit', () => {
    for (const hook of [...hooks].reverse()) hook.restore()
    restoreDatabase(); databases.clear()
    fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports()
  })
}
