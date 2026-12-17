import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { NativeOwnerConstruction } from './fixtures/loader-native-owners.mjs'

/** This exact real Loader module constructs the plugin-wide Native owners. No other
 * importer, builtin, child process, input, or returned owner is redirected. */
export function observeLoaderNativeOwners(observer: (event: NativeOwnerConstruction) => void) {
  const url = new URL('./fixtures/loader-native-owners.mjs', import.meta.url)
  const source = new URL('../dist/runtime/plugin-runtime.js', import.meta.url).href
  const boundary = createRequire(import.meta.url)(fileURLToPath(url)) as
    typeof import('./fixtures/loader-native-owners.mjs')
  const restore = boundary.observeNativeOwners(observer)
  const resolver = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === source
        && (specifier === '../measurement/context-meter.js' || specifier === '../retrieval/search-index.js')) {
        return { url: url.href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  return {
    boundary,
    /** This only restores the cached live bindings. Caller must first join every real
     * original dispose actual, including a constructor acquired before observer failure. */
    restore() { restore(); resolver.deregister() },
  }
}
