import type { PreparedInitialization } from '../core/store-types.js'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { SESSION_SCHEMA_SQL, SESSION_TABLE_NAMES, validateSessionSchema } from '../core/schema.js'
import { validatePriceRuleInput } from '../accounting/price-rule.js'
import { adoptRoutePrice } from '../accounting/prices.js'
import { rawSeq } from '../primitives.js'
import type { ActivityId, RawSeq } from '../primitives.js'
import type { InitializeSession, InitialRoute, SessionPaths } from '../core/store-types.js'

/** Pure external ingress: snapshot complete persisted JSON and full rules before creating any IO owner.
 * Eligibility and the fixed DSH source's authority belong to the enrolling caller; this validates
 * the exact material being accepted, rather than creating a persistent authorization/check shell. */
export function prepareInitialization(input: InitializeSession): PreparedInitialization {
  const value = JSON.parse(canonicalJson(input)) as InitializeSession
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('Invalid initialization input')
  const routes = value.routes
  if (!Array.isArray(routes) || routes.length === 0)
    throw new TypeError('Initialization requires a priced route')
  const seen = new Set<string>()
  for (const entry of routes) {
    if (
      typeof entry.provider !== 'string' ||
      entry.provider.length === 0 ||
      typeof entry.model !== 'string' ||
      entry.model.length === 0
    )
      throw new TypeError('Invalid initialization route')
    const key = JSON.stringify([entry.provider, entry.model])
    if (seen.has(key)) throw new TypeError('Duplicate initialization route')
    seen.add(key)
    validatePriceRuleInput(entry.price)
  }
  // The complete ingress snapshot also rejects sparse arrays, getters and extra array keys.
  const events = value.rawEvents
  if (!Array.isArray(events)) throw new TypeError('Initialization requires a complete raw prefix')
  const raw = events.map((event, index) => {
    if (event === null || typeof event !== 'object' || Array.isArray(event))
      throw new TypeError('Invalid persisted initialization event')
    const envelope = event as Record<string, unknown>
    if (
      envelope.seq !== index ||
      typeof envelope.type !== 'string' ||
      envelope.type.length === 0 ||
      typeof envelope.time !== 'number' ||
      !Number.isFinite(envelope.time) ||
      !Object.hasOwn(envelope, 'data')
    )
      throw new TypeError(
        'Initialization raw prefix is not continuous from zero or has an invalid event envelope',
      )
    const seq = rawSeq(index)
    if (seq === Number.MAX_SAFE_INTEGER)
      throw new TypeError('Raw prefix exceeds its safe exclusive end')
    return { seq, eventType: envelope.type, eventHash: canonicalJsonHash(event).hash }
  })
  return { routes, raw }
}

/** Pure bounded empty-target classification inside the acquiring transaction. A complete schema
 * with any one business row is occupied; unknown/partial definitions never become repair input. */
export function emptySchema(database: DatabaseSync): 'absent' | 'current' {
  const userObjects = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_' LIMIT 1")
    .get()
  if (userObjects === undefined) return 'absent'
  validateSessionSchema(database)
  for (const name of SESSION_TABLE_NAMES) {
    if (database.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get() !== undefined)
      throw new Error('Initialization target contains accepted business data')
  }
  return 'current'
}

/** One genuine enrollment source. Schema, identity, raw mapping, adopted prices and both initial
 * aggregates commit together; the enrolling owner invokes it once. Reopen reads its real fact,
 * never replays this command based on equal content or a construction-stage flag. */
export function initializeSession(
  database: DatabaseSync,
  paths: SessionPaths,
  meterSignature: string,
  input: PreparedInitialization,
): ActivityId {
  // Reject occupied/foreign objects before changing a persistent journal mode. The guard owns
  // this target; classification is repeated under the write lock before any schema/data write.
  emptySchema(database)
  database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
  if (
    database.prepare('PRAGMA foreign_keys').get()!.foreign_keys !== 1n ||
    database.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'delete'
  )
    throw new Error('Initialization requires foreign keys and DELETE journaling')
  database.exec('BEGIN IMMEDIATE')
  try {
    if (emptySchema(database) === 'absent') database.exec(SESSION_SCHEMA_SQL)
    database
      .prepare('INSERT INTO session_metadata VALUES (?,?,NULL)')
      .run(paths.sessionId, meterSignature)
    for (const event of input.raw) {
      const id = database
        .prepare("INSERT INTO activities(kind) VALUES ('raw-event')")
        .run().lastInsertRowid
      database
        .prepare('INSERT INTO raw_events VALUES (?,?,?,?)')
        .run(id, event.seq, event.eventType, event.eventHash)
    }
    // The actual enrollment position follows its verified pre-management prefix. Later intake
    // cannot reinterpret those original events as a managed gap before the first real start.
    const enrollment = Number(
      database.prepare("INSERT INTO activities(kind) VALUES ('enrollment')").run().lastInsertRowid,
    ) as ActivityId
    database.prepare('INSERT INTO enrollments VALUES (?)').run(enrollment)
    // These known zeros are the exact empty managed block/call sets, not absent measurements.
    database.exec(
      'INSERT INTO preparation_volume VALUES (0,0); INSERT INTO session_statistics VALUES (0,0,0,0,0,0,0,0);',
    )
    for (const entry of input.routes) adoptRoutePrice(database, entry, entry.price)
    database.exec('COMMIT')
    return enrollment
  } catch (cause: unknown) {
    try {
      database.exec('ROLLBACK')
    } catch (rollback: unknown) {
      throw new AggregateError([cause, rollback], 'Initialization rollback failed', { cause })
    }
    throw cause
  }
}
