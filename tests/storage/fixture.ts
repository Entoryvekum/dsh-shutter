import { DatabaseSync } from 'node:sqlite'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import type { SessionPaths } from '../../src/storage/core/store-types.js'

/** Full current schema used solely as an uninitialized resource. No enrollment or full-target publication is fabricated here. */
export function createFoundationFixture(paths: SessionPaths, meterSignature = 'fixture-meter'): void {
  const database = new DatabaseSync(paths.databasePath)
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
    database.exec(SESSION_SCHEMA_SQL)
    database.prepare('INSERT INTO session_metadata(sessionId, meterSignature, parentSessionId) VALUES (?, ?, NULL)')
      .run(paths.sessionId, meterSignature)
  } finally { database.close() }
}
