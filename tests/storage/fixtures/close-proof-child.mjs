const { SessionStore } = await import(new URL('../../../dist/storage/session-store.js', import.meta.url).href)
const { waitForExecution } = await import(new URL('../../../dist/runtime/execution.js', import.meta.url).href)
const control = globalThis.__shutterFormalNativeCloseBoundary
if (control === undefined) throw new Error('Native-close test preload is missing')
const paths = JSON.parse(process.argv[2])
control.mode = process.argv[3]
const release = Promise.withResolvers()
process.on('message', message => { if (message.kind === 'release') release.resolve() })

async function main() {
  // SQL closure boundary only; actual kernel guard/Owner lifetime is exercised by the separate combined chain.
  const store = SessionStore.open({ guard: { paths, assertHeld() {} }, meterSignature: 'fixture-meter' })
  await store.ready
  await store.acceptSilence({ referenceTaskStartActivityId: null, reason: null })
  const actual = store.close(), caller = new AbortController()
  let settled = false
  void actual.then(() => { settled = true })
  const waiting = waitForExecution(actual, caller.signal)
  caller.abort(new Error('Caller stopped waiting'))
  let cancelled = false
  try { await waiting } catch (cause) { cancelled = cause === caller.signal.reason }
  await Promise.race([(async()=>{
  while (Atomics.load(control.state, 0) === 0) {
    const wait = Atomics.waitAsync(control.state, 0, 0)
    if (wait.async) await wait.value
  }
  })(),actual.then(()=>{throw new Error('Actual SQL settled before entering its formal gate')})])
  process.send({ kind: 'entered', settled, cancelled, nativeCompleted: Atomics.load(control.state, 2),
    workerExited: Atomics.load(control.state, 3), closeCalls: Atomics.load(control.state, 4) })
  await release.promise
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  const closure = await actual
  process.send({ kind: 'closed', release: closure.release, errors: closure.errors.map(error => error.message),
    nativeCompleted: Atomics.load(control.state, 2), workerExited: Atomics.load(control.state, 3), closeCalls: Atomics.load(control.state, 4) })
}

try { await main() } catch (cause) {
  Atomics.store(control.state, 1, 1); Atomics.notify(control.state, 1)
  process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
  process.exitCode = 1
} finally { process.disconnect() }
