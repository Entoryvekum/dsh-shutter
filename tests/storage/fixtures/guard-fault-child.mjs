import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setImmediate } from 'node:timers/promises'

const [serializedPaths, mode] = process.argv.slice(2)
const paths = JSON.parse(serializedPaths)
const metrics = { opens: 0, closeCalls: 0, statCalls: 0, gcCalls: 0 }
const finish = Promise.withResolvers()
process.on('message', message => { if (message.kind === 'finish') finish.resolve() })
process.on('disconnect', () => finish.resolve())
const send = message => new Promise((resolve, reject) => process.send(message, error => error ? reject(error) : resolve()))
let resource

// This isolated formal fixture replaces only the public actual-fd boundary. It returns the very
// same native FileHandle, takes a real flock, and throws before native close so the lock stays held.
const actualOpen = fs.open
fs.open = async function (...args) {
  const file = await actualOpen(...args)
  if (args[0] !== paths.guardPath) return file
  metrics.opens++
  resource = new WeakRef(file)
  const actualClose = file.close, actualStat = file.stat
  file.close = async function () {
    metrics.closeCalls++
    if (mode === 'guard-acquisition' || mode === 'guard-release') throw new Error('Injected actual guard FileHandle.close failure')
    return actualClose.call(this)
  }
  file.stat = async function (...options) {
    const result = await actualStat.apply(this, options)
    metrics.statCalls++
    if (mode === 'guard-acquisition' && metrics.statCalls === 2) {
      throw new Error('Injected post-flock guard verification failure')
    }
    return result
  }
  return file
}
syncBuiltinESMExports()

function messages(error) {
  return { message: error instanceof Error ? error.message : String(error),
    ...(error instanceof AggregateError ? { errors: error.errors.map(messages) } : {}) }
}

async function exercise() {
  if (mode === 'contract-mismatch') Object.defineProperty(process, Symbol.for('dsh-shutter.storage-fault-retention'), {
    value: Object.freeze({ contract: 'wrong' }), writable: false, configurable: false,
  })
  const { tryAcquireTargetGuard } = await import('../../../dist/storage/core/target-guard.js')
  let sameRelease = false, busy = false
  try {
    const guard = await tryAcquireTargetGuard(paths, false)
    if (guard === undefined) throw new Error('Explicit target guard unexpectedly missing')
    if (mode === 'normal') {
      try { await tryAcquireTargetGuard(paths, true) } catch (error) {
        if (error?.code !== 'ERR_SHUTTER_TARGET_BUSY') throw error
        busy = true
      }
    }
    const release = guard.release()
    sameRelease = guard.release() === release
    await release
    return { failure: null, sameRelease, busy }
  } catch (error) {
    // Retain only detached strings in this fixture; original Promise, Error and Guard leave scope.
    return { failure: messages(error), sameRelease, busy }
  }
}

async function main() {
  // Formal protocol failures use real natural exits, before any protected resource is acquired.
  if (mode === 'exit-before-snapshot') return
  if (mode === 'exit-before-probe-reply') {
    const requested = Promise.withResolvers()
    process.on('message', message => { if (message.op === 'acquire') requested.resolve() })
    await send({ status: 'ready' })
    await requested.promise
    return
  }
  if (typeof globalThis.gc !== 'function') throw new Error('Formal guard GC fixture requires --expose-gc')
  const result = await exercise()
  for (let iteration = 0; iteration < 8; iteration++) {
    // Cross a real event-loop turn before GC; no WeakRef.deref keeps the file alive during these rounds.
    await setImmediate()
    globalThis.gc()
    metrics.gcCalls++
  }
  await setImmediate()
  const { getStorageFaultRetention } = await import('../../../dist/storage/core/fault-retention.js')
  const second = await import(new URL('../../../dist/storage/core/fault-retention.js?guard-fault-second-instance', import.meta.url).href)
  const diagnostics = mode === 'contract-mismatch' ? null : second.getStorageFaultRetention().read({ canonicalRoot: paths.canonicalRoot, sessionId: paths.sessionId })
  const sameAnchor = mode === 'contract-mismatch' ? null : second.getStorageFaultRetention() === getStorageFaultRetention()
  await send({ kind: 'after-gc', ...result, metrics, resourceAlive: resource?.deref() !== undefined,
    sameAnchor, diagnostics, files: await fs.readdir(paths.canonicalRoot) })
  await finish.promise
  // No process.exit, release retry, registry clear, timer or artificial keepalive. The parent waits
  // for natural exit and then proves that the OS, rather than a plugin cleanup retry, drops the lock.
}

try { await main() } catch (error) { await send({ kind: 'failed', failure: messages(error) }); process.exitCode = 1 }
finally { if (process.connected) process.disconnect() }
