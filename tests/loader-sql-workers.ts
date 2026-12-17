import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Worker } from 'node:worker_threads'

/** Native require(ESM) deliberately shares the actual Loader's ESM registry, rather than
 * Vitest's transformed module registry. Only this built Reader's constructor import is
 * resolved differently. Its cached ESM import remains a restored live NativeWorker binding. */
export function observeLoaderSqlWorkers(
  observer: (worker: Worker, args: Readonly<ConstructorParameters<typeof Worker>>) => void,
) {
  const url = new URL('./fixtures/loader-sql-worker.mjs', import.meta.url)
  const source = new URL('../dist/storage/session-reader.js', import.meta.url).href
  const boundary = createRequire(import.meta.url)(fileURLToPath(url)) as
    typeof import('./fixtures/loader-sql-worker.mjs')
  const restore = boundary.observeSqlWorkers(observer)
  const resolver = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'node:worker_threads' && context.parentURL === source) {
        return { url: url.href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  return {
    boundary,
    /** Restore only after actual host/Workers exit. Repeated resource drain is the host's
     * existing responsibility; this scope only restores its exact transient module alias. */
    restore() { restore(); resolver.deregister() },
  }
}
