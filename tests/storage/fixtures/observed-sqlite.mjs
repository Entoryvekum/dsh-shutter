import { DatabaseSync as NativeDatabase } from 'node:sqlite'
import { observeRealConstructor } from './real-resource-hooks.mjs'

// Only exact SQL Worker imports resolve here. Other native exports pass through; the
// builtin CJS object, its default export and every non-target import remain unchanged.
export * from 'node:sqlite'
export let DatabaseSync=NativeDatabase

/** Observe only the real constructor through this fixture's live binding. The callback
 * cannot supply a constructor; registration itself neither acquires nor closes SQL.
 * The callback receives the actual connection. Nested scopes restore their own
 * exact binding in LIFO order; restoring it is never a native release proof. */
export function observeSqliteDatabases(observer) {
  if(typeof observer!=='function') throw new TypeError('SQLite observation requires a callback')
  const previous=DatabaseSync
  let callback=observer
  observer=undefined
  const observed=observeRealConstructor(previous,(database,args)=>callback?.(database,args))
  DatabaseSync=observed
  return () => {
    if(callback===undefined) return
    if(DatabaseSync!==observed) throw new Error('A different scope owns the SQLite constructor observation')
    DatabaseSync=previous
    callback=undefined
  }
}
