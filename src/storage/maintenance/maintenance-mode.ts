import type { AcceptSilence, AcceptResume } from './maintenance-types.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { SESSION_READS } from '../core/schema.js'
import { DomainCommandRejected, integer, nullableText, transaction } from '../core/sql-domain.js'
import { activityId } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type { MaintenanceInstruction, MaintenanceMode } from './maintenance-types.js'

type WithoutReason<T> = T extends unknown ? Omit<T, 'reasonJson'> : never
export type MaintenanceInstructionReference = WithoutReason<MaintenanceInstruction>
export interface MaintenanceModeReference {
  readonly mode: MaintenanceMode['mode']
  readonly instruction: MaintenanceInstructionReference | null
}
type Row = Record<string, SQLOutputValue>

/** Pure short-read ownership: overview already owns its consistent transaction, while a
 * standalone public mode read fixes the tail and its bounded source proofs in this view. */
function consistent<T>(database: DatabaseSync, read: () => T): T {
  return database.isTransaction ? read() : transaction(database, false, read)
}
function reference(database: DatabaseSync, row: Row): MaintenanceInstructionReference {
  const id = activityId(integer(row.activityId))
  const actual = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  if (actual?.kind !== 'maintenance-instruction' || actual.resultOfActivityId !== null)
    throw new Error('Maintenance instruction has a broken actual activity')
  if (row.kind === 'silence' && row.resumesActivityId === null) {
    const task =
      row.referenceTaskStartActivityId === null
        ? null
        : activityId(integer(row.referenceTaskStartActivityId))
    if (task !== null) {
      const source = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(task)
      if (source?.kind !== 'summary-batch-start' && source?.kind !== 'decision-task-start')
        throw new Error('Maintenance silence lost its real failure task')
    }
    return {
      activityId: id,
      kind: 'silence',
      resumesActivityId: null,
      referenceTaskStartActivityId: task,
    }
  }
  if (row.kind === 'resume' && row.referenceTaskStartActivityId === null) {
    const silence = activityId(integer(row.resumesActivityId))
    const source = database
      .prepare(
        `SELECT instruction.kind,actual.kind AS activityKind FROM maintenance_instructions AS instruction
      LEFT JOIN activities AS actual ON actual.activityId=instruction.activityId WHERE instruction.activityId=?`,
      )
      .get(silence)
    if (
      silence >= id ||
      source?.kind !== 'silence' ||
      source.activityKind !== 'maintenance-instruction'
    )
      throw new Error('Maintenance resume lost its real earlier silence')
    return {
      activityId: id,
      kind: 'resume',
      resumesActivityId: silence,
      referenceTaskStartActivityId: null,
    }
  }
  throw new Error('Invalid persisted maintenance instruction')
}
function instruction(database: DatabaseSync, row: Row): MaintenanceInstruction {
  const value = reference(database, row)
  const reasonJson = nullableText(row.reasonJson)
  if (reasonJson !== null && canonicalJson(JSON.parse(reasonJson)) !== reasonJson)
    throw new Error('Persisted reason is not canonical JSON')
  return { ...value, reasonJson }
}

/** Pure scalar current reference, never error/response/control bodies. A checked empty tail
 * proves normal mode; malformed promised references fail instead of becoming normal mode. */
export function readMaintenanceModeReference(database: DatabaseSync): MaintenanceModeReference {
  return consistent(database, () => {
    const row = database
      .prepare(
        'SELECT activityId,kind,resumesActivityId,referenceTaskStartActivityId FROM maintenance_instructions' +
          ' ORDER BY activityId DESC LIMIT 1',
      )
      .get()
    const current = row === undefined ? null : reference(database, row)
    return { mode: current?.kind === 'silence' ? 'silenced' : 'normal', instruction: current }
  })
}
/** Pure public mode/detail read. It deliberately fetches the selected reason, sharing the
 * exact same source/role interpretation as the scalar overview reference. */
export function readMaintenanceMode(database: DatabaseSync): MaintenanceMode {
  return consistent(database, () => {
    const row = database.prepare(SESSION_READS.instructionTail).get()
    const current = row === undefined ? null : instruction(database, row)
    return { mode: current?.kind === 'silence' ? 'silenced' : 'normal', instruction: current }
  })
}
/** Pure indexed completion lookup used by successful-resume replay. No instruction is
 * created/repaired, and one silence's partial unique key remains the completion evidence. */
export function readMaintenanceResume(
  database: DatabaseSync,
  silence: ActivityId,
): MaintenanceInstruction | undefined {
  return consistent(database, () => {
    const row = database.prepare(SESSION_READS.resumeBySilence).get(silence)
    return row === undefined ? undefined : instruction(database, row)
  })
}

/** Pure declared-field instruction projection before asynchronous send. Only reason is
 * canonical JSON, as before; independent silence choices are never content-deduplicated. */
export function prepareSilence(original: AcceptSilence): AcceptSilence {
  const referenceTaskStartActivityId =
    original.referenceTaskStartActivityId === null
      ? null
      : activityId(original.referenceTaskStartActivityId)
  const reason = original.reason === null ? null : JSON.parse(canonicalJson(original.reason))
  return { referenceTaskStartActivityId, reason }
}
/** Pure declared-field resume projection, matching the original public ID-before-reason
 * check order. Irrelevant object properties are never read or put on the current wire. */
export function prepareResume(original: AcceptResume): AcceptResume {
  const resumesActivityId = activityId(original.resumesActivityId)
  const reason = original.reason === null ? null : JSON.parse(canonicalJson(original.reason))
  return { resumesActivityId, reason }
}

/** One real accepted choice, committed with its activity. The response owner invokes it
 * once; independent choices with equal reasons are distinct facts, never content-deduped. */
export function acceptSilence(
  database: DatabaseSync,
  original: AcceptSilence,
): MaintenanceInstruction {
  const request = prepareSilence(original)
  const reasonJson = request.reason === null ? null : canonicalJson(request.reason)
  return transaction(database, true, () => {
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run()
            .lastInsertRowid,
        ),
      ),
    )
    if (request.referenceTaskStartActivityId !== null) {
      const source = database
        .prepare('SELECT kind FROM activities WHERE activityId=?')
        .get(request.referenceTaskStartActivityId)
      if (source?.kind !== 'summary-batch-start' && source?.kind !== 'decision-task-start')
        throw new DomainCommandRejected('Instruction has the wrong source type')
    }
    database
      .prepare(
        'INSERT INTO maintenance_instructions(activityId,kind,resumesActivityId,referenceTaskStartActivityId,reasonJson) ' +
          "VALUES (?,'silence',NULL,?,?)",
      )
      .run(id, request.referenceTaskStartActivityId, reasonJson)
    return {
      activityId: id,
      kind: 'silence',
      resumesActivityId: null,
      referenceTaskStartActivityId: request.referenceTaskStartActivityId,
      reasonJson,
    }
  })
}

/** Same silence is the actual completion source. Fact plus the existing partial unique
 * constraint make resume replay idempotent, with no new phase or completion shell. */
export function acceptResume(
  database: DatabaseSync,
  original: AcceptResume,
): { readonly instruction: MaintenanceInstruction; readonly changed: boolean } {
  const request = prepareResume(original)
  const reasonJson = request.reason === null ? null : canonicalJson(request.reason)
  return transaction(database, true, () => {
    const accepted = readMaintenanceResume(database, request.resumesActivityId)
    if (accepted !== undefined) {
      if (accepted.kind !== 'resume')
        throw new Error('Persisted resume has the wrong instruction type')
      if (accepted.reasonJson !== reasonJson)
        throw new DomainCommandRejected('Conflicting successful resume')
      return { instruction: accepted, changed: false }
    }
    const current = readMaintenanceMode(database).instruction
    if (current?.kind !== 'silence' || current.activityId !== request.resumesActivityId)
      throw new DomainCommandRejected('Resume does not reference the current silence')
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO maintenance_instructions(activityId,kind,resumesActivityId,referenceTaskStartActivityId,reasonJson) ' +
          "VALUES (?,'resume',?,NULL,?)",
      )
      .run(id, request.resumesActivityId, reasonJson)
    return {
      instruction: {
        activityId: id,
        kind: 'resume',
        resumesActivityId: request.resumesActivityId,
        referenceTaskStartActivityId: null,
        reasonJson,
      },
      changed: true,
    }
  })
}
