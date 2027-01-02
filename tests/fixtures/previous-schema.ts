import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

// DDL differences captured from the original schemas. Only for closed test profiles
// with no distilled blocks. Preserve the genuine session identity and past receipts.
const ddl = JSON.parse(
  readFileSync(new URL('./previous-schema.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, string | null>>

export function previousSchema(db: DatabaseSync, version: '0.1.1' | '0.1.0' | 'before-distilled') {
  const base = ddl['0.1.1']!
  const changes =
    version === 'before-distilled'
      ? {
          blocks_archived: base.blocks_archived!,
          decision_choices: base.decision_choices!,
          ...ddl[version],
        }
      : { ...base, ...ddl[version] }
  const rows = db
    .prepare("SELECT type,name,sql FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'")
    .all()
  const schema = new Map(rows.map((row) => [String(row.name), String(row.sql)]))
  for (const [name, sql] of Object.entries(changes)) {
    if (sql === null) schema.delete(name)
    else schema.set(name, sql)
  }
  db.exec('PRAGMA foreign_keys=OFF; BEGIN')
  try {
    for (const row of rows) {
      if (row.type !== 'table') db.exec('DROP ' + row.type + ' ' + row.name)
    }
    for (const row of rows) {
      if (row.type !== 'table') continue
      const name = String(row.name)
      if (!(name in changes)) continue
      db.exec('CREATE TEMP TABLE snapshot AS SELECT * FROM ' + name + '; DROP TABLE ' + name)
      if (schema.has(name)) {
        db.exec(schema.get(name)!)
        const columns = db.prepare('PRAGMA table_info(' + name + ')').all()
        const defaults = new Map([
          ['unpreparedMeasurementActivityId', 'NULL'],
          ['unpreparedWaitingTokens', '0'],
          ['unpreparedTokenCalls', '0'],
          ['lowerTolerance', '0.1'],
        ])
        const values = columns.map((c) => defaults.get(String(c.name)) ?? c.name)
        db.exec('INSERT INTO ' + name + ' SELECT ' + values.join(',') + ' FROM snapshot')
      }
      db.exec('DROP TABLE snapshot')
    }
    for (const sql of schema.values()) if (!sql.startsWith('CREATE TABLE')) db.exec(sql)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.exec('PRAGMA foreign_keys=ON')
  }
}
