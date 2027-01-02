import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ACTIVITY_KINDS } from '../primitives.js'
import { BUSINESS_SCHEMA_DEFINITIONS } from './schema-business.js'

const MAX_SAFE = Number.MAX_SAFE_INTEGER
const activityCheck = `activityId BETWEEN 1 AND ${MAX_SAFE}`
interface Definition {
  readonly type: 'table' | 'index' | 'trigger'
  readonly name: string
  readonly sql: string
}
const definitions: Definition[] = [
  {
    type: 'table',
    name: 'activities',
    sql:
      `CREATE TABLE activities (
    activityId INTEGER PRIMARY KEY AUTOINCREMENT CHECK(${activityCheck}),
    kind TEXT NOT NULL CHECK(kind IN (${ACTIVITY_KINDS.map((kind) => `'${kind}'`).join(', ')})),
    resultOfActivityId INTEGER REFERENCES activities(activityId),
    CHECK(resultOfActivityId IS NULL OR resultOfActivityId < activityId),
    CHECK((kind IN ('foreground-request-end', 'summary-batch-end', 'maintenance-call-end', 'decision')` +
      ` AND resultOfActivityId IS NOT NULL)
      OR kind = 'raw-event'` +
      " OR (kind NOT IN ('foreground-request-end', 'summary-batch-end', 'maintenance-call-end', 'decision', 'raw-event')" +
      ` AND resultOfActivityId IS NULL))
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'activities_kind',
    sql: 'CREATE INDEX activities_kind ON activities(kind, activityId)',
  },
  {
    type: 'index',
    name: 'activities_result_kind',
    sql:
      'CREATE UNIQUE INDEX activities_result_kind ON activities(resultOfActivityId, kind)' +
      ' WHERE resultOfActivityId IS NOT NULL',
  },
  {
    type: 'table',
    name: 'session_metadata',
    sql: `CREATE TABLE session_metadata (
    sessionId TEXT NOT NULL PRIMARY KEY CHECK(length(sessionId) > 0),
    meterSignature TEXT NOT NULL CHECK(length(meterSignature) > 0),
    parentSessionId TEXT CHECK(parentSessionId IS NULL OR length(parentSessionId) > 0)
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'session_metadata_singleton',
    sql: 'CREATE UNIQUE INDEX session_metadata_singleton ON session_metadata((1))',
  },
  {
    type: 'table',
    name: 'enrollments',
    sql: `CREATE TABLE enrollments (
    activityId INTEGER NOT NULL PRIMARY KEY REFERENCES activities(activityId)
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'enrollments_singleton',
    sql: 'CREATE UNIQUE INDEX enrollments_singleton ON enrollments((1))',
  },
  {
    type: 'table',
    name: 'raw_events',
    sql: `CREATE TABLE raw_events (
    activityId INTEGER NOT NULL PRIMARY KEY REFERENCES activities(activityId),
    seq INTEGER NOT NULL UNIQUE CHECK(seq BETWEEN 0 AND ${MAX_SAFE - 1}),
    eventType TEXT NOT NULL CHECK(length(eventType) > 0),
    eventHash TEXT NOT NULL CHECK(length(eventHash) = 64 AND eventHash NOT GLOB '*[^0-9a-f]*')
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'raw_events_type_seq',
    sql: 'CREATE INDEX raw_events_type_seq ON raw_events(eventType, seq)',
  },
  {
    type: 'table',
    name: 'inheritance_owners',
    sql: `CREATE TABLE inheritance_owners (
    ownerSessionId TEXT NOT NULL PRIMARY KEY CHECK(length(ownerSessionId) > 0),
    rawEnd INTEGER NOT NULL CHECK(rawEnd BETWEEN 0 AND ${MAX_SAFE})
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'routes',
    sql: `CREATE TABLE routes (
    routeId INTEGER PRIMARY KEY CHECK(routeId BETWEEN 1 AND ${MAX_SAFE}),
    provider TEXT NOT NULL CHECK(length(provider) > 0),
    model TEXT NOT NULL CHECK(length(model) > 0), UNIQUE(provider, model)
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'request_payloads',
    sql: `CREATE TABLE request_payloads (
    payloadId TEXT NOT NULL PRIMARY KEY CHECK(length(payloadId) = 64 AND payloadId NOT GLOB '*[^0-9a-f]*'),
    payloadJson TEXT NOT NULL CHECK(json_valid(payloadJson))
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'maintenance_instructions',
    sql: `CREATE TABLE maintenance_instructions (
    activityId INTEGER NOT NULL PRIMARY KEY REFERENCES activities(activityId),
    kind TEXT NOT NULL CHECK(kind IN ('silence', 'resume')),
    resumesActivityId INTEGER REFERENCES maintenance_instructions(activityId),
    referenceTaskStartActivityId INTEGER REFERENCES activities(activityId),
    reasonJson TEXT CHECK(reasonJson IS NULL OR json_valid(reasonJson)),
    CHECK((kind = 'silence' AND resumesActivityId IS NULL)
      OR (kind = 'resume' AND resumesActivityId IS NOT NULL AND referenceTaskStartActivityId IS NULL)),
    CHECK(resumesActivityId IS NULL OR resumesActivityId < activityId)
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'maintenance_resume_unique',
    sql:
      'CREATE UNIQUE INDEX maintenance_resume_unique ON maintenance_instructions(resumesActivityId)' +
      ' WHERE resumesActivityId IS NOT NULL',
  },
]

function typedTrigger(table: string, role: string, condition: string, diagnostic: string): void {
  for (const operation of ['INSERT', 'UPDATE'] as const) {
    const name = `${table}_${role}_${operation.toLowerCase()}`
    definitions.push({
      type: 'trigger',
      name,
      sql:
        `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, '${diagnostic}') WHERE ${condition}` +
        '; END',
    })
  }
}

// Pure DDL construction: these enforce real activity identity and domain ownership, not execution stages.
typedTrigger(
  'activities',
  'result_type',
  'NEW.resultOfActivityId IS NOT NULL AND COALESCE((SELECT kind FROM activities' +
    ` WHERE activityId = NEW.resultOfActivityId), '') != CASE
  WHEN NEW.kind IN ('raw-event', 'foreground-request-end') THEN 'foreground-request-start'
  WHEN NEW.kind = 'summary-batch-end' THEN 'summary-batch-start'
  WHEN NEW.kind = 'maintenance-call-end' THEN 'maintenance-call-start'
  WHEN NEW.kind = 'decision' THEN 'decision-task-start' ELSE '' END`,
  'Activity result has the wrong start type',
)
definitions.push({
  type: 'trigger',
  name: 'activities_identity_immutable',
  sql:
    `CREATE TRIGGER activities_identity_immutable BEFORE UPDATE ON activities
  BEGIN SELECT RAISE(ABORT, 'Activity identity and completed result are immutable')` +
    ` WHERE NEW.activityId != OLD.activityId OR NEW.kind != OLD.kind
  OR (OLD.resultOfActivityId IS NOT NULL AND NEW.resultOfActivityId IS NOT OLD.resultOfActivityId); END`,
})
for (const [table, kind] of [
  ['enrollments', 'enrollment'],
  ['raw_events', 'raw-event'],
  ['maintenance_instructions', 'maintenance-instruction'],
] as const) {
  typedTrigger(
    table,
    'activity_type',
    `COALESCE((SELECT kind FROM activities WHERE activityId = NEW.activityId), '') != '${kind}'`,
    'Domain row has the wrong activity type',
  )
}
typedTrigger(
  'maintenance_instructions',
  'source_type',
  '(NEW.resumesActivityId IS NOT NULL AND COALESCE((SELECT kind FROM maintenance_instructions' +
    ` WHERE activityId = NEW.resumesActivityId), '') != 'silence')
  OR (NEW.referenceTaskStartActivityId IS NOT NULL AND COALESCE((SELECT kind FROM activities` +
    " WHERE activityId = NEW.referenceTaskStartActivityId), '') NOT IN ('summary-batch-start', 'decision-task-start'))",
  'Instruction has the wrong source type',
)
// Persisted identities and accepted evidence never change in place. Rebuild constructs a new
// target from selected facts; it does not edit these rows to resemble the selected history.
for (const table of [
  'session_metadata',
  'enrollments',
  'raw_events',
  'inheritance_owners',
  'routes',
  'request_payloads',
  'maintenance_instructions',
]) {
  const name = `${table}_immutable`
  definitions.push({
    type: 'trigger',
    name,
    sql: `CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'Accepted facts are immutable'); END`,
  })
}

definitions.push(...BUSINESS_SCHEMA_DEFINITIONS)

/** Sole current creation definition; a resource fixture with no enrollment is not a published target. */
export const SESSION_SCHEMA_SQL = definitions.map((definition) => definition.sql + ';').join('\n')
/** Fixed format inventory for bounded empty-target classification, not a generic query surface. */
export const SESSION_TABLE_NAMES: readonly string[] = Object.freeze(
  definitions
    .filter((definition) => definition.type === 'table')
    .map((definition) => definition.name),
)

/** Fixed domain reads shared by the worker and query-plan verification, never an arbitrary SQL command surface. */
export const SESSION_READS = Object.freeze({
  identity: 'SELECT sessionId, meterSignature, parentSessionId FROM session_metadata LIMIT 2',
  enrollment: 'SELECT activityId FROM enrollments LIMIT 1',
  instructionTail: 'SELECT * FROM maintenance_instructions ORDER BY activityId DESC LIMIT 1',
  resumeBySilence: 'SELECT * FROM maintenance_instructions WHERE resumesActivityId=?',
  rawRefs:
    `SELECT raw.activityId, raw.seq, raw.eventType, raw.eventHash, activity.kind AS activityKind
    FROM raw_events AS raw LEFT JOIN activities AS activity ON activity.activityId=raw.activityId WHERE raw.seq>=?` +
    ' AND raw.seq<? ORDER BY raw.seq',
  completeBlockSample: `SELECT sample.*, context.basisActivityId FROM block_measurements AS sample
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId
    WHERE sample.blockNumber=? AND sample.reducedContextTokens IS NOT NULL AND sample.minimalContextTokens IS NOT NULL
    ORDER BY sample.activityId DESC LIMIT 1`,
  historyAnchor:
    'SELECT * FROM foreground_history_measurements ORDER BY dependsOnActivityId DESC,activityId DESC LIMIT 1',
})

// SHA-256 of the ordered sqlite_schema rows below, from the original DDL. Match the
// whole definition, never a missing column or a version claim. No old SQL is executed.
const previousSchemas = new Set([
  '61eb977a0f1d88e41ba1fb6993ec74753c1c7b66a3d7798765cb798932aee684', // 0.1.0
  '52682c32602f553b6b65d2977a7a5fcba20807d8c40f665d9b7c7ae2003433bd', // 0.1.1
  '4929cdd13cf90c0c3bac3996fd6e37ae23ccd8992f6d2f226a90bad99723b653', // before distilled
])

/** Pure schema inspection. Only file classification may identify an incompatible database. */
export function validateSessionSchema(
  database: DatabaseSync,
  identifyPrevious = false,
): 'current' | 'previous' {
  const actual = database
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE substr(name, 1, 7) != 'sqlite_' ORDER BY name",
    )
    .all()
  const expected = [...definitions].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )
  const mismatch = expected.find((definition, index) => {
    const row = actual[index]
    return (
      row?.type !== definition.type || row.name !== definition.name || row.sql !== definition.sql
    )
  })
  if (actual.length === expected.length && !mismatch) return 'current'
  if (
    identifyPrevious &&
    previousSchemas.has(createHash('sha256').update(JSON.stringify(actual)).digest('hex'))
  )
    return 'previous'
  throw new Error('Incomplete or foreign session schema' + (mismatch ? ': ' + mismatch.name : ''))
}
