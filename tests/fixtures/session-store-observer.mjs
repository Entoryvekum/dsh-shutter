import { registerHooks } from 'node:module'
import { SessionStore as ActualSessionStore } from '../../dist/storage/session-store.js'

export let SessionStore = ActualSessionStore

/** Only this actual initialization caller borrows the two real RW factory methods. No
 * command, constructor body, arguments, returned Store, or resource proof is substituted. */
export function installSessionStoreObservationBoundary() {
  const parent = new URL('../../dist/storage/reconstruction/session-initialization.js', import.meta.url).href
  const resolver = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === parent && specifier === '../session-store.js') {
        return { url: import.meta.url, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  return {
    observe(observer) {
      if (SessionStore !== ActualSessionStore) throw new Error('A Store observation scope is already active')
      let callback = observer
      observer = undefined
      const observed = new Proxy(ActualSessionStore, { get(target, key) {
        if (key === 'initialize' || key === 'open') return function (...args) {
          const store = Reflect.apply(target[key], target, args)
          callback?.({ store, kind: key, options: args[0] })
          return store
        }
        return Reflect.get(target, key, target)
      } })
      SessionStore = observed
      return () => {
        if (SessionStore !== observed) throw new Error('A different test changed the actual Store binding')
        SessionStore = ActualSessionStore
        callback = undefined
      }
    },
    close() {
      if (SessionStore !== ActualSessionStore) throw new Error('A Store observer outlived its actual resources')
      resolver.deregister()
    },
  }
}
