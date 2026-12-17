import sqlite,{ DatabaseSync } from 'node:sqlite'

// Deliberately outside both fixed production worker entry URLs. Both import forms
// retain the actual native constructor even while the alias has its own live observer.
export function probeNativeSqlite() {
  if(sqlite.DatabaseSync!==DatabaseSync) return false
  const named=new DatabaseSync(':memory:'),fromDefault=new sqlite.DatabaseSync(':memory:')
  try {
    return named.constructor===DatabaseSync&&fromDefault.constructor===DatabaseSync
      &&named.prepare('SELECT 7 AS native').get().native===7
      &&fromDefault.prepare('SELECT 9 AS native').get().native===9
  } finally {named.close();fromDefault.close()}
}
