import type { DatabaseSync as NativeDatabase } from 'node:sqlite'
export * from 'node:sqlite'
export let DatabaseSync:typeof NativeDatabase
/** Only a callback observing an actual returned native instance, never a replacement constructor. */
export function observeSqliteDatabases(observer:(database:NativeDatabase,args:Readonly<ConstructorParameters<typeof NativeDatabase>>)=>void):()=>void
