import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { DomainCommandRejected, integer, text } from '../core/sql-domain.js'
import { readPayloadSource, storePayload } from '../accounting/payloads.js'
import type { StoredDistillation, Distillation } from './block-types.js'
import type { DecisionChoice } from './maintenance-types.js'
import { activityId, type ActivityId, type BlockNumber } from '../primitives.js'

type Row = Record<string, SQLOutputValue>

/** Pure retrieval of one immutable proposal. A renewal owns no new payload. */
export function readDistillation(database: DatabaseSync, row: Row): Distillation {
  let body
  try {
    body = readPayloadSource(database, text(row.distilledPayloadId))
  } catch (cause) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Decision lost its promised distilled text', { cause })
    throw cause
  }
  if (typeof body !== 'string' || !body.trim() || !body.isWellFormed())
    throw new Error('Invalid distilled knowledge')
  return {
    text: body,
    contextTokens: integer(row.distilledContextTokens),
    hiddenTokens: integer(row.distilledHiddenTokens),
  }
}

/** A receipt identifies the only adopted text, even after a subsequent hide. */
export function adoptedDistillation(database: DatabaseSync, number: BlockNumber) {
  const rows = database
    .prepare(
      `SELECT decision.resultOfActivityId AS taskId,choice.distilledPayloadId,choice.distilledContextTokens,choice.distilledHiddenTokens
    FROM replacement_receipts AS receipt JOIN decision_choices AS choice
    ON choice.decisionActivityId=receipt.decisionActivityId AND choice.blockNumber=receipt.blockNumber
    JOIN activities AS decision ON decision.activityId=receipt.decisionActivityId
    WHERE receipt.blockNumber=? AND choice.targetRepresentation='distilled'`,
    )
    .all(number)
  if (rows.length > 1) throw new Error('A block adopted more than one distillation')
  const row = rows[0]
  if (!row) return undefined
  return {
    taskStartActivityId: activityId(integer(row.taskId)),
    payloadId: text(row.distilledPayloadId),
    contextTokens: integer(row.distilledContextTokens),
    hiddenTokens: integer(row.distilledHiddenTokens),
  }
}

/** Enclosed by the complete decision or the reconstruction transaction. The choice
 * primary key identifies the only accepted proposal for this decision and block. */
export function insertDecisionChoice(
  database: DatabaseSync,
  id: ActivityId,
  choice: DecisionChoice<Distillation | StoredDistillation>,
) {
  const item = choice.distillation
  const address =
    item === undefined
      ? null
      : 'payloadId' in item
        ? item.payloadId
        : storePayload(database, item.text)
  database
    .prepare('INSERT INTO decision_choices VALUES (?,?,?,?,?,?,?)')
    .run(
      id,
      choice.blockNumber,
      choice.targetRepresentation,
      choice.retentionLevel,
      address,
      item?.contextTokens ?? null,
      item?.hiddenTokens ?? null,
    )
}
