import { readDistillation } from './distillation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import {
  acceptContextSource,
  acceptHistorySource,
  prepareHistorySource,
  validateContextReadings,
} from '../accounting/context-source.js'
import {
  readAdoptedBeforeSource,
  readApplicationAfterReference,
  readHistoricalReceiptAfter,
  validateApplicationSource,
} from './application-sources.js'
import { adoptAfterQualityBaseline } from './application-quality.js'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import type { ShutterReplacement } from '../../source/replacement-carrier.js'
import { readPayloadSource } from '../accounting/payloads.js'
import { insertRaw } from '../core/raw.js'
import { prepareEvent } from '../core/source-events.js'
import type { PreparedEvent } from '../core/source-events.js'
import { WaitingChanges } from '../accounting/waiting.js'
import {
  readCurrentBlockSources,
  readImmutableBlockSources,
} from '../reads/block-current-sources.js'
import { readDecisionContextSource } from './decision-sources.js'
import { readBlockSample, readLatestBlockReceipt } from '../reads/reads.js'
import { readMaintenanceTaskSource } from './task-sources.js'
import {
  DomainCommandRejected,
  integer,
  signedInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../primitives.js'
import type {
  AcceptReplacement,
  AdoptBefore,
  AdoptedBeforeSource,
  AfterReading,
  ApplicationSource,
  ApplicationTarget,
  BeforeAdoption,
  PendingApplications,
  ReadPendingApplications,
  ReplacementAcceptance,
} from './maintenance-types.js'
import type { RawRef } from '../core/source-types.js'
import type { ActivityId, BlockRepresentation, RawCut } from '../primitives.js'

type Row = Record<string, SQLOutputValue>
function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid exact application input')
}
/** Pure detached selector. Null means the current pending index, never historical decisions. */
export function prepareReadPendingApplications(
  original: ReadPendingApplications,
): ReadPendingApplications {
  const input = JSON.parse(canonicalJson(original)) as ReadPendingApplications
  exact(input, 'decisionActivityId')
  if (input.decisionActivityId !== null) activityId(input.decisionActivityId)
  return input
}
/** Pure detached before ingress; SQL decides actual source validity and adoption, not shape. */
export function prepareAdoptBefore(original: AdoptBefore): AdoptBefore {
  const input = JSON.parse(canonicalJson(original)) as AdoptBefore
  exact(input, 'decisionActivityId,source')
  activityId(input.decisionActivityId)
  if (input.source?.kind === 'existing') {
    exact(input.source, 'kind,measurementActivityId')
    activityId(input.source.measurementActivityId)
  } else if (input.source?.kind === 'reading') {
    exact(input.source, 'context,history,kind')
    validateContextReadings(input.source)
  } else throw new TypeError('Before requires exactly one existing or actual reading source')
  return input
}
/** A committed parent promised this source; admission rejection cannot turn its damage into absence. */
function promised<T>(read: () => T): T {
  try {
    return read()
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Application lost its promised accepted source', { cause })
    throw cause
  }
}
function enrolled(database: DatabaseSync): void {
  const row = database
    .prepare(
      'SELECT actual.kind FROM enrollments AS root LEFT JOIN activities AS actual ON' +
        ' actual.activityId=root.activityId LIMIT 1',
    )
    .get()
  if (row === undefined) throw new DomainCommandRejected('Session is not managed')
  if (row.kind !== 'enrollment') throw new Error('Application lost its real enrollment')
}
function raw(row: Row | undefined): RawRef {
  if (
    row === undefined ||
    row.kind !== 'raw-event' ||
    !/^[0-9a-f]{64}$/.test(text(row.eventHash)) ||
    text(row.eventType).length === 0
  )
    throw new Error('Application lost its actual complete raw source')
  return {
    activityId: activityId(integer(row.activityId)),
    seq: rawSeq(integer(row.seq)),
    eventType: text(row.eventType),
    eventHash: text(row.eventHash),
  }
}
/** Pure receipt-specific parent proof. Generic original raw may legitimately end a foreground
 * request; a permanent replacement receipt must retain its independent raw identity. */
function receiptRaw(row: Row | undefined): RawRef {
  const source = raw(row)
  if (row!.resultOfActivityId !== null)
    throw new Error('Replacement receipt raw has a foreground result association')
  return source
}
function currentCut(database: DatabaseSync): PendingApplications['rawEnd'] {
  const row = database
    .prepare(
      'SELECT raw.*,actual.kind FROM raw_events AS raw LEFT JOIN activities AS actual' +
        ' ON actual.activityId=raw.activityId ORDER BY raw.seq DESC LIMIT 1',
    )
    .get()
  return rawCut(row === undefined ? 0 : raw(row).seq + 1)
}
/** Pure addressed permanent decision source, independent of today's pending collection. */
function authorizationHeader(
  database: DatabaseSync,
  d: ActivityId,
): { key: string; task: ActivityId; history: ActivityId } {
  const row = database
    .prepare(
      'SELECT decision.decisionKey,actual.kind,actual.resultOfActivityId,' +
        'task.foregroundHistoryMeasurementActivityId\n    FROM decisions AS decision' +
        ' LEFT JOIN activities AS actual ON actual.activityId=decision.activityId' +
        '\n    LEFT JOIN decision_tasks AS task ON' +
        ' task.startActivityId=actual.resultOfActivityId WHERE decision.activityId=?',
    )
    .get(d)
  if (row === undefined) {
    if (
      database.prepare('SELECT kind FROM activities WHERE activityId=?').get(d)?.kind === 'decision'
    )
      throw new Error('Actual decision lost its completed application row')
    throw new DomainCommandRejected('Application decision does not exist')
  }
  if (row.kind !== 'decision' || row.resultOfActivityId === null)
    throw new Error('Application lost its actual decision/task source')
  const task = activityId(integer(row.resultOfActivityId))
  const source = promised(() => readMaintenanceTaskSource(database, task))
  if (source.purpose !== 'decision' || source.endActivityId !== d)
    throw new Error('Application decision has no actual complete task')
  const context = promised(() =>
    readDecisionContextSource(database, source.contextMeasurementActivityId),
  )
  const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
  const key = text(row.decisionKey)
  if (context.history !== history || key.length === 0)
    throw new Error('Application changed its original common history/key')
  return { key, task, history }
}
/** Pure current execution proof. Pending is only a projection: each authorized pair must
 * have exactly one pending/receipt outcome. Historical replay does not enumerate this set. */
function authorization(
  database: DatabaseSync,
  d: ActivityId,
  pendingOnly = false,
): ReturnType<typeof authorizationHeader> & {
  targets: readonly (Row & { readonly sourceRepresentation: BlockRepresentation })[]
} {
  const header = authorizationHeader(database, d)
  const orphan = database
    .prepare(
      'SELECT pending.blockNumber FROM pending_applications AS pending LEFT JOIN' +
        ' authorized_applications AS authorized\n    ON' +
        ' authorized.decisionActivityId=pending.decisionActivityId AND' +
        ' authorized.blockNumber=pending.blockNumber\n    WHERE' +
        ' pending.decisionActivityId=? AND authorized.blockNumber IS NULL LIMIT 1',
    )
    .get(d)
  if (orphan !== undefined) throw new Error('Pending application lost its permanent authorization')
  const targets = pendingOnly
    ? database
        .prepare(
          'SELECT pending.blockNumber,pending.blockNumber AS pendingBlock,' +
            'receipt.activityId AS receiptId\n    FROM pending_applications AS pending' +
            ' LEFT JOIN replacement_receipts AS receipt ON' +
            ' receipt.decisionActivityId=pending.decisionActivityId AND' +
            ' receipt.blockNumber=pending.blockNumber\n    WHERE' +
            ' pending.decisionActivityId=? ORDER BY pending.blockNumber',
        )
        .all(d)
    : database
        .prepare(
          'SELECT authorized.blockNumber,pending.blockNumber AS pendingBlock,' +
            'receipt.activityId AS receiptId\n    FROM authorized_applications' +
            ' AS authorized LEFT JOIN pending_applications AS pending ON' +
            ' pending.decisionActivityId=authorized.decisionActivityId AND' +
            ' pending.blockNumber=authorized.blockNumber\n    LEFT JOIN' +
            ' replacement_receipts AS receipt ON' +
            ' receipt.decisionActivityId=authorized.decisionActivityId AND' +
            ' receipt.blockNumber=authorized.blockNumber\n    WHERE' +
            ' authorized.decisionActivityId=? ORDER BY authorized.blockNumber',
        )
        .all(d)
  const acceptedTargets = targets.map((target) => {
    if ((target.pendingBlock === null) === (target.receiptId === null))
      throw new Error('Application pending disagrees with its actual receipt')
    const sourceRepresentation = promised(() =>
      validateApplicationSource(database, d, blockNumber(integer(target.blockNumber))),
    )
    if (target.receiptId !== null)
      receiptRaw(
        database
          .prepare(
            'SELECT raw.*,actual.kind,actual.resultOfActivityId FROM raw_events AS raw' +
              ' LEFT JOIN activities AS actual ON actual.activityId=raw.activityId WHERE' +
              ' raw.activityId=?',
          )
          .get(integer(target.receiptId)),
      )
    return { ...target, sourceRepresentation }
  })
  if (
    !pendingOnly &&
    targets.length !== 0 &&
    targets.every((target) => target.receiptId !== null)
  ) {
    const completion = database
      .prepare(
        'SELECT afterMeasurementActivityId FROM compression_completions WHERE decisionActivityId=?',
      )
      .get(d)
    if (completion === undefined) throw new Error('Applied batch lost its complete final after')
    const after = promised(() =>
      readApplicationAfterReference(
        database,
        activityId(integer(completion.afterMeasurementActivityId)),
      ),
    )
    if (after.decisionActivityId !== d)
      throw new Error('Application completion belongs to a different decision')
  }
  return { ...header, targets: acceptedTargets }
}
function targetSource(
  database: DatabaseSync,
  d: ActivityId,
  number: number,
  cut: number,
): ApplicationTarget {
  const current = readCurrentBlockSources(database, number)
  if (
    current === undefined ||
    current.sealActivityId === null ||
    current.summaryActivityId === null
  )
    throw new Error('Application lost its prepared immutable block')
  const row = database
    .prepare(
      'SELECT sample.*,context.basisActivityId,actual.kind,contextParent.kind' +
        ' AS contextKind,choice.targetRepresentation,choice.retentionLevel,choice.distilledPayloadId,choice.distilledContextTokens,choice.distilledHiddenTokens\n    FROM' +
        ' decision_task_targets AS target JOIN activities AS decision ON' +
        ' decision.resultOfActivityId=target.taskStartActivityId AND' +
        ' decision.activityId=?\n    LEFT JOIN block_measurements AS sample ON' +
        ' sample.activityId=target.measurementActivityId AND' +
        ' sample.blockNumber=target.blockNumber\n    LEFT JOIN activities AS actual ON' +
        ' actual.activityId=sample.activityId LEFT JOIN local_measurements AS context' +
        ' ON context.activityId=sample.contextMeasurementActivityId\n    LEFT JOIN' +
        ' activities AS contextParent ON contextParent.activityId=context.activityId' +
        ' LEFT JOIN decision_choices AS choice ON' +
        ' choice.decisionActivityId=decision.activityId AND' +
        ' choice.blockNumber=target.blockNumber\n    WHERE target.blockNumber=?',
    )
    .get(d, number)
  if (
    row === undefined ||
    row.kind !== 'block-measurement' ||
    row.contextKind !== 'local-measurement'
  )
    throw new Error('Application lost its immutable original target sample')
  const original = database
    .prepare(
      'SELECT source.seq,raw.activityId,raw.eventType,raw.eventHash,actual.kind FROM' +
        ' block_sources AS source\n    LEFT JOIN raw_events AS raw ON' +
        ' raw.seq=source.seq LEFT JOIN activities AS actual ON' +
        ' actual.activityId=raw.activityId\n    WHERE source.blockNumber=? ORDER BY source.seq',
    )
    .all(number)
    .map(raw)
  if (
    original.length === 0 ||
    original.some((ref) => ref.seq >= cut) ||
    !original.some((ref) => ref.seq === integer(current.startTagSeq)) ||
    !original.some((ref) => ref.seq === integer(current.endTagSeq))
  )
    throw new Error('Application lost its complete original block members')
  const receipt = readLatestBlockReceipt(database, number, Number.MAX_SAFE_INTEGER)
  if (receipt !== null && receipt.source.seq >= cut)
    throw new Error('Application surface escapes its actual raw cut')
  const representation = row.targetRepresentation
  if (
    representation !== 'reduced' &&
    representation !== 'minimal' &&
    representation !== 'distilled' &&
    representation !== 'hidden'
  )
    throw new Error('Authorized application has no downgrade choice')
  const identity = { blockNumber: blockNumber(number), hash: text(current.hash) }
  const choice: ApplicationTarget['choice'] =
    representation === 'hidden'
      ? { ...identity, targetRepresentation: representation, retentionLevel: null }
      : {
          ...identity,
          ...(representation === 'distilled'
            ? { distillation: readDistillation(database, row) }
            : {}),
          targetRepresentation: representation,
          retentionLevel: integer(row.retentionLevel) as 1 | 2 | 3 | 4,
        }
  return {
    choice,
    originalSample: readBlockSample(database, row),
    summary: {
      completionActivityId: activityId(integer(current.summaryActivityId)),
      reducedPayloadId: text(current.reducedId),
      minimalPayloadId: text(current.minimalId),
      auditPayloadId: text(current.auditId),
    },
    original,
    receipt: receipt === null ? null : receipt.source,
  }
}
/** Pure consistent execution source. Cost follows current P (or the explicitly addressed
 * decision's authorized set) and selected original members; no history/body/price scan occurs.
 * Logical block order is preserved even when an old carrier has a later physical raw seq. */
export function readPendingApplications(
  database: DatabaseSync,
  original: ReadPendingApplications,
): PendingApplications {
  const input = prepareReadPendingApplications(original)
  return transaction(database, false, () => {
    enrolled(database)
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Enrolled application source has no actual tail')
    const cut = currentCut(database)
    const ids =
      input.decisionActivityId === null
        ? database
            .prepare(
              'SELECT decisionActivityId FROM pending_applications GROUP BY' +
                ' decisionActivityId ORDER BY decisionActivityId',
            )
            .all()
            .map((row) => activityId(integer(row.decisionActivityId)))
        : [input.decisionActivityId]
    const applications: ApplicationSource[] = []
    for (const d of ids) {
      const source =
        input.decisionActivityId === null
          ? promised(() => authorization(database, d, true))
          : authorization(database, d)
      const targets = source.targets
        .filter((target) => target.pendingBlock !== null)
        .map((target) => targetSource(database, d, integer(target.blockNumber), cut))
      const before = readAdoptedBeforeSource(database, d)
      if (source.targets.length === 0 && before !== null)
        throw new Error('Before adoption has no permanent authorized targets')
      if (targets.length !== 0)
        applications.push({
          decisionActivityId: d,
          decisionKey: source.key,
          taskStartActivityId: source.task,
          rateAtHistoryMeasurementActivityId: source.history,
          before,
          targets,
        })
    }
    return { basisActivityId: activityBasis(integer(tail.activityId)), rawEnd: cut, applications }
  })
}
function replayReading(
  database: DatabaseSync,
  input: Extract<AdoptBefore['source'], { kind: 'reading' }>,
  before: AdoptedBeforeSource,
): void {
  const m = before.measurement
  const context = input.context
  if (
    context.dependsOnActivityId !== m.dependsOnActivityId ||
    context.basisActivityId !== m.basisActivityId ||
    context.inputTokens !== m.inputTokens ||
    canonicalJson(context.controlOverrides) !== canonicalJson(before.controlOverrides)
  )
    throw new DomainCommandRejected(
      'Before was already adopted from a different context source/reading',
    )
  if ('measurementActivityId' in input.history) {
    if (input.history.measurementActivityId !== m.foregroundHistoryMeasurementActivityId)
      throw new DomainCommandRejected('Before was already adopted from a different history source')
  } else {
    const row = database
      .prepare(
        'SELECT dependsOnActivityId,tokens,anchorStartSeq,conversionBoundarySeq,' +
          'anchorOffset FROM foreground_history_measurements WHERE activityId=?',
      )
      .get(m.foregroundHistoryMeasurementActivityId)
    if (row === undefined) throw new Error('Adopted before lost its actual original history')
    const h = input.history
    const reading = h.reading
    if (
      integer(row.dependsOnActivityId) !== h.dependsOnActivityId ||
      integer(row.tokens) !== reading.tokens ||
      integer(row.anchorStartSeq) !== reading.anchorStartSeq ||
      integer(row.conversionBoundarySeq) !== reading.conversionBoundarySeq ||
      signedInteger(row.anchorOffset) !== reading.anchorOffset
    )
      throw new DomainCommandRejected('Before was already adopted from a different history reading')
  }
}
/** One transaction owns any new real context/history plus a distinct adoption a and both
 * decision references. Existing a/m is the replay proof: no new clock, current economics or
 * replacement-state recapture may change it, including after a partial receipt. */
export function adoptBefore(
  database: DatabaseSync,
  original: AdoptBefore,
): { readonly acceptance: BeforeAdoption; readonly changed: boolean } {
  const input = prepareAdoptBefore(original)
  return transaction(database, true, () => {
    enrolled(database)
    const before = readAdoptedBeforeSource(database, input.decisionActivityId)
    const source = authorization(database, input.decisionActivityId)
    if (source.targets.length === 0) {
      if (before !== null) throw new Error('Before adoption has no permanent authorized targets')
      throw new DomainCommandRejected('Before requires nonempty permanent authorization')
    }
    if (before !== null) {
      if (input.source.kind === 'existing') {
        if (input.source.measurementActivityId !== before.measurement.activityId)
          throw new DomainCommandRejected('Before was already adopted from a different measurement')
      } else replayReading(database, input.source, before)
      return {
        acceptance: {
          decisionActivityId: input.decisionActivityId,
          measurementActivityId: before.measurement.activityId,
          adoptionActivityId: before.adoptionActivityId,
        },
        changed: false,
      }
    }
    for (const target of source.targets) {
      const prepared = readCurrentBlockSources(database, integer(target.blockNumber))
      if (
        prepared === undefined ||
        prepared.sealActivityId === null ||
        prepared.summaryActivityId === null
      )
        throw new Error('Before lost its immutable prepared block source')
    }
    if (
      input.source.kind === 'reading' &&
      input.source.context.basisActivityId < input.decisionActivityId
    )
      throw new DomainCommandRejected('Before requires a post-authorization input basis')
    const id =
      input.source.kind === 'existing'
        ? input.source.measurementActivityId
        : acceptContextSource(database, input.source).contextMeasurementActivityId
    const accepted = readDecisionContextSource(database, id)
    if (id <= input.decisionActivityId || accepted.basis < input.decisionActivityId)
      throw new DomainCommandRejected(
        'Before requires an actual post-authorization ordinary context',
      )
    const a = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('before-adoption')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'UPDATE decisions SET beforeMeasurementActivityId=?,beforeAdoptionActivityId=? WHERE activityId=?',
      )
      .run(id, a, input.decisionActivityId)
    return {
      acceptance: {
        decisionActivityId: input.decisionActivityId,
        measurementActivityId: id,
        adoptionActivityId: a,
      },
      changed: true,
    }
  })
}

/** Pure exact receipt ingress. The event is actual durable material, not an authorization
 * or a caller assertion that checkpoint/range validation happened. Those IO precede SQL. */
export function prepareAcceptReplacement(original: AcceptReplacement): AcceptReplacement {
  const input = JSON.parse(canonicalJson(original)) as AcceptReplacement
  exact(input, 'after,blockNumber,decisionActivityId,event')
  activityId(input.decisionActivityId)
  blockNumber(input.blockNumber)
  const event = prepareEvent(input.event)
  const replacement = readShutterReplacement(event.event)
  if (replacement === undefined || replacement.marker.number !== input.blockNumber)
    throw new TypeError('Receipt requires its matching actual Shutter replacement')
  if (input.after !== null) {
    exact(input.after, 'beforeMeasurementActivityId,history,inputTokens,rawEnd')
    activityId(input.after.beforeMeasurementActivityId)
    rawCut(input.after.rawEnd)
    if (!Number.isSafeInteger(input.after.inputTokens) || input.after.inputTokens < 0)
      throw new TypeError('Invalid complete after input reading')
    prepareHistorySource(input.after.history)
  }
  return { ...input, event: event.event }
}

/** Pure necessary SQL parents only. Exact surface/range interpretation belongs to the
 * sole public-prefix producer; ordinary SDK replacements need not be block_sources rows. */
function replacementParents(
  database: DatabaseSync,
  event: PreparedEvent,
  replacement: ShutterReplacement,
): void {
  const metadata = database.prepare('SELECT sessionId FROM session_metadata LIMIT 2').all()
  if (metadata.length !== 1) throw new Error('Replacement lost its actual session identity')
  const owner = replacement.marker.ownerSessionId
  if (owner !== text(metadata[0]!.sessionId)) {
    const inherited = database
      .prepare('SELECT rawEnd FROM inheritance_owners WHERE ownerSessionId=?')
      .get(owner)
    if (inherited === undefined || event.seq >= integer(inherited.rawEnd))
      throw new DomainCommandRejected('Replacement owner is outside its verified inherited prefix')
  }
  const statement = database.prepare(
    'SELECT raw.*,actual.kind FROM raw_events AS raw LEFT JOIN activities AS actual' +
      ' ON actual.activityId=raw.activityId WHERE raw.seq=?',
  )
  for (const seq of replacement.sourceEventSeqs) {
    const row = statement.get(seq)
    if (row === undefined) {
      if (database.prepare('SELECT 1 FROM block_sources WHERE seq=?').get(seq) !== undefined)
        throw new Error('Original block member lost its promised raw parent')
      throw new DomainCommandRejected('Replacement has an unaccepted actual source sequence')
    }
    const source = raw(row)
    if (
      ![
        'user/message',
        'system/message',
        'developer/message',
        'assistant/message',
        'tool/result',
      ].includes(source.eventType)
    )
      throw new DomainCommandRejected('Replacement source is not an actual surface event')
  }
}

/** Pure comparison against this receipt's accepted after/history, never a current recapture. */
function afterReplay(
  database: DatabaseSync,
  input: AfterReading,
  before: AdoptedBeforeSource,
  id: ActivityId,
  cut: number,
): void {
  const after = promised(() => readApplicationAfterReference(database, id))
  if (
    input.beforeMeasurementActivityId !== before.measurement.activityId ||
    input.rawEnd !== cut ||
    input.inputTokens !== after.measurement.inputTokens
  )
    throw new DomainCommandRejected('Conflicting complete final after reading')
  if ('measurementActivityId' in input.history) {
    if (
      input.history.measurementActivityId !==
      after.measurement.foregroundHistoryMeasurementActivityId
    )
      throw new DomainCommandRejected('Conflicting final after history source')
  } else {
    const h = database
      .prepare(
        'SELECT dependsOnActivityId,tokens,anchorStartSeq,conversionBoundarySeq,' +
          'anchorOffset FROM foreground_history_measurements WHERE activityId=?',
      )
      .get(after.measurement.foregroundHistoryMeasurementActivityId)
    if (h === undefined) throw new Error('Final after lost its accepted history')
    const value = input.history.reading
    if (
      integer(h.dependsOnActivityId) !== input.history.dependsOnActivityId ||
      integer(h.tokens) !== value.tokens ||
      integer(h.anchorStartSeq) !== value.anchorStartSeq ||
      integer(h.conversionBoundarySeq) !== value.conversionBoundarySeq ||
      signedInteger(h.anchorOffset) !== value.anchorOffset
    )
      throw new DomainCommandRejected('Conflicting complete final after history reading')
  }
}

/** Apply one NEW receipt's derived state after its actual raw/receipt and visible rating
 * parents are installed. The enclosing source transaction calls this exactly once; normal
 * replay proves the existing receipt before reaching here. No activity or rating is created,
 * and no current price/protection/quality can reinterpret the permanent authorization. */
export function projectReplacementCurrent(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Receipt projection requires its actual source transaction')
  const row = database
    .prepare(
      'SELECT receipt.decisionActivityId,receipt.blockNumber,raw.activityId,raw.seq,' +
        'raw.eventType,raw.eventHash,actual.kind,actual.resultOfActivityId,' +
        '\n    choice.targetRepresentation,choice.retentionLevel FROM' +
        ' replacement_receipts AS receipt LEFT JOIN raw_events AS raw ON' +
        ' raw.activityId=receipt.activityId\n    LEFT JOIN activities AS actual ON' +
        ' actual.activityId=raw.activityId LEFT JOIN decision_choices AS choice ON' +
        ' choice.decisionActivityId=receipt.decisionActivityId AND' +
        ' choice.blockNumber=receipt.blockNumber\n    WHERE receipt.activityId=?',
    )
    .get(id)
  const received = receiptRaw(row)
  if (received.activityId !== id) throw new Error('Receipt projection lost its actual raw identity')
  const decision = activityId(integer(row!.decisionActivityId))
  const number = blockNumber(integer(row!.blockNumber))
  const previous = promised(() => validateApplicationSource(database, decision, number))
  const source = promised(() => authorizationHeader(database, decision))
  const original = readImmutableBlockSources(database, number)
  if (
    original === undefined ||
    original.sealActivityId === null ||
    original.summaryActivityId === null
  )
    throw new Error('Receipt projection lost its immutable prepared block')
  const current = database.prepare('SELECT representation FROM blocks WHERE number=?').get(number)
  if (current === undefined || current.representation !== previous)
    throw new Error('Receipt projection changed its original authorized representation')
  const representation = row!.targetRepresentation
  if (
    representation !== 'reduced' &&
    representation !== 'minimal' &&
    representation !== 'distilled' &&
    representation !== 'hidden'
  )
    throw new Error('Receipt projection lost its authorized downgrade choice')
  if (representation === 'hidden') {
    if (
      row!.retentionLevel !== null ||
      database
        .prepare('SELECT 1 FROM block_ratings WHERE activityId=? AND blockNumber=?')
        .get(id, number) !== undefined
    )
      throw new Error('Hidden receipt cannot have a rating')
  } else {
    const rating = database
      .prepare(
        'SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM' +
          ' block_ratings WHERE activityId=? AND blockNumber=?',
      )
      .get(id, number)
    if (
      rating === undefined ||
      rating.retentionLevel !== row!.retentionLevel ||
      rating.foregroundHistoryMeasurementActivityId !== BigInt(source.history)
    )
      throw new Error('Receipt projection lost its original visible rating/history')
  }
  // Exit still reads the old member/representation; the actual receipt is itself J's reset.
  const waiting = new WaitingChanges(database, id)
  waiting.exit(number)
  database
    .prepare(
      'UPDATE blocks SET representation=?,currentRatingActivityId=?,expiryActivityId=NULL WHERE number=?',
    )
    .run(representation, representation === 'hidden' ? null : id, number)
  const columns = {
    raw: null,
    reduced: 'reducedBlocks',
    minimal: 'minimalBlocks',
    distilled: 'distilledBlocks',
    hidden: 'hiddenBlocks',
  } as const
  const old = columns[previous]
  const next = columns[representation]
  if (
    old !== null &&
    database.prepare(`UPDATE session_statistics SET ${old}=${old}-1`).run().changes !== 1n
  )
    throw new Error('Receipt lost its accepted representation statistics')
  if (database.prepare(`UPDATE session_statistics SET ${next}=${next}+1`).run().changes !== 1n)
    throw new Error('Receipt lost its accepted representation statistics')
  if (
    database
      .prepare('DELETE FROM pending_applications WHERE decisionActivityId=? AND blockNumber=?')
      .run(decision, number).changes !== 1n
  )
    throw new Error('New receipt lost its actual pending authorization')
  waiting.save()
}

/** The retained after/completion and removed last pending pair own this single quality/stat
 * projection. The caller installs those real parents and calls once in the same transaction;
 * ordinary receipt replay never invokes it again. This allocates no completion identity. */
export function projectCompressionCompletion(database: DatabaseSync, after: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Compression projection requires its actual source transaction')
  promised(() => adoptAfterQualityBaseline(database, after))
  if (
    database
      .prepare('UPDATE session_statistics SET completedCompressions=completedCompressions+1')
      .run().changes !== 1n
  )
    throw new Error('Final receipt lost its accepted statistics')
}

/** The real receipt PK/unique(d,block) is completion proof. New raw, interval exit, visible
 * rating/representation, pending and statistics commit atomically. Only the last target also
 * owns history/after/completion/quality reset; replay never repeats any of those mutations. */
export function acceptReplacement(
  database: DatabaseSync,
  original: AcceptReplacement,
): { readonly acceptance: ReplacementAcceptance; readonly changed: boolean } {
  const input = prepareAcceptReplacement(original)
  const event = prepareEvent(input.event)
  const replacement = readShutterReplacement(event.event)!
  return transaction(database, true, () => {
    enrolled(database)
    const { existing, batch, target, source, before, choice, representation, current } =
      readReplacementAcceptanceSource(database, input, event, replacement)
    if (existing !== undefined) {
      promised(() => replacementParents(database, event, replacement))
      const after = readHistoricalReceiptAfter(
        database,
        input.decisionActivityId,
        existing.activityId,
      )
      if (input.after !== null) {
        if (after === null)
          throw new DomainCommandRejected('A nonfinal receipt cannot adopt an after reading')
        afterReplay(database, input.after, before, after, existing.seq + 1)
      } else if (after !== null) promised(() => readApplicationAfterReference(database, after))
      return {
        acceptance: {
          raw: existing,
          decisionActivityId: input.decisionActivityId,
          blockNumber: input.blockNumber,
          afterMeasurementActivityId: after,
        },
        changed: false,
      }
    }
    const originalRepresentation = target!.sourceRepresentation
    if (current.representation !== originalRepresentation)
      throw new Error('Pending replacement changed its original authorized representation')
    replacementParents(database, event, replacement)
    const last = batch!.targets.every(
      (row) => row.pendingBlock === null || integer(row.blockNumber) === input.blockNumber,
    )
    if (last !== Boolean(input.after))
      throw new DomainCommandRejected(
        last
          ? 'Last replacement requires its complete after reading'
          : 'A nonfinal replacement cannot adopt an after reading',
      )
    if (
      input.after !== null &&
      (input.after.beforeMeasurementActivityId !== before.measurement.activityId ||
        input.after.rawEnd !== event.seq + 1)
    )
      throw new DomainCommandRejected(
        'After reading differs from its adopted before or actual final raw cut',
      )
    const accepted = insertRaw(database, event)
    if (!accepted.changed) throw new Error('Shutter raw was accepted without its atomic receipt')
    const id = accepted.raw.activityId
    database
      .prepare('INSERT INTO replacement_receipts VALUES (?,?,?)')
      .run(id, input.decisionActivityId, input.blockNumber)
    if (representation !== 'hidden')
      database
        .prepare('INSERT INTO block_ratings VALUES (?,?,?,?)')
        .run(id, input.blockNumber, choice.retentionLevel!, source.history)
    projectReplacementCurrent(database, id)
    let after: ActivityId | null = null
    if (input.after !== null)
      after = installReplacementAfter(
        database,
        input.after,
        id,
        input.decisionActivityId,
        rawCut(event.seq + 1),
      )
    return {
      acceptance: {
        raw: accepted.raw,
        decisionActivityId: input.decisionActivityId,
        blockNumber: input.blockNumber,
        afterMeasurementActivityId: after,
      },
      changed: true,
    }
  })
}

/** Pure permanent-source qualification in the receipt TX. Its existing-pair branch reads
 * immutable block/own completion evidence; only a new receipt reads today's pending source. */
function readReplacementAcceptanceSource(
  database: DatabaseSync,
  input: AcceptReplacement,
  event: PreparedEvent,
  replacement: ShutterReplacement,
) {
  // This pair's immutable receipt chooses replay before any current batch/pending enumeration.
  const prior = database
    .prepare(
      'SELECT receipt.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind,' +
        'actual.resultOfActivityId,pending.blockNumber AS pendingBlock,' +
        '\n      authorized.blockNumber AS authorizedBlock FROM replacement_receipts' +
        ' AS receipt\n      LEFT JOIN raw_events AS raw ON' +
        ' raw.activityId=receipt.activityId LEFT JOIN activities AS actual ON' +
        ' actual.activityId=raw.activityId\n      LEFT JOIN authorized_applications' +
        ' AS authorized ON authorized.decisionActivityId=receipt.decisionActivityId AND' +
        ' authorized.blockNumber=receipt.blockNumber\n      LEFT JOIN' +
        ' pending_applications AS pending ON' +
        ' pending.decisionActivityId=receipt.decisionActivityId AND' +
        ' pending.blockNumber=receipt.blockNumber\n      WHERE' +
        ' receipt.decisionActivityId=? AND receipt.blockNumber=?',
    )
    .get(input.decisionActivityId, input.blockNumber)
  const existing = prior === undefined ? undefined : receiptRaw(prior)
  if (
    prior !== undefined &&
    (prior.authorizedBlock !== BigInt(input.blockNumber) || prior.pendingBlock !== null)
  )
    throw new Error('Accepted receipt lost its permanent authorization/atomic pending outcome')
  if (
    existing !== undefined &&
    (existing.seq !== event.seq ||
      existing.eventType !== event.eventType ||
      existing.eventHash !== event.eventHash)
  )
    throw new DomainCommandRejected('Authorized target already has a different actual replacement')
  const batch = prior === undefined ? authorization(database, input.decisionActivityId) : null
  const source = batch ?? authorizationHeader(database, input.decisionActivityId)
  const target = batch?.targets.find((row) => integer(row.blockNumber) === input.blockNumber)
  if (batch !== null && target === undefined)
    throw new DomainCommandRejected('Replacement has no permanent authorized target')
  if (prior !== undefined)
    promised(() => validateApplicationSource(database, input.decisionActivityId, input.blockNumber))
  if (replacement.marker.decisionKey !== source.key)
    throw new DomainCommandRejected(
      'Replacement decision key differs from its permanent authorization',
    )
  const before = readAdoptedBeforeSource(database, input.decisionActivityId)
  if (before === null)
    throw new DomainCommandRejected('Replacement requires its actual adopted before')
  const choice = database
    .prepare(
      'SELECT targetRepresentation,retentionLevel,distilledPayloadId FROM decision_choices WHERE' +
        ' decisionActivityId=? AND blockNumber=?',
    )
    .get(input.decisionActivityId, input.blockNumber)
  if (choice === undefined) throw new Error('Permanent authorization lost its complete choice')
  const representation = choice.targetRepresentation
  if (representation !== replacement.marker.representation)
    throw new DomainCommandRejected('Replacement differs from its authorized representation')
  const current =
    existing === undefined
      ? readCurrentBlockSources(database, input.blockNumber)
      : readImmutableBlockSources(database, input.blockNumber)
  if (
    current === undefined ||
    current.sealActivityId === null ||
    current.summaryActivityId === null
  )
    throw new Error('Replacement lost its immutable prepared block')
  if (replacement.marker.hash !== current.hash)
    throw new DomainCommandRejected('Replacement differs from its full authorized block identity')
  if (representation !== 'hidden') {
    const body = promised(() =>
      readPayloadSource(
        database,
        text(
          representation === 'distilled'
            ? choice.distilledPayloadId
            : representation === 'reduced'
              ? current.reducedId
              : current.minimalId,
        ),
      ),
    )
    if (typeof body !== 'string')
      throw new Error('Prepared replacement payload is not its accepted text')
    if (body !== replacement.text)
      throw new DomainCommandRejected('Replacement body differs from its immutable summary')
  }
  return { existing, batch, target, source, before, choice, representation, current }
}

/** Last raw/receipt and after/completion share this one TX. Pending removal/current
 * projection already happened; only this actual completion may install the new quality period. */
function installReplacementAfter(
  database: DatabaseSync,
  reading: AfterReading,
  id: ActivityId,
  decision: ActivityId,
  cut: RawCut,
): ActivityId {
  const history = acceptHistorySource(database, reading.history, cut)
  const after = activityId(
    integer(
      BigInt(
        database.prepare("INSERT INTO activities(kind) VALUES ('local-measurement')").run()
          .lastInsertRowid,
      ),
    ),
  )
  database
    .prepare(
      'INSERT INTO local_measurements(activityId,kind,dependsOnActivityId,' +
        'basisActivityId,inputTokens,foregroundHistoryMeasurementActivityId,' +
        "baselineMeasurementActivityId)\n        VALUES (?,'after',?,?,?,?,?)",
    )
    .run(after, id, id, reading.inputTokens, history.activityId, after)
  database.prepare('INSERT INTO compression_completions VALUES (?,?,?)').run(id, decision, after)
  projectCompressionCompletion(database, after)
  return after
}
