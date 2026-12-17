import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { DatabaseSync } from 'node:sqlite'
import { readShutterReplacement } from '../../source/replacement-carrier.js'
import { prepareRaw } from './source-events.js'
import { installProviderCallEntry } from '../accounting/call-entries.js'
import type { PreparedEvent, PreparedRaw } from './source-events.js'
import { WaitingChanges } from '../accounting/waiting.js'
import { registerUnassociatedQuality } from '../accounting/quality-period.js'
import { readCallAccountingSource } from '../accounting/call-accounting-source.js'
import { installForegroundSettlement } from '../accounting/settlement-source.js'
import { DomainCommandRejected, integer, text, transaction } from './sql-domain.js'
import { nextOriginalBlock } from '../maintenance/original-block-position.js'
import { activityId, blockNumber, routeId } from '../primitives.js'
import type { AcceptRaw, RawAcceptance, RawRef } from './source-types.js'
import type { ActivityId, BlockNumber } from '../primitives.js'

/** Exact event identity proves raw replay. New events accept only the next original seq;
 * original JSON remains in the DSH owner and is never copied to a body/observation table. */
export function insertRaw(
  database: DatabaseSync,
  input: PreparedEvent,
  resultOf: ActivityId | null = null,
): { readonly raw: RawRef; readonly changed: boolean } {
  if (!database.isTransaction)
    throw new Error('Raw acceptance requires its actual source transaction')
  const existing = database
    .prepare(
      'SELECT raw.*,activity.kind AS activityKind,activity.resultOfActivityId FROM raw_events AS raw ' +
        'LEFT JOIN activities AS activity ON activity.activityId=raw.activityId WHERE raw.seq=?',
    )
    .get(input.seq)
  if (existing !== undefined) {
    if (existing.activityKind !== 'raw-event')
      throw new Error('Accepted raw event has a missing or invalid parent activity')
    if (
      text(existing.eventType) !== input.eventType ||
      text(existing.eventHash) !== input.eventHash ||
      (existing.resultOfActivityId === null
        ? null
        : activityId(integer(existing.resultOfActivityId))) !== resultOf
    )
      throw new DomainCommandRejected('Conflicting accepted raw event or actual call association')
    return {
      raw: {
        activityId: activityId(integer(existing.activityId)),
        seq: input.seq,
        eventType: input.eventType,
        eventHash: input.eventHash,
      },
      changed: false,
    }
  }
  const tail = database.prepare('SELECT seq FROM raw_events ORDER BY seq DESC LIMIT 1').get()
  const next = tail === undefined ? 0 : integer(tail.seq) + 1
  if (input.seq !== next)
    throw new DomainCommandRejected('Raw intake is not the next continuous original event')
  const id = activityId(
    integer(
      BigInt(
        database
          .prepare("INSERT INTO activities(kind,resultOfActivityId) VALUES ('raw-event',?)")
          .run(resultOf).lastInsertRowid,
      ),
    ),
  )
  database
    .prepare('INSERT INTO raw_events VALUES (?,?,?,?)')
    .run(id, input.seq, input.eventType, input.eventHash)
  return {
    raw: { activityId: id, seq: input.seq, eventType: input.eventType, eventHash: input.eventHash },
    changed: true,
  }
}

/** Original append membership is accepted with its raw source. An ordinary SDK rewrite only
 * accepts its raw identity, never another original member or a Shutter receipt. Only a real
 * start creates a block; an original between end and successor start rejects atomically. */
export function acceptOriginalMessage(
  database: DatabaseSync,
  input: PreparedEvent,
  raw: RawRef,
): BlockNumber | null {
  if (!database.isTransaction)
    throw new Error('Original membership requires its raw source transaction')
  if (readShutterReplacement(input.event) !== undefined)
    throw new DomainCommandRejected('Shutter replacement requires its authorized receipt command')
  if (!isAppendSurfaceEvent(input.event)) return null
  const last = database
    .prepare(
      'SELECT number,hash,startTagSeq,endTagSeq,sealActivityId FROM blocks ORDER BY number DESC LIMIT 1',
    )
    .get()
  const transition = nextOriginalBlock(
    last === undefined
      ? undefined
      : {
          number: integer(last.number),
          hash: text(last.hash),
          startTagSeq: integer(last.startTagSeq),
          endTagSeq: last.endTagSeq === null ? null : integer(last.endTagSeq),
        },
    input.tag,
    raw.seq,
  )
  if (transition === undefined) return null
  const owner = blockNumber(transition.position.number)
  const tag = input.tag
  if (tag?.kind === 'shutter-block-start' && last !== undefined) {
    if (last.sealActivityId === null)
      throw new DomainCommandRejected(
        'Real successor start requires the next number and complete seal',
      )
  }
  // The pure transition supplies only mutation geometry. These writes and original
  // membership still share the actual raw source transaction and original seq identity.
  if (transition.change === 'insert')
    database
      .prepare("INSERT INTO blocks(number,hash,startTagSeq,representation) VALUES (?,?,?,'raw')")
      .run(owner, transition.position.hash, transition.position.startTagSeq)
  else if (transition.change === 'end')
    database.prepare('UPDATE blocks SET endTagSeq=? WHERE number=?').run(raw.seq, owner)
  database.prepare('INSERT INTO block_sources VALUES (?,?)').run(owner, raw.seq)
  return owner
}

/** Genuine original user/tool sources are accepted once with the new raw identity. Current
 * membership exits and every group's exact old interval contribution share this transaction. */
export function acceptProtection(
  database: DatabaseSync,
  input: PreparedEvent,
  raw: RawRef,
  owner: BlockNumber | null,
  changes: WaitingChanges,
): void {
  if (!database.isTransaction)
    throw new Error('Protection acceptance requires its actual raw transaction')
  const message = input.message
  if (message === null || input.tag !== undefined) return
  if (message.role === 'user' && message.source.kind === 'user') {
    database.prepare('INSERT INTO user_inputs VALUES (?)').run(raw.activityId)
    if (owner !== null) changes.exit(owner)
  }
  if (message.role === 'assistant') {
    let opened = false
    for (const part of message.content)
      if (part.type === 'tool-call') {
        if (typeof part.id !== 'string' || part.id.length === 0)
          throw new TypeError('Original tool call requires its actual identity')
        if (
          database
            .prepare('SELECT eventActivityId FROM tool_calls WHERE toolCallId=?')
            .get(part.id) !== undefined
        )
          throw new DomainCommandRejected('Duplicate original tool call identity')
        if (owner === null)
          throw new DomainCommandRejected('Managed original tool call has no real block source')
        database
          .prepare('INSERT INTO tool_calls(eventActivityId,toolCallId) VALUES (?,?)')
          .run(raw.activityId, part.id)
        opened = true
      }
    if (opened) {
      const affected = database
        .prepare(
          `SELECT number FROM blocks WHERE number>=? AND
        (candidateMeasurementActivityId IS NOT NULL OR unpreparedMeasurementActivityId IS NOT NULL) ORDER BY number`,
        )
        .all(owner!)
      for (const row of affected) changes.exit(integer(row.number))
    }
  } else if (message.role === 'tool') {
    const call = database
      .prepare('SELECT resultEventActivityId FROM tool_calls WHERE toolCallId=?')
      .get(message.toolCallId)
    if (call === undefined || call.resultEventActivityId !== null)
      throw new DomainCommandRejected('Unknown or already closed original tool result')
    // A result never extends the historical range into its future, as-yet-unsealed owner block.
    database
      .prepare('UPDATE tool_calls SET resultEventActivityId=? WHERE toolCallId=?')
      .run(raw.activityId, message.toolCallId)
  }
}

/** Last complete historical header is the route authority for a genuine unassociated end.
 * The header is checked by real raw hash/type and is never copied or treated as an old start. */
function unassociatedRoute(
  database: DatabaseSync,
  input: NonNullable<PreparedRaw['settlement']>,
  seq: number,
): number | undefined {
  const header = database
    .prepare(
      "SELECT * FROM raw_events WHERE eventType='request/header' AND seq<? ORDER BY seq DESC LIMIT 1",
    )
    .get(seq)
  if (
    header === undefined ||
    integer(header.seq) !== input.header.seq ||
    text(header.eventHash) !== input.header.eventHash
  )
    throw new DomainCommandRejected(
      'Settlement does not cite the actual last accepted complete request header',
    )
  const existing = database
    .prepare('SELECT routeId FROM routes WHERE provider=? AND model=?')
    .get(input.route.provider, input.route.model)
  return existing === undefined ? undefined : integer(existing.routeId)
}

/** The real unassociated settlement is already installed once in this source transaction.
 * Both independent incomplete counts and original-period unresolved quality are derived;
 * no start, original price, pending calculation or new activity is manufactured. */
export function projectUnassociatedAccounting(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Unassociated accounting requires its actual source transaction')
  const source = readCallAccountingSource(database, id)
  if (source.kind !== 'unassociated')
    throw new Error('Unassociated accounting has a linked call source')
  database
    .prepare(
      'INSERT INTO ' +
        ('call_accounting_counts(routeId,purpose,calls,openCalls,localIncompleteCalls,providerIncompleteCalls,' +
          'unassociatedSettlements,lastUnassociatedSettlementActivityId)') +
        `
    VALUES (?,'foreground',1,0,1,1,1,?) ON CONFLICT(routeId,purpose) DO UPDATE SET calls=calls+1,` +
        `localIncompleteCalls=localIncompleteCalls+1,
      providerIncompleteCalls=providerIncompleteCalls+1,unassociatedSettlements=unassociatedSettlements+1,` +
        'lastUnassociatedSettlementActivityId=excluded.lastUnassociatedSettlementActivityId',
    )
    .run(source.routeId, id)
  registerUnassociatedQuality(database, id)
}

/** One actual source transaction. Same seq/type/complete hash proves raw replay; different
 * material rejects before any side effect. Linked real call ends and receipts use their own
 * enclosing source commands rather than accepting raw first and patching the association. */
export function acceptRaw(
  database: DatabaseSync,
  original: AcceptRaw,
): { readonly acceptance: RawAcceptance; readonly changed: boolean } {
  const input = prepareRaw(original)
  return transaction(database, true, () => {
    const enrollment = database.prepare('SELECT activityId FROM enrollments LIMIT 1').get()
    if (enrollment === undefined)
      throw new DomainCommandRejected('Raw intake requires an enrolled target')
    const accepted = insertRaw(database, input.event)
    const raw = accepted.raw
    if (!accepted.changed) {
      const source = database
        .prepare('SELECT blockNumber FROM block_sources WHERE seq=?')
        .get(raw.seq)
      if (raw.activityId <= integer(enrollment.activityId) && input.settlement !== null)
        throw new DomainCommandRejected('Pre-management raw replay is not a new managed settlement')
      if (raw.activityId > integer(enrollment.activityId)) {
        const settlement = database
          .prepare(
            'SELECT routeId,hasBillingEvidence FROM foreground_settlements WHERE eventActivityId=?',
          )
          .get(raw.activityId)
        if (input.settlement !== null) {
          const route = unassociatedRoute(database, input.settlement, raw.seq)
          if (route === undefined)
            throw new Error('Accepted unassociated settlement has a missing actual route')
          if (
            settlement === undefined ||
            integer(settlement.routeId) !== route ||
            integer(settlement.hasBillingEvidence) !== Number(input.settlement.hasBillingEvidence)
          )
            throw new Error('Accepted unassociated raw has no matching real settlement source')
          installProviderCallEntry(
            database,
            { dependsOnActivityId: raw.activityId, quantities: input.settlement.quantities },
            'verify-unassociated',
          )
        } else if (settlement !== undefined)
          throw new DomainCommandRejected('Accepted settlement requires its original source union')
      }
      return {
        acceptance: {
          raw,
          blockNumber: source === undefined ? null : blockNumber(integer(source.blockNumber)),
        },
        changed: false,
      }
    }
    if (
      input.settlement === null &&
      (input.event.event.type === 'assistant/message' ||
        input.event.event.type === 'assistant/attempt')
    )
      throw new DomainCommandRejected(
        'Actual assistant settlement requires its exact linked or unassociated source',
      )
    let route: number | null = null
    if (input.settlement !== null) {
      const existing = unassociatedRoute(database, input.settlement, raw.seq)
      // First genuine route registration belongs to this new raw source only. Replay above
      // performs no registration and cannot repair a missing route or recycle its row identity.
      route = routeId(
        existing === undefined
          ? integer(
              BigInt(
                database
                  .prepare('INSERT INTO routes(provider,model) VALUES (?,?)')
                  .run(input.settlement.route.provider, input.settlement.route.model)
                  .lastInsertRowid,
              ),
            )
          : existing,
      )
    }
    const owner = acceptOriginalMessage(database, input.event, raw)
    const waiting = new WaitingChanges(database, raw.activityId)
    acceptProtection(database, input.event, raw, owner, waiting)
    if (input.settlement !== null) {
      installForegroundSettlement(database, raw.activityId, {
        routeId: routeId(route!),
        hasBillingEvidence: input.settlement.hasBillingEvidence,
        priceActivityId: null,
        tierOrdinal: null,
      })
      projectUnassociatedAccounting(database, raw.activityId)
      // With no linked start there is no pending calculation to resume. Commit the
      // provider observation with this raw event, including genuinely absent usage.
      installProviderCallEntry(database, {
        dependsOnActivityId: raw.activityId,
        quantities: input.settlement.quantities,
      })
    }
    waiting.save()
    return { acceptance: { raw, blockNumber: owner }, changed: true }
  })
}
