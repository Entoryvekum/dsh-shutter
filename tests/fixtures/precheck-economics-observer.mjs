import { registerHooks } from 'node:module'
import { evaluatePrecheckEconomics as actual } from '../../dist/storage/maintenance/precheck-economics.js'

// Only the existing public pure function is aliased for this test file. The production
// module and all Source/SQL/Native methods keep their original bindings and arguments.
export let evaluatePrecheckEconomics = actual

/** One file-local native ESM boundary, installed before the real Loader imports Evidence.
 * Its cached import observes this live binding; outside one diagnostic scope it IS actual. */
export function installPrecheckObservationBoundary() {
  const evidence = new URL('../../dist/runtime/precheck-evidence.js', import.meta.url).href
  const resolver = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === evidence && specifier === '../storage/maintenance/precheck-economics.js') {
        return { url: import.meta.url, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  return {
    /** Passive synchronous observation only. Exactly one call to actual with the original
     * receiver/arguments; original result or throw is unchanged, with no extra await. */
    observe(observer) {
      if (evaluatePrecheckEconomics !== actual) throw new Error('Precheck comparison observation is already active')
      let callback = observer
      observer = undefined
      const observed = function (...args) {
        const result = Reflect.apply(actual, this, args)
        callback?.(result)
        return result
      }
      evaluatePrecheckEconomics = observed
      return () => {
        if (evaluatePrecheckEconomics !== observed) throw new Error('A different scope changed comparison observation')
        evaluatePrecheckEconomics = actual
        callback = undefined
      }
    },
    close() {
      if (evaluatePrecheckEconomics !== actual) throw new Error('Comparison observation outlived its test')
      resolver.deregister()
    },
  }
}
