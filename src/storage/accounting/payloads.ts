import { isLowerHex64 } from '../../validation.js'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { DomainCommandRejected, text, transaction } from '../core/sql-domain.js'
import type { JsonValue } from '../primitives.js'
import type { PayloadValue, ReadPayloads } from '../core/source-types.js'

/** Pure cold-read ingress: detach the explicit unique address set, never choose latest summaries
 * or broaden the request into a dictionary/history scan. Empty explicit selection is valid. */
export function preparePayloadRead(original: ReadPayloads): ReadPayloads {
  const input = JSON.parse(canonicalJson(original)) as ReadPayloads
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !Object.hasOwn(input, 'payloadIds') ||
    !Array.isArray(input.payloadIds)
  )
    throw new TypeError('Payload read requires explicit content addresses')
  const seen = new Set<string>()
  for (const id of input.payloadIds) {
    if (!isLowerHex64(id)) throw new TypeError('Invalid canonical payload address')
    if (seen.has(id)) throw new TypeError('Payload read repeats a content address')
    seen.add(id)
  }
  return input
}

/** Pure addressed dictionary proof inside the caller's consistent transaction. A missing
 * external address rejects; an accepted parent uses its own promised-source error boundary.
 * No body/default is synthesized and no transaction or durable state is created here. */
export function readPayloadSource(database: DatabaseSync, payloadId: string): JsonValue {
  if (!database.isTransaction) throw new Error('Payload source requires its enclosing transaction')
  if (!isLowerHex64(payloadId)) throw new TypeError('Invalid canonical payload address')
  const row = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(payloadId)
  if (row === undefined) throw new DomainCommandRejected('Requested payload address does not exist')
  const json = text(row.payloadJson)
  const value = JSON.parse(json) as JsonValue
  const canonical = canonicalJsonHash(value)
  if (canonical.hash !== payloadId || canonical.json !== json)
    throw new Error('Persisted payload has corrupt canonical content')
  return value
}

/** Pure short consistent cold read. Each explicit address is a PK lookup and validates its
 * complete canonical body/hash; work grows only with requested addresses and returned bytes.
 * Missing caller addresses reject clearly, while a present corrupt dictionary body is fatal. */
export function readPayloads(
  database: DatabaseSync,
  original: ReadPayloads,
): readonly PayloadValue[] {
  const input = preparePayloadRead(original)
  return transaction(database, false, () => {
    if (database.prepare('SELECT activityId FROM enrollments LIMIT 1').get() === undefined)
      throw new DomainCommandRejected('Session is not managed')
    return input.payloadIds.map((payloadId) => ({
      payloadId,
      value: readPayloadSource(database, payloadId),
    }))
  })
}

/** Dictionary ownership is the enclosing source transaction; equality is checked on collision. */
export function storePayload(database: DatabaseSync, value: unknown): string {
  const content = canonicalJsonHash(value)
  const old = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(content.hash)
  if (old === undefined)
    database.prepare('INSERT INTO request_payloads VALUES (?,?)').run(content.hash, content.json)
  else if (old.payloadJson !== content.json)
    throw new Error('Immutable payload content-address collision')
  return content.hash
}
