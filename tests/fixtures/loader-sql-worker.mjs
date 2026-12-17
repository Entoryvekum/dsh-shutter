import { Worker as NativeWorker } from 'node:worker_threads'
import { observeRealConstructor } from '../storage/fixtures/real-resource-hooks.mjs'

// This test-only ESM live binding is also what the cached production Reader imports.
// Restore the binding itself after every scope, not merely the resolver that introduced it.
export let Worker = NativeWorker

/** Finite constructor observation, with the sole real constructor/instance implementation.
 * No prototype, builtin export, constructor arguments, result, or IO event is replaced. */
export function observeSqlWorkers(observer) {
  if (Worker !== NativeWorker) throw new Error('A Loader SQL constructor scope is already active')
  let callback = observer
  observer = undefined
  const observed = observeRealConstructor(NativeWorker, (worker, args) => callback?.(worker, args))
  Worker = observed
  return () => {
    if (Worker !== observed) throw new Error('A different scope changed the Loader SQL constructor')
    Worker = NativeWorker
    callback = undefined
  }
}
