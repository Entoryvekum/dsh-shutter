import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  inspectPreparationAudit,
  PreparationAuditSchema,
} from '../../maintenance/preparation-records.js'
import {
  isSuccessfulMaintenanceTermination,
  readMaintenanceStreamOutcome,
} from '../../maintenance/maintenance-response.js'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { readCurrentQuality } from '../accounting/quality-period.js'
import {
  DomainCommandRejected,
  integer,
  safeInteger,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber } from '../primitives.js'
import type { ActivityId } from '../primitives.js'
import type {
  BeginSummaryBatch,
  CompleteSummary,
  RecordSummaryValidation,
  SummaryBatchStart,
  SummaryCompletion,
  SummaryValidation,
} from './maintenance-types.js'
import { WaitingChanges } from '../accounting/waiting.js'

type Row = Record<string, SQLOutputValue>
function exact(value: unknown, names: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== names
  )
    throw new TypeError('Invalid complete summary command shape')
}
function targets(values: readonly number[], nonempty: boolean): void {
  if (!Array.isArray(values) || (nonempty && values.length === 0))
    throw new TypeError('Summary requires an explicit nonempty target list')
  let previous = 0
  for (const value of values) {
    blockNumber(value)
    if (value <= previous) throw new TypeError('Summary targets must be distinct and ordered')
    previous = value
  }
}

/** Pure detached ingress; independent task owners are never deduplicated by input content. */
export function prepareSummaryBatch(original: BeginSummaryBatch): BeginSummaryBatch {
  const input = JSON.parse(canonicalJson(original)) as BeginSummaryBatch
  if (input.kind === 'fresh') {
    exact(input, 'basisActivityId,blockNumbers,instruction,kind,sourceEndActivityId')
    activityId(input.sourceEndActivityId)
    activityBasis(input.basisActivityId)
    targets(input.blockNumbers, true)
    if (input.sourceEndActivityId > input.basisActivityId)
      throw new TypeError('Summary source exceeds its fixed basis')
  } else if (input.kind === 'retry') {
    exact(input, 'kind,retryOfBatchStartActivityId')
    activityId(input.retryOfBatchStartActivityId)
  } else throw new TypeError('Unknown summary source')
  return input
}
/** Pure actual validation input. Multiple real validations may refer to one call end. */
export function prepareSummaryValidation(
  original: RecordSummaryValidation,
): RecordSummaryValidation {
  const input = JSON.parse(canonicalJson(original)) as RecordSummaryValidation
  exact(input, 'callEndActivityId,diagnostic,targets')
  activityId(input.callEndActivityId)
  if (!Array.isArray(input.targets))
    throw new TypeError('Summary validation requires explicit checked targets')
  const seen = new Set<number>()
  for (const target of input.targets) {
    exact(target, 'blockNumber,reason,status')
    blockNumber(target.blockNumber)
    if (
      seen.has(target.blockNumber) ||
      !['accepted', 'partial', 'rejected', 'retry-batch'].includes(target.status)
    )
      throw new TypeError('Invalid summary validation target')
    seen.add(target.blockNumber)
  }
  return input
}
/** Pure replay of canonical audit. Source/anchor monitoring is not a storage rejection;
 * real source verification belongs to the caller's fixed public DSH material. */
export function prepareSummaryCompletion(original: CompleteSummary): CompleteSummary {
  const input = JSON.parse(canonicalJson(original)) as CompleteSummary
  exact(input, 'batchStartActivityId,results')
  activityId(input.batchStartActivityId)
  if (!Array.isArray(input.results))
    throw new TypeError('Summary completion requires explicit results')
  const ordered = [...input.results].sort((left, right) => left.blockNumber - right.blockNumber)
  targets(
    ordered.map((result) => result.blockNumber),
    true,
  )
  const results = ordered.map((result) => {
    exact(result, 'acceptedAtValidationActivityId,audit,blockNumber,minimal,reduced,retentionLevel')
    activityId(result.acceptedAtValidationActivityId)
    if (
      typeof result.reduced !== 'string' ||
      typeof result.minimal !== 'string' ||
      result.minimal.length === 0 ||
      !Number.isInteger(result.retentionLevel) ||
      result.retentionLevel < 0 ||
      result.retentionLevel > 4
    )
      throw new TypeError('Summary requires readable text and an initial rating in 0..4')
    if (!result.reduced.isWellFormed() || !result.minimal.isWellFormed())
      throw new TypeError('Summary text must be well-formed Unicode')
    const audit = PreparationAuditSchema.parse(result.audit)
    const replay = inspectPreparationAudit(audit, [])
    if (
      audit[0].id !== result.blockNumber ||
      replay.reduced !== result.reduced ||
      replay.minimal !== result.minimal ||
      replay.rating.retentionLevel !== result.retentionLevel
    )
      throw new TypeError('Canonical summary audit does not reproduce its accepted result')
    return { ...result, audit }
  })
  return { ...input, results }
}

/** Dictionary ownership is the enclosing source transaction; equality is checked on collision. */
function payload(database: DatabaseSync, value: unknown): string {
  const content = canonicalJsonHash(value)
  const old = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(content.hash)
  if (old === undefined)
    database.prepare('INSERT INTO request_payloads VALUES (?,?)').run(content.hash, content.json)
  else if (old.payloadJson !== content.json)
    throw new Error('Summary payload content-address collision')
  return content.hash
}
function readPayload(database: DatabaseSync, id: SQLOutputValue | undefined): unknown {
  const address = text(id)
  const row = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(address)
  if (row === undefined) throw new Error('Summary source has no promised instruction/content')
  const json = text(row.payloadJson)
  const value: unknown = JSON.parse(json)
  const content = canonicalJsonHash(value)
  if (content.hash !== address || content.json !== json)
    throw new Error('Summary source content has corrupt canonical identity')
  return value
}
function block(database: DatabaseSync, number: number): Row {
  const row = database
    .prepare(
      'SELECT block.*,seal.kind AS sealKind,seal.resultOfActivityId AS sealResult,' +
        '\n    history.dependsOnActivityId,history.activityId AS historyId,clock.kind' +
        ' AS historyKind,\n    raw.seq AS rawEnd,start.seq AS rawStart,rawParent.kind' +
        ' AS rawKind,startParent.kind AS startKind\n    FROM blocks AS block LEFT JOIN' +
        ' activities AS seal ON seal.activityId=block.sealActivityId\n    LEFT JOIN' +
        ' foreground_history_measurements AS history ON' +
        ' history.activityId=block.foregroundHistoryMeasurementActivityId' +
        '\n    LEFT JOIN activities AS clock ON clock.activityId=history.activityId' +
        '\n    LEFT JOIN raw_events AS raw ON' +
        ' raw.activityId=history.dependsOnActivityId\n    LEFT JOIN activities' +
        ' AS rawParent ON rawParent.activityId=raw.activityId\n    LEFT JOIN raw_events' +
        ' AS start ON start.seq=block.startTagSeq\n    LEFT JOIN activities' +
        ' AS startParent ON startParent.activityId=start.activityId WHERE' +
        ' block.number=?',
    )
    .get(number)
  if (row === undefined || row.sealActivityId === null)
    throw new DomainCommandRejected('Summary target has no complete seal')
  if (
    row.sealKind !== 'block-seal' ||
    row.sealResult !== null ||
    row.historyKind !== 'foreground-history-measurement' ||
    row.rawKind !== 'raw-event' ||
    row.startKind !== 'raw-event' ||
    row.rawEnd !== row.endTagSeq ||
    row.rawStart !== row.startTagSeq
  )
    throw new Error('Summary target has a broken seal/history/raw source')
  if (
    integer(row.dependsOnActivityId) >= integer(row.historyId) ||
    integer(row.historyId) >= integer(row.sealActivityId) ||
    integer(row.rawStart) >= integer(row.rawEnd)
  )
    throw new Error('Summary seal has contradictory original source ordering')
  if (!/^[A-Za-z0-9_-]{43}$/.test(text(row.hash)))
    throw new Error('Summary target has no valid complete block identity')
  return row
}
function batch(
  database: DatabaseSync,
  id: ActivityId,
): { row: Row; numbers: number[]; history: ActivityId } {
  const row = database
    .prepare(
      'SELECT batch.*,actual.kind,actual.resultOfActivityId,end.kind AS endKind,' +
        'end.resultOfActivityId AS endResult\n    FROM summary_batches AS batch' +
        ' LEFT JOIN activities AS actual ON actual.activityId=batch.startActivityId' +
        '\n    LEFT JOIN activities AS end ON end.activityId=batch.endActivityId WHERE' +
        ' batch.startActivityId=?',
    )
    .get(id)
  if (row === undefined) throw new DomainCommandRejected('Summary batch does not exist')
  if (
    row.kind !== 'summary-batch-start' ||
    row.resultOfActivityId !== null ||
    (row.endActivityId !== null &&
      (row.endKind !== 'summary-batch-end' || row.endResult !== row.startActivityId))
  )
    throw new Error('Summary batch has a broken task activity')
  const numbers = database
    .prepare(
      'SELECT blockNumber FROM summary_targets WHERE batchStartActivityId=? ORDER BY blockNumber',
    )
    .all(id)
    .map((target) => integer(target.blockNumber))
  if (numbers.length === 0) throw new Error('Summary batch has no fixed targets')
  let history: ActivityId
  try {
    history = source(
      database,
      integer(row.sourceEndActivityId),
      integer(row.basisActivityId),
      numbers,
    )
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Summary batch lost its promised fixed sources', { cause })
    throw cause
  }
  readPayload(database, row.instructionPayloadId)
  return { row, numbers, history }
}
function source(
  database: DatabaseSync,
  end: number,
  basis: number,
  numbers: readonly number[],
): ActivityId {
  const tail = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (tail === undefined || end > basis || basis > integer(tail.activityId))
    throw new DomainCommandRejected('Summary fixed source/basis is unavailable')
  const sourceBlock = database.prepare('SELECT number FROM blocks WHERE sealActivityId=?').get(end)
  if (sourceBlock === undefined)
    throw new DomainCommandRejected('Summary source is not an accepted seal')
  const selected = block(database, integer(sourceBlock.number))
  for (const number of numbers)
    if (integer(block(database, number).sealActivityId) > end)
      throw new DomainCommandRejected('Summary source does not cover its fixed targets')
  return activityId(integer(selected.historyId))
}
function hasSummary(database: DatabaseSync, current: Row): boolean {
  if (current.summaryActivityId === null) return false
  const row = database
    .prepare(
      'SELECT result.completionActivityId,batch.endActivityId,actual.kind,' +
        'actual.resultOfActivityId,batch.startActivityId,\n    target.blockNumber' +
        ' AS targetNumber,checked.status,validationParent.kind AS validationKind,' +
        'call.taskStartActivityId,taskParent.kind AS taskKind\n    FROM summary_results' +
        ' AS result LEFT JOIN summary_batches AS batch ON' +
        ' batch.endActivityId=result.completionActivityId\n    LEFT JOIN activities' +
        ' AS actual ON actual.activityId=result.completionActivityId\n    LEFT JOIN' +
        ' activities AS taskParent ON taskParent.activityId=batch.startActivityId' +
        '\n    LEFT JOIN summary_targets AS target ON' +
        ' target.batchStartActivityId=batch.startActivityId AND' +
        ' target.blockNumber=result.blockNumber\n    LEFT JOIN summary_validations' +
        ' AS validation ON validation.activityId=result.acceptedAtValidationActivityId' +
        '\n    LEFT JOIN activities AS validationParent ON' +
        ' validationParent.activityId=validation.activityId\n    LEFT JOIN' +
        ' summary_validation_targets AS checked ON' +
        ' checked.validationActivityId=validation.activityId AND' +
        ' checked.blockNumber=result.blockNumber\n    LEFT JOIN maintenance_calls' +
        ' AS call ON call.endActivityId=validation.callEndActivityId WHERE' +
        ' result.completionActivityId=? AND result.blockNumber=?',
    )
    .get(integer(current.summaryActivityId), integer(current.number))
  if (
    row === undefined ||
    row.kind !== 'summary-batch-end' ||
    row.endActivityId !== current.summaryActivityId ||
    row.resultOfActivityId !== row.startActivityId ||
    row.targetNumber !== current.number ||
    row.status !== 'accepted' ||
    row.validationKind !== 'summary-validation' ||
    row.taskKind !== 'summary-batch-start' ||
    row.taskStartActivityId !== row.startActivityId
  )
    throw new Error('Block has a broken completed summary source')
  return true
}

/** A real task start + all frozen targets commit atomically. Retry reads the old immutable
 * source, not an old execution stage; a complete old target set reuses results without a task. */
export function beginSummaryBatch(
  database: DatabaseSync,
  original: BeginSummaryBatch,
): SummaryBatchStart | null {
  const input = prepareSummaryBatch(original)
  return transaction(database, true, () => {
    if (database.prepare('SELECT activityId FROM enrollments LIMIT 1').get() === undefined)
      throw new DomainCommandRejected('Session is not managed')
    let numbers: readonly number[]
    let end: number
    let basis: number
    let instruction: string
    let history: ActivityId
    if (input.kind === 'retry') {
      const prior = batch(database, input.retryOfBatchStartActivityId)
      end = integer(prior.row.sourceEndActivityId)
      basis = integer(prior.row.basisActivityId)
      instruction = text(prior.row.instructionPayloadId)
      history = prior.history
      numbers = prior.numbers.filter((number) => !hasSummary(database, block(database, number)))
      if (numbers.length === 0) return null
    } else {
      numbers = input.blockNumbers
      end = input.sourceEndActivityId
      basis = input.basisActivityId
      history = source(database, end, basis, numbers)
      if (integer(block(database, numbers.at(-1)!).sealActivityId) !== end)
        throw new DomainCommandRejected('Fresh summary must use its last target seal')
      instruction = canonicalJsonHash(input.instruction).hash
    }
    if (readCurrentQuality(database).firstExhaustion !== null)
      throw new DomainCommandRejected('Context is exhausted; cannot start a new summary task')
    for (const number of numbers) {
      const current = block(database, number)
      if (hasSummary(database, current) || current.representation !== 'raw')
        throw new DomainCommandRejected('Summary target is already prepared or no longer raw')
    }
    if (input.kind === 'fresh') instruction = payload(database, input.instruction)
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('summary-batch-start')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO summary_batches(startActivityId,sourceEndActivityId,' +
          'basisActivityId,instructionPayloadId) VALUES (?,?,?,?)',
      )
      .run(id, end, basis, instruction)
    for (const number of numbers)
      database.prepare('INSERT INTO summary_targets VALUES (?,?)').run(id, number)
    return {
      batchStartActivityId: id,
      sourceEndActivityId: activityId(end),
      basisActivityId: activityBasis(basis),
      foregroundHistoryMeasurementActivityId: history,
      instructionPayloadId: instruction,
      blockNumbers: numbers.map(blockNumber),
    }
  })
}

/** Pure proof of the real summary call's terminal source. Failed/unterminated new output
 * cannot acquire accepted status; its response/fee facts and diagnostic validation remain. */
function validationCall(database: DatabaseSync, end: ActivityId, accepted: boolean): ActivityId {
  const row = database
    .prepare(
      'SELECT call.taskStartActivityId,call.endKind,call.endPullObserved,task.kind' +
        ' AS taskKind,\n    actual.kind,actual.resultOfActivityId,call.startActivityId,' +
        'start.kind AS startKind,response.streamOutcomeJson\n    FROM maintenance_calls' +
        ' AS call LEFT JOIN maintenance_responses AS response ON' +
        ' response.endActivityId=call.endActivityId\n    LEFT JOIN activities AS actual' +
        ' ON actual.activityId=call.endActivityId LEFT JOIN activities AS start ON' +
        ' start.activityId=call.startActivityId\n    LEFT JOIN activities AS task ON' +
        ' task.activityId=call.taskStartActivityId WHERE call.endActivityId=?',
    )
    .get(end)
  if (row === undefined)
    throw new DomainCommandRejected('Summary validation has no actual maintenance response')
  if (
    row.kind !== 'maintenance-call-end' ||
    row.startKind !== 'maintenance-call-start' ||
    row.resultOfActivityId !== row.startActivityId ||
    row.taskKind !== 'summary-batch-start' ||
    row.streamOutcomeJson === null
  )
    throw new Error('Summary validation has a broken invocation source')
  const json = text(row.streamOutcomeJson)
  const outcome = readMaintenanceStreamOutcome(JSON.parse(json))
  if (canonicalJson(outcome) !== json)
    throw new Error('Summary invocation outcome is not canonical')
  if (
    accepted &&
    !isSuccessfulMaintenanceTermination(
      text(row.endKind),
      row.endPullObserved === 0n,
      String(outcome.finish?.kind),
      outcome.error !== undefined && outcome.error !== null,
    )
  )
    throw new DomainCommandRejected('Failed or unterminated summary output cannot be accepted')
  return activityId(integer(row.taskStartActivityId))
}
/** A validation owner invokes once; its genuine activity/targets are one atomic fact group.
 * Equal content or a shared call end never merges independent actual validations. */
export function recordSummaryValidation(
  database: DatabaseSync,
  original: RecordSummaryValidation,
): SummaryValidation {
  const input = prepareSummaryValidation(original)
  return transaction(database, true, () => {
    const task = validationCall(
      database,
      input.callEndActivityId,
      input.targets.some((target) => target.status === 'accepted'),
    )
    const fixed = batch(database, task)
    const selected = new Set(fixed.numbers)
    for (const target of input.targets)
      if (!selected.has(target.blockNumber))
        throw new DomainCommandRejected('Validation checks a target outside its summary batch')
    const id = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('summary-validation')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare('INSERT INTO summary_validations VALUES (?,?,?)')
      .run(id, input.callEndActivityId, canonicalJson(input.diagnostic))
    for (const target of input.targets)
      database
        .prepare('INSERT INTO summary_validation_targets VALUES (?,?,?,?)')
        .run(
          id,
          target.blockNumber,
          target.status,
          target.reason === null ? null : canonicalJson(target.reason),
        )
    return { validationActivityId: id }
  })
}
function acceptedValidation(
  database: DatabaseSync,
  result: CompleteSummary['results'][number],
  task: ActivityId,
): void {
  const row = database
    .prepare(
      'SELECT validation.callEndActivityId,actual.kind,target.status FROM' +
        ' summary_validations AS validation\n    LEFT JOIN activities AS actual ON' +
        ' actual.activityId=validation.activityId\n    LEFT JOIN' +
        ' summary_validation_targets AS target ON' +
        ' target.validationActivityId=validation.activityId AND target.blockNumber=?' +
        ' WHERE validation.activityId=?',
    )
    .get(result.blockNumber, result.acceptedAtValidationActivityId)
  if (row === undefined || row.status !== 'accepted')
    throw new DomainCommandRejected('Summary result lacks its real accepted validation')
  if (row.kind !== 'summary-validation')
    throw new Error('Summary accepted validation has a broken activity')
  if (validationCall(database, activityId(integer(row.callEndActivityId)), true) !== task)
    throw new DomainCommandRejected('Summary result validation belongs to another task')
}

/** The real complete batch, full results and their common-clock ratings are already installed.
 * Their new completion transaction invokes this once; command replay returns before it.
 * Only derived pointers/volume/waiting/statistics change: no source identity, payload, rating
 * or validation is allocated, and no current economics/quality is reevaluated here. */
export function projectSummaryCompletion(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Summary projection requires its actual completion transaction')
  const source = database
    .prepare(
      'SELECT batch.startActivityId,batch.sourceEndActivityId,batch.basisActivityId,' +
        'actual.kind,actual.resultOfActivityId,task.kind AS taskKind\n    FROM' +
        ' summary_batches AS batch LEFT JOIN activities AS actual ON' +
        ' actual.activityId=batch.endActivityId\n    LEFT JOIN activities AS task ON' +
        ' task.activityId=batch.startActivityId WHERE batch.endActivityId=?',
    )
    .get(id)
  if (
    source === undefined ||
    source.kind !== 'summary-batch-end' ||
    source.taskKind !== 'summary-batch-start' ||
    source.resultOfActivityId !== source.startActivityId ||
    integer(source.sourceEndActivityId) > integer(source.basisActivityId) ||
    integer(source.basisActivityId) >= integer(source.startActivityId) ||
    integer(source.startActivityId) >= id
  )
    throw new Error('Summary projection lost its actual complete task source')
  const last = database
    .prepare('SELECT number FROM blocks WHERE sealActivityId=?')
    .get(integer(source.sourceEndActivityId))
  if (last === undefined) throw new Error('Summary projection lost its original common source seal')
  let clock: Row
  try {
    clock = block(database, integer(last.number))
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Summary projection lost its promised sealed source', { cause })
    throw cause
  }
  const rows = database
    .prepare(
      'SELECT target.blockNumber,result.completionActivityId,rating.retentionLevel,' +
        'rating.foregroundHistoryMeasurementActivityId\n    FROM summary_targets' +
        ' AS target LEFT JOIN summary_results AS result ON' +
        ' result.completionActivityId=? AND result.blockNumber=target.blockNumber' +
        '\n    LEFT JOIN block_ratings AS rating ON' +
        ' rating.activityId=result.completionActivityId AND' +
        ' rating.blockNumber=result.blockNumber\n    WHERE' +
        ' target.batchStartActivityId=? ORDER BY target.blockNumber',
    )
    .all(id, integer(source.startActivityId))
  if (rows.length === 0) throw new Error('Summary projection has no complete fixed targets')
  // Current schema's accepted_source trigger forbids results outside these actual targets;
  // the left join additionally proves every fixed target retained its result and rating.
  const waiting = new WaitingChanges(database, id)
  let removedTokens = 0n
  let missing = 0n
  for (const result of rows) {
    const contribution = projectSummaryTarget(database, id, source, clock, result, waiting)
    removedTokens += contribution.removedTokens
    missing += contribution.missing
  }
  waiting.save()
  const volume = database
    .prepare('SELECT pendingTokens,pendingMeasurements FROM preparation_volume LIMIT 1')
    .get()
  const statistics = database
    .prepare('SELECT summarizedBlocks FROM session_statistics LIMIT 1')
    .get()
  if (volume === undefined || statistics === undefined)
    throw new Error('Summary completion has no current aggregates')
  const remaining = BigInt(integer(volume.pendingMeasurements)) - missing
  if (remaining < 0n) throw new Error('Summary completion removed absent missing-volume work')
  database
    .prepare('UPDATE preparation_volume SET pendingTokens=?,pendingMeasurements=?')
    .run(
      safeInteger(BigInt(signedInteger(volume.pendingTokens)) - removedTokens),
      safeInteger(remaining),
    )
  database
    .prepare('UPDATE session_statistics SET summarizedBlocks=?')
    .run(safeInteger(BigInt(integer(statistics.summarizedBlocks)) + BigInt(rows.length)))
}

/** Per-target source proof and projection in the original completion TX. The shared
 * WaitingChanges and signed first-volume contribution are never replaced by later samples. */
function projectSummaryTarget(
  database: DatabaseSync,
  id: ActivityId,
  source: Row,
  clock: Row,
  result: Row,
  waiting: WaitingChanges,
) {
  let removedTokens = 0n
  let missing = 0n
  const number = integer(result.blockNumber)
  if (
    result.completionActivityId !== BigInt(id) ||
    result.foregroundHistoryMeasurementActivityId !== clock.historyId ||
    result.retentionLevel === null ||
    integer(result.retentionLevel) > 4
  )
    throw new Error('Summary projection lost its complete result/common-clock rating')
  let current: Row
  try {
    current = block(database, number)
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Summary projection lost its promised sealed target', { cause })
    throw cause
  }
  if (integer(current.sealActivityId) > integer(source.sourceEndActivityId))
    throw new Error('Summary projection escaped its original source seal')
  if (current.summaryActivityId !== null || current.representation !== 'raw')
    throw new Error('Summary projection was already applied or changed its original representation')
  waiting.exit(number)
  if (current.volumeMeasurementActivityId === null) missing++
  else {
    const sample = database
      .prepare(
        'SELECT sample.blockNumber,sample.rawContextTokens,sample.hiddenContextTokens,' +
          'sample.ratingActivityId,\n        actual.kind,context.kind AS contextKind FROM' +
          ' block_measurements AS sample LEFT JOIN activities AS actual ON' +
          ' actual.activityId=sample.activityId\n        LEFT JOIN local_measurements' +
          ' AS context ON context.activityId=sample.contextMeasurementActivityId WHERE' +
          ' sample.activityId=?',
      )
      .get(integer(current.volumeMeasurementActivityId))
    if (
      sample === undefined ||
      sample.kind !== 'block-measurement' ||
      !['context', 'plan', 'after'].includes(String(sample.contextKind)) ||
      integer(sample.blockNumber) !== number ||
      sample.ratingActivityId !== null
    )
      throw new Error('First preparation volume has a broken original sample')
    removedTokens +=
      BigInt(integer(sample.rawContextTokens)) - BigInt(integer(sample.hiddenContextTokens))
  }
  database
    .prepare(
      'UPDATE blocks SET summaryActivityId=?,currentRatingActivityId=?,' +
        'expiryActivityId=NULL,volumeMeasurementActivityId=NULL WHERE number=?',
    )
    .run(id, id, number)
  return { removedTokens, missing }
}

/** The real batch end proves completion/idempotence. First acceptance atomically installs all
 * texts/ratings, removes old unknown membership/first volume and updates statistics. Later
 * current properties, exhaustion and silence cannot rewrite or invalidate that accepted fact. */
export function completeSummary(
  database: DatabaseSync,
  original: CompleteSummary,
): { acceptance: SummaryCompletion; changed: boolean } {
  const input = prepareSummaryCompletion(original)
  return transaction(database, true, () => {
    const fixed = batch(database, input.batchStartActivityId)
    if (
      canonicalJson(fixed.numbers) !==
      canonicalJson(input.results.map((result) => result.blockNumber))
    )
      throw new DomainCommandRejected('Summary completion must cover every fixed target exactly')
    for (const result of input.results) {
      acceptedValidation(database, result, input.batchStartActivityId)
      if (result.audit[0].hash !== text(block(database, result.blockNumber).hash).slice(0, 8))
        throw new DomainCommandRejected('Summary audit has a different original block identity')
    }
    if (fixed.row.endActivityId !== null) return replayCompleteSummary(database, input, fixed)
    for (const result of input.results) {
      const current = block(database, result.blockNumber)
      if (hasSummary(database, current) || current.representation !== 'raw')
        throw new DomainCommandRejected('Another complete summary already owns this target')
    }
    const id = activityId(
      integer(
        BigInt(
          database
            .prepare(
              "INSERT INTO activities(kind,resultOfActivityId) VALUES ('summary-batch-end',?)",
            )
            .run(input.batchStartActivityId).lastInsertRowid,
        ),
      ),
    )
    database
      .prepare('UPDATE summary_batches SET endActivityId=? WHERE startActivityId=?')
      .run(id, input.batchStartActivityId)
    for (const result of input.results) {
      database
        .prepare('INSERT INTO summary_results VALUES (?,?,?,?,?,?)')
        .run(
          id,
          result.blockNumber,
          payload(database, result.reduced),
          payload(database, result.minimal),
          payload(database, result.audit),
          result.acceptedAtValidationActivityId,
        )
      database
        .prepare('INSERT INTO block_ratings VALUES (?,?,?,?)')
        .run(id, result.blockNumber, result.retentionLevel, fixed.history)
    }
    projectSummaryCompletion(database, id)
    return {
      acceptance: {
        completionActivityId: id,
        foregroundHistoryMeasurementActivityId: fixed.history,
      },
      changed: true,
    }
  })
}

/** Pure completed-batch content/clock proof, at the original replay position after
 * accepted validation/audit identity checks and before every new-summary ownership check. */
function replayCompleteSummary(
  database: DatabaseSync,
  input: CompleteSummary,
  fixed: ReturnType<typeof batch>,
) {
  const id = activityId(integer(fixed.row.endActivityId))
  const completed = database
    .prepare(
      'SELECT blockNumber FROM summary_results WHERE completionActivityId=? ORDER BY blockNumber',
    )
    .all(id)
    .map((row) => integer(row.blockNumber))
  if (canonicalJson(completed) !== canonicalJson(fixed.numbers))
    throw new Error('Completed batch lost its exact target/result correspondence')
  for (const result of input.results) {
    const old = database
      .prepare(
        'SELECT result.*,rating.retentionLevel,' +
          'rating.foregroundHistoryMeasurementActivityId FROM summary_results AS result' +
          '\n          LEFT JOIN block_ratings AS rating ON' +
          ' rating.activityId=result.completionActivityId AND' +
          ' rating.blockNumber=result.blockNumber WHERE result.completionActivityId=? AND' +
          ' result.blockNumber=?',
      )
      .get(id, result.blockNumber)
    if (old === undefined) throw new Error('Completed batch lost a promised result')
    if (integer(old.foregroundHistoryMeasurementActivityId) !== fixed.history)
      throw new Error('Completed summary rating lost its original common clock')
    if (
      old.acceptedAtValidationActivityId !== BigInt(result.acceptedAtValidationActivityId) ||
      integer(old.retentionLevel) !== result.retentionLevel
    )
      throw new DomainCommandRejected('Conflicting completed summary acceptance')
    for (const [column, value] of [
      ['reducedPayloadId', result.reduced],
      ['minimalPayloadId', result.minimal],
      ['auditPayloadId', result.audit],
    ] as const) {
      if (canonicalJson(readPayload(database, old[column])) !== canonicalJson(value))
        throw new DomainCommandRejected('Conflicting completed summary content')
    }
  }
  return {
    acceptance: {
      completionActivityId: id,
      foregroundHistoryMeasurementActivityId: fixed.history,
    },
    changed: false,
  }
}
