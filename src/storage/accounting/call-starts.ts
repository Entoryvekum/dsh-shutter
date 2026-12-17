import { isBase64url43, isSafeInteger } from '../../validation.js'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { readCallRequestControlOverrides } from '../../call/request-controls.js'
import { fixLocalRequestPart } from '../../call/request-message.js'
import { readForegroundInputOverride } from '../../call/request-message-overrides.js'
import { readMaintenanceRawPart, readMaintenanceTaskSource } from '../maintenance/task-sources.js'
import { adoptRoutePrice, readOriginalCallPriceSource } from './prices.js'
import { validatePriceRuleInput } from './price-rule.js'
import { registerForegroundQualityStart } from './quality-period.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId } from '../primitives.js'
import type { ActivityId, CallPurpose, JsonValue } from '../primitives.js'
import type {
  BeginForegroundCall,
  BeginMaintenanceCall,
  CallCacheInput,
  CallStart,
} from './call-types.js'
import type { NormalHotEvidence } from './economic-model.js'

function count(value: number): void {
  if (!isSafeInteger(value, 0, 'reject')) throw new TypeError('Invalid actual input token length')
}
function digest(value: unknown): value is string {
  return isBase64url43(value) && Buffer.from(value, 'base64url').toString('base64url') === value
}
/** Pure shared validation of the frozen ideal-prefix evidence, without choosing another reference. */
export function validateCallCacheInput(input: CallCacheInput, inputTokens?: number): void {
  if (input === null || typeof input !== 'object' || input.estimationRule !== 'ideal-prefix-v1')
    throw new TypeError('Invalid cache input evidence')
  if (input.sharedPrefixTokens !== null) count(input.sharedPrefixTokens)
  if (input.referenceInputHash !== null && !digest(input.referenceInputHash))
    throw new TypeError('Invalid encoding identity')
  if (input.referenceStatus === 'none') {
    if (input.referenceInputHash !== null || input.sharedPrefixTokens !== 0)
      throw new TypeError('No-reference evidence must be empty with a known zero prefix')
  } else if (input.referenceStatus === 'observed') {
    if (input.referenceInputHash === null || input.sharedPrefixTokens === null)
      throw new TypeError('Observed reference requires an actual comparison')
  } else if (input.referenceStatus === 'intent-assumed') {
    if ((input.referenceInputHash === null) !== (input.sharedPrefixTokens === null))
      throw new TypeError('Intent comparison evidence must be paired')
  } else throw new TypeError('Unknown cache reference status')
  if (
    inputTokens !== undefined &&
    input.sharedPrefixTokens !== null &&
    input.sharedPrefixTokens > inputTokens
  )
    throw new TypeError('Shared prefix exceeds the complete actual input')
}
function hot(input: NormalHotEvidence, inputTokens: number): void {
  if (input === null || typeof input !== 'object')
    throw new TypeError('Missing normal-hot evidence')
  if (input.referenceInputHash !== null && !digest(input.referenceInputHash))
    throw new TypeError('Invalid normal-hot encoding identity')
  if (input.referenceInputTokens !== null) count(input.referenceInputTokens)
  if (input.normalMissTokens !== null) count(input.normalMissTokens)
  switch (input.status) {
    case 'no-prior':
      if (
        input.referenceInputHash !== null ||
        input.referenceInputTokens !== null ||
        input.normalMissTokens !== null
      )
        throw new TypeError('No hot prior cannot carry a fabricated comparison')
      break
    case 'known':
      if (
        input.referenceInputHash === null ||
        input.referenceInputTokens === null ||
        input.normalMissTokens === null ||
        input.referenceInputTokens > inputTokens ||
        inputTokens - input.referenceInputTokens !== input.normalMissTokens
      )
        throw new TypeError('Known hot comparison disagrees with the actual complete input')
      break
    case 'unsupported-prefix':
      if (
        input.referenceInputHash === null ||
        input.referenceInputTokens === null ||
        input.normalMissTokens !== null
      )
        throw new TypeError('Unsupported hot prefix must retain only its actual reference')
      break
    case 'unknown':
      if (input.normalMissTokens !== null)
        throw new TypeError('Unknown hot comparison cannot invent normal misses')
      break
    default:
      throw new TypeError('Unknown normal-hot evidence status')
  }
}
function requireEnrolled(database: DatabaseSync): void {
  if (database.prepare('SELECT activityId FROM enrollments LIMIT 1').get() === undefined)
    throw new DomainCommandRejected('Actual calls require an enrolled target')
  if (
    database.prepare('SELECT 1 FROM session_statistics LIMIT 1').get() === undefined ||
    database.prepare('SELECT 1 FROM preparation_volume LIMIT 1').get() === undefined
  )
    throw new Error('Enrolled target has missing initial aggregates')
}
/** Content address and exact-body equality prove reuse; insertion belongs to the enclosing start transaction. */
function payload(
  database: DatabaseSync,
  value: { readonly json: string; readonly hash: string },
): string {
  const existing = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(value.hash)
  if (existing !== undefined) {
    if (text(existing.payloadJson) !== value.json)
      throw new Error('Canonical payload hash collision')
  } else database.prepare('INSERT INTO request_payloads VALUES (?,?)').run(value.hash, value.json)
  return value.hash
}
/** The real start/cache/input source is already installed with its original ID. This new
 * source transaction invokes the projection once; equal inputs are still distinct starts.
 * No end/future baseline is preinstalled, and no activity or completion shell is allocated. */
export function projectCallStart(database: DatabaseSync, id: ActivityId): void {
  if (!database.isTransaction)
    throw new Error('Call start projection requires its actual source transaction')
  const rows = database
    .prepare(
      "SELECT routeId,endActivityId,inputBasisActivityId,NULL AS taskStartActivityId,'foreground' AS purpose" +
        ` FROM foreground_requests WHERE startActivityId=?
    UNION ALL SELECT routeId,endActivityId,NULL,taskStartActivityId,NULL FROM maintenance_calls` +
        ' WHERE startActivityId=?',
    )
    .all(id, id)
  const parent = database
    .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
    .get(id)
  if (rows.length !== 1 || parent === undefined || parent.resultOfActivityId !== null)
    throw new Error('Call start projection has no unique actual source')
  const source = rows[0]!
  const foreground = source.purpose === 'foreground'
  if (
    parent.kind !== (foreground ? 'foreground-request-start' : 'maintenance-call-start') ||
    source.endActivityId !== null
  )
    throw new Error('Call start projection requires its original unfinished start')
  const routeId = integer(source.routeId)
  const original = readOriginalCallPriceSource(database, id)
  if (
    original.routeId !== routeId ||
    database.prepare('SELECT 1 FROM call_cache_inputs WHERE callStartActivityId=?').get(id) ===
      undefined
  )
    throw new Error('Call start projection lost its original route/cache source')
  let purpose: CallPurpose
  if (foreground) {
    if (integer(source.inputBasisActivityId) >= id)
      throw new Error('Call start projection has a future input basis')
    purpose = 'foreground'
  } else {
    const task = activityId(integer(source.taskStartActivityId))
    if (task >= id) throw new Error('Call start projection has a future task')
    try {
      const actual = readMaintenanceTaskSource(database, task)
      if (actual.endActivityId !== null)
        throw new Error('Call start projection preinstalled a later task completion')
      purpose = actual.purpose
    } catch (cause: unknown) {
      if (cause instanceof DomainCommandRejected)
        throw new Error('Call start projection lost its promised actual task', { cause })
      throw cause
    }
  }
  database
    .prepare(
      'INSERT INTO ' +
        ('call_accounting_counts(routeId,purpose,calls,openCalls,localIncompleteCalls,providerIncompleteCalls,' +
          'unassociatedSettlements,lastUnassociatedSettlementActivityId)') +
        `
    VALUES (?,?,1,1,1,1,0,NULL) ON CONFLICT(routeId,purpose) DO UPDATE SET calls=calls+1,openCalls=openCalls+1,
      localIncompleteCalls=localIncompleteCalls+1,providerIncompleteCalls=providerIncompleteCalls+1`,
    )
    .run(routeId, purpose)
  if (foreground) registerForegroundQualityStart(database, id)
}
/** The actual start PK and the enclosing transaction accept these narrow pre-pull facts once. */
function saveCache(
  database: DatabaseSync,
  start: ActivityId,
  input: CallCacheInput,
  normal: NormalHotEvidence | null,
): void {
  database
    .prepare('INSERT INTO call_cache_inputs VALUES (?,?,?,?,?,?,?,?,?)')
    .run(
      start,
      input.referenceStatus,
      input.referenceInputHash,
      input.sharedPrefixTokens,
      input.estimationRule,
      normal?.status ?? null,
      normal?.referenceInputHash ?? null,
      normal?.referenceInputTokens ?? null,
      normal?.normalMissTokens ?? null,
    )
}

/** Pure external boundary; snapshot and reject malformed source material before issuing worker IO. */
export function prepareForegroundCall(original: BeginForegroundCall): BeginForegroundCall {
  const input = JSON.parse(canonicalJson(original)) as BeginForegroundCall
  validatePriceRuleInput(input.price)
  activityBasis(input.inputBasisActivityId)
  count(input.actualInputTokens)
  if (
    input.route === null ||
    typeof input.route !== 'object' ||
    typeof input.route.provider !== 'string' ||
    input.route.provider.length === 0 ||
    typeof input.route.model !== 'string' ||
    input.route.model.length === 0
  )
    throw new TypeError('Invalid actual route')
  validateCallCacheInput(input.cacheInput, input.actualInputTokens)
  hot(input.normalHot, input.actualInputTokens)
  canonicalJson(input.generationOptions)
  if (input.inputOverride !== null) canonicalJson(input.inputOverride)
  readCallRequestControlOverrides({
    kind: 'foreground',
    generationOptions: input.generationOptions,
    inputOverride: input.inputOverride,
  })
  readForegroundInputOverride(input.inputOverride)
  return input
}

/** Pure external boundary. Structural unions are checked at runtime, including explicit XOR parts. */
export function prepareMaintenanceCall(original: BeginMaintenanceCall): BeginMaintenanceCall {
  const input = JSON.parse(canonicalJson(original)) as BeginMaintenanceCall
  validatePriceRuleInput(input.price)
  activityId(input.taskStartActivityId)
  validateCallCacheInput(input.cacheInput)
  if (
    input.route === null ||
    typeof input.route !== 'object' ||
    typeof input.route.provider !== 'string' ||
    input.route.provider.length === 0 ||
    typeof input.route.model !== 'string' ||
    input.route.model.length === 0
  )
    throw new TypeError('Invalid actual route')
  if (input.baseCallStartActivityId !== null) activityId(input.baseCallStartActivityId)
  if (!Array.isArray(input.parts)) throw new TypeError('Maintenance input requires ordered parts')
  for (const part of input.parts) {
    const keys = Object.keys(part)
    if (keys.length !== 1) throw new TypeError('Maintenance input part requires exactly one source')
    if ('sourceEventActivityId' in part) activityId(part.sourceEventActivityId)
    else if ('responseEndActivityId' in part) activityId(part.responseEndActivityId)
    else if ('payload' in part) fixLocalRequestPart(part.payload)
    else throw new TypeError('Unknown maintenance input part')
  }
  canonicalJson(input.generationOptions)
  readCallRequestControlOverrides({
    kind: 'maintenance',
    generationOptions: input.generationOptions,
  })
  return input
}

/** One actual invocation owner allocates one start, even for identical inputs/retries. The source
 * transaction accepts original-price adoption, start, pre-pull evidence and all open/unknown counts.
 * No network IO or input-measurement completion identity is created here. */
export function beginForegroundCall(
  database: DatabaseSync,
  original: BeginForegroundCall,
): CallStart {
  const input = prepareForegroundCall(original)
  const options = canonicalJson(input.generationOptions)
  const override = input.inputOverride === null ? null : canonicalJsonHash(input.inputOverride)
  return transaction(database, true, () => {
    requireEnrolled(database)
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined || input.inputBasisActivityId > integer(tail.activityId))
      throw new DomainCommandRejected('Actual input basis is not accepted')
    const route = adoptRoutePrice(database, input.route, input.price)
    const start = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('foreground-request-start')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO ' +
          'foreground_requests(startActivityId,routeId,inputBasisActivityId,generationOptionsJson,inputOverridePayloadId) ' +
          'VALUES (?,?,?,?,?)',
      )
      .run(
        start,
        route.routeId,
        input.inputBasisActivityId,
        options,
        override === null ? null : payload(database, override),
      )
    saveCache(database, start, input.cacheInput, input.normalHot)
    projectCallStart(database, start)
    return {
      startActivityId: start,
      routeId: route.routeId,
      originalPriceActivityId: route.priceActivityId,
    }
  })
}

/** A distinct actual maintenance invocation. Root parts are the complete actual messages;
 * a nonnull base alone adds its incremental parts. No historical messages are prepended. The
 * real task and this atomic start plus counters prove acceptance, never input equality. */
export function beginMaintenanceCall(
  database: DatabaseSync,
  original: BeginMaintenanceCall,
): CallStart {
  const input = prepareMaintenanceCall(original)
  const parts = input.parts.map((part) => {
    const keys = Object.keys(part)
    if (keys.length !== 1) throw new TypeError('Maintenance input part requires exactly one source')
    if ('sourceEventActivityId' in part)
      return { kind: 'source' as const, id: activityId(part.sourceEventActivityId) }
    if ('responseEndActivityId' in part)
      return { kind: 'response' as const, id: activityId(part.responseEndActivityId) }
    if ('payload' in part)
      return { kind: 'payload' as const, content: canonicalJsonHash(part.payload as JsonValue) }
    throw new TypeError('Unknown maintenance input part')
  })
  const options = canonicalJson(input.generationOptions)
  return transaction(database, true, () => {
    requireEnrolled(database)
    const task = readMaintenanceTaskSource(database, input.taskStartActivityId)
    if (task.endActivityId !== null)
      throw new DomainCommandRejected('Maintenance task already completed')
    if (input.baseCallStartActivityId !== null) {
      const base = database
        .prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE startActivityId=?')
        .get(input.baseCallStartActivityId)
      if (base === undefined || integer(base.taskStartActivityId) !== input.taskStartActivityId)
        throw new DomainCommandRejected('Maintenance base belongs to another task')
    }
    for (const part of parts) {
      if (part.kind === 'source') {
        readMaintenanceRawPart(database, part.id, task)
      } else if (part.kind === 'response') {
        const source = database
          .prepare(
            'SELECT taskStartActivityId,replayMessageJson IS NOT NULL AS hasReplay FROM maintenance_calls' +
              ' JOIN maintenance_responses ON maintenance_responses.endActivityId=maintenance_calls.endActivityId' +
              ' WHERE maintenance_calls.endActivityId=?',
          )
          .get(part.id)
        if (
          source === undefined ||
          integer(source.taskStartActivityId) !== input.taskStartActivityId
        )
          throw new DomainCommandRejected('Maintenance replay belongs to another task')
        if (source.hasReplay !== 1n)
          throw new DomainCommandRejected(
            'Maintenance input requires a real retained replay message',
          )
      }
    }
    const route = adoptRoutePrice(database, input.route, input.price)
    const start = activityId(
      integer(
        BigInt(
          database.prepare("INSERT INTO activities(kind) VALUES ('maintenance-call-start')").run()
            .lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'INSERT INTO ' +
          'maintenance_calls(startActivityId,taskStartActivityId,routeId,generationOptionsJson,baseCallStartActivityId) VALUES ' +
          '(?,?,?,?,?)',
      )
      .run(start, input.taskStartActivityId, route.routeId, options, input.baseCallStartActivityId)
    for (const [ordinal, part] of parts.entries())
      database
        .prepare('INSERT INTO maintenance_input_parts VALUES (?,?,?,?,?)')
        .run(
          start,
          ordinal,
          part.kind === 'source' ? part.id : null,
          part.kind === 'payload' ? payload(database, part.content) : null,
          part.kind === 'response' ? part.id : null,
        )
    saveCache(database, start, input.cacheInput, null)
    projectCallStart(database, start)
    return {
      startActivityId: start,
      routeId: route.routeId,
      originalPriceActivityId: route.priceActivityId,
    }
  })
}
