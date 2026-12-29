import { correctedTokens } from '../../economics/token-correction.js'
import { isSafeInteger } from '../../validation.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import {
  readActualForegroundResponse,
  validateForegroundTermination,
} from '../../call/foreground-response.js'
import {
  prepareMaintenanceResponse,
  validateMaintenanceTermination,
} from '../../maintenance/maintenance-response.js'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { readCallAccountingSource } from './call-accounting-source.js'
import { originalCallPrice } from './prices.js'
import { selectPriceTier } from './price-rule.js'
import { acceptNoPullQuality } from './quality-period.js'
import { acceptOriginalMessage, acceptProtection, insertRaw } from '../core/raw.js'
import { prepareEvent } from '../core/source-events.js'
import type { PreparedEvent } from '../core/source-events.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityId } from '../primitives.js'
import { acceptTierBoundaries } from './tier-boundaries.js'
import { installForegroundSettlement } from './settlement-source.js'
import type { ActivityId, JsonValue } from '../primitives.js'
import type { CallEnd, FinishForegroundCall, FinishMaintenanceCall } from './call-types.js'
import type { RawRef } from '../core/source-types.js'
import type { PriceRule } from './economic-model.js'
import { WaitingChanges } from './waiting.js'

function fields(
  value: unknown,
  names: readonly string[],
): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    Object.keys(value).some((key) => !names.includes(key))
  )
    throw new TypeError('Invalid actual call termination shape')
}
function count(value: number): void {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Invalid actual complete input length')
}
function pull(value: unknown): asserts value is boolean | null {
  if (value !== true && value !== false && value !== null)
    throw new TypeError('Actual pull observation must be explicit')
}
function persistedPull(value: SQLOutputValue | undefined): boolean | null {
  if (value === null) return null
  if (value === 0n || value === 1n) return value === 1n
  throw new Error('Invalid persisted call participation')
}

interface PreparedForeground {
  readonly input: FinishForegroundCall
  readonly event: PreparedEvent | null
  readonly billing: boolean
  readonly observed: boolean | null
  readonly terminal: JsonValue | null
}
function foreground(original: FinishForegroundCall): PreparedForeground {
  const { input, event } = foregroundSource(original)
  const terminal = input.end.kind === 'committed' ? input.end.endPayload : input.end.terminal
  const actual = readActualForegroundResponse(event?.event ?? null, terminal)
  const evidence = actual.hasBillingEvidence
  // Actual usage, including zero, proves response observation independently of positive H.
  const participated = validateForegroundTermination(actual, input.pullObserved)
  return {
    input,
    event,
    billing: event !== null && evidence,
    observed: participated ? true : input.pullObserved,
    terminal,
  }
}

/** Pure fixed source boundary, including runtime XOR validation. The recovery discriminator
 * grants no association/continuity authority; the actual persisted start/raw are checked below. */
function foregroundSource(original: FinishForegroundCall): {
  readonly input: FinishForegroundCall
  readonly event: PreparedEvent | null
} {
  const input = JSON.parse(canonicalJson(original)) as FinishForegroundCall
  fields(input, ['startActivityId', 'source', 'inputTokens', 'end', 'pullObserved'])
  activityId(input.startActivityId)
  pull(input.pullObserved)
  if (input.source !== 'live' && input.source !== 'continuous-recovery')
    throw new TypeError('Unknown foreground termination source')
  if (input.inputTokens === null) {
    if (input.source !== 'continuous-recovery')
      throw new TypeError('Live termination requires its actual fixed input length')
  } else count(input.inputTokens)
  let event: PreparedEvent | null = null
  if (input.end.kind === 'committed') {
    fields(input.end, ['kind', 'event', 'endPayload'])
    event = prepareEvent(input.end.event)
    if (event.event.type !== 'assistant/message' && event.event.type !== 'assistant/attempt')
      throw new TypeError('Committed foreground end requires actual assistant raw')
    if (isReplacementSurfaceEvent(event.event))
      throw new TypeError('Foreground end cannot accept a replacement')
  } else if (input.end.kind === 'abandoned') fields(input.end, ['kind', 'terminal'])
  else throw new TypeError('Unknown foreground end kind')
  return { input, event }
}

/** Pure external ingress; malformed response/usage is rejected before worker IO, not reclassified
 * as an internal SQL fault. It returns only the fixed source command, no measurement wrapper. */
export function prepareForegroundEnd(original: FinishForegroundCall): FinishForegroundCall {
  return foreground(original).input
}

/** Pure complete maintenance response boundary; partial model/task success is not manufactured. */
export function prepareMaintenanceEnd(original: FinishMaintenanceCall): FinishMaintenanceCall {
  const input = JSON.parse(canonicalJson(original)) as FinishMaintenanceCall
  fields(input, ['startActivityId', 'endKind', 'pullObserved', 'response'])
  activityId(input.startActivityId)
  const response = prepareMaintenanceResponse(input.response)
  // Independent usage (including known zero) or actual retained response material proves
  // observation at this first end. A diagnosis/unknown-null alone proves neither pull nor
  // no-pull, and no later entry/replay may revise an already accepted end's participation.
  const observed = validateMaintenanceTermination(response, input.endKind, input.pullObserved)
  return { ...input, pullObserved: observed ? true : input.pullObserved, response }
}

/** Content address and exact bytes prove payload reuse inside this source transaction. */
function acceptPayload(database: DatabaseSync, value: JsonValue): string {
  const content = canonicalJsonHash(value)
  const existing = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(content.hash)
  if (existing === undefined)
    database.prepare('INSERT INTO request_payloads VALUES (?,?)').run(content.hash, content.json)
  else if (text(existing.payloadJson) !== content.json)
    throw new Error('Actual terminal payload hash collision')
  return content.hash
}
function samePayload(
  database: DatabaseSync,
  id: SQLOutputValue | undefined,
  value: JsonValue | null,
  required: boolean,
): void {
  if (id === null) {
    if (required)
      throw new Error('Accepted abandoned end lost its required actual terminal payload')
    if (value !== null) throw new DomainCommandRejected('Conflicting accepted terminal payload')
    return
  }
  const actual = database
    .prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?')
    .get(text(id))
  if (actual === undefined) throw new Error('Accepted end lost its actual terminal payload')
  const persisted = canonicalJsonHash(JSON.parse(text(actual.payloadJson)))
  if (persisted.hash !== text(id) || persisted.json !== actual.payloadJson)
    throw new Error('Accepted terminal payload has corrupt canonical content')
  const expected = canonicalJsonHash(value)
  if (text(id) !== expected.hash || text(actual.payloadJson) !== expected.json)
    throw new DomainCommandRejected('Conflicting accepted terminal payload')
}
/** The real end is installed; its new source transaction alone removes the start's open
 * responsibility. localInputAvailable is transient actual-source recoverability, never a
 * persisted fact, Native success or a tier-NULL guess. A target derives it from its selected
 * complete input graph; already accepted entries later consume their own pending once. */
export function projectCallEndAccounting(
  database: DatabaseSync,
  end: ActivityId,
  localInputAvailable: boolean,
): void {
  if (!database.isTransaction)
    throw new Error('End accounting requires its actual source transaction')
  if (typeof localInputAvailable !== 'boolean')
    throw new Error('End accounting requires actual local-input availability')
  const source = readCallAccountingSource(database, end)
  if (source.kind !== 'linked') throw new Error('Actual end cannot become unassociated')
  const start = source.startActivityId
  const counts = database
    .prepare(
      'SELECT openCalls,localIncompleteCalls,providerIncompleteCalls FROM' +
        ' call_accounting_counts WHERE routeId=? AND purpose=?',
    )
    .get(source.routeId, source.purpose)
  if (
    counts === undefined ||
    integer(counts.openCalls) < 1 ||
    integer(counts.localIncompleteCalls) < 1 ||
    integer(counts.providerIncompleteCalls) < 1
  )
    throw new Error('Actual end lost its open accounting responsibility')
  const noPull = source.pullObserved === false
  database
    .prepare(
      'UPDATE call_accounting_counts SET openCalls=openCalls-1,' +
        'localIncompleteCalls=localIncompleteCalls-?,' +
        'providerIncompleteCalls=providerIncompleteCalls-? WHERE routeId=? AND purpose=?',
    )
    .run(Number(noPull), Number(noPull), source.routeId, source.purpose)
  if (noPull) {
    if (source.quality !== null) acceptNoPullQuality(database, source.quality)
  } else {
    if (localInputAvailable)
      database.prepare("INSERT INTO pending_call_calculations VALUES (?,'local')").run(start)
    database.prepare("INSERT INTO pending_call_calculations VALUES (?,'provider')").run(start)
  }
}

/** One actual invocation's raw/end is the completion fact. New source membership/protection,
 * ordinals/waiting/boundaries, pending/counts and terminal material share this short transaction.
 * Replay compares facts without adding entries, notifications, or current-state corrections. */
export function finishForegroundCall(
  database: DatabaseSync,
  original: FinishForegroundCall,
): { readonly acceptance: CallEnd; readonly changed: boolean } {
  const prepared = foreground(original)
  const { input, event } = prepared
  return transaction(database, true, () => {
    const call = database
      .prepare(
        'SELECT call.routeId,call.endActivityId,call.endKind,call.endPullObserved,' +
          'call.endPayloadId,parent.kind AS parentKind FROM foreground_requests AS call' +
          ' LEFT JOIN activities AS parent ON parent.activityId=call.startActivityId' +
          ' WHERE call.startActivityId=?',
      )
      .get(input.startActivityId)
    if (call === undefined)
      throw new DomainCommandRejected('Foreground end has no accepted actual start')
    if (call.parentKind !== 'foreground-request-start')
      throw new Error('Actual foreground start lost its promised activity')
    const rule = originalCallPrice(database, input.startActivityId)
    if (rule.routeId !== integer(call.routeId))
      throw new Error('Actual call has a contradictory original route')
    if (event?.event.type === 'assistant/message') {
      const route = database
        .prepare('SELECT provider,model FROM routes WHERE routeId=?')
        .get(rule.routeId)
      const source = event.event.data.message.source as { provider?: unknown; model?: unknown }
      if (route === undefined) throw new Error('Actual foreground start lost its route')
      if (
        (source.provider !== undefined || source.model !== undefined) &&
        (source.provider !== route.provider || source.model !== route.model)
      )
        throw new DomainCommandRejected('Actual assistant response contradicts its accepted route')
    }
    if (call.endActivityId !== null) return replayForegroundEnd(database, prepared, call, rule)
    const { raw, end } = installForegroundEnd(database, prepared)
    if (raw !== null && event !== null) {
      const changes = new WaitingChanges(database, end)
      const owner = acceptOriginalMessage(database, event, raw)
      acceptProtection(database, event, raw, owner, changes)
      installForegroundSettlement(database, raw.activityId, {
        routeId: rule.routeId,
        hasBillingEvidence: prepared.billing,
        priceActivityId: rule.activityId,
        tierOrdinal:
          input.inputTokens === null
            ? null
            : selectPriceTier(rule, correctedTokens(input.inputTokens, rule.tokenCorrection))
                .tierOrdinal,
      })
      changes.settle()
      changes.save()
      acceptTierBoundaries(
        database,
        input.startActivityId,
        end,
        rule,
        input.inputTokens,
        prepared.billing,
      )
    }
    projectCallEndAccounting(database, end, input.inputTokens !== null)
    return { acceptance: { endActivityId: end, raw }, changed: true }
  })
}

/** Existing raw/end is the completion fact. Replay checks classification without projections. */
function replayForegroundEnd(
  database: DatabaseSync,
  prepared: PreparedForeground,
  call: Record<string, SQLOutputValue>,
  rule: PriceRule,
) {
  const { input, event } = prepared
  if (call.endKind !== input.end.kind || persistedPull(call.endPullObserved) !== prepared.observed)
    throw new DomainCommandRejected('Conflicting accepted actual foreground end')
  samePayload(database, call.endPayloadId, prepared.terminal, input.end.kind === 'abandoned')
  const source = readCallAccountingSource(database, activityId(integer(call.endActivityId)))
  if (source.kind !== 'linked') throw new Error('Accepted foreground end lost its actual call')
  if (event !== null) {
    const replay = insertRaw(database, event, input.startActivityId)
    if (replay.changed || replay.raw.activityId !== source.endActivityId)
      throw new Error('Accepted foreground end has no matching raw completion')
    const settlement = database
      .prepare(
        'SELECT hasBillingEvidence,tierOrdinal FROM foreground_settlements WHERE eventActivityId=?',
      )
      .get(source.endActivityId)
    const tier =
      input.inputTokens === null
        ? null
        : selectPriceTier(rule, correctedTokens(input.inputTokens, rule.tokenCorrection))
            .tierOrdinal
    if (settlement === undefined) throw new Error('Accepted foreground end lost its settlement')
    if (
      integer(settlement.hasBillingEvidence) !== Number(prepared.billing) ||
      (settlement.tierOrdinal === null ? null : integer(settlement.tierOrdinal)) !== tier
    )
      throw new DomainCommandRejected('Conflicting accepted foreground classification')
  }
  return {
    acceptance: { endActivityId: source.endActivityId, raw: source.raw },
    changed: false,
  }
}

/** New raw/end, terminal payload and one-fill call columns share the caller's actual TX.
 * This is only the new-fact branch; replay was decided before entering it. */
function installForegroundEnd(database: DatabaseSync, prepared: PreparedForeground) {
  const { input, event } = prepared
  let raw: RawRef | null = null
  let end: ActivityId
  if (event === null)
    end = activityId(
      integer(
        BigInt(
          database
            .prepare(
              "INSERT INTO activities(kind,resultOfActivityId) VALUES ('foreground-request-end',?)",
            )
            .run(input.startActivityId).lastInsertRowid,
        ),
      ),
    )
  else {
    const accepted = insertRaw(database, event, input.startActivityId)
    if (!accepted.changed)
      throw new Error('Unfinished actual call already has an accepted raw completion')
    raw = accepted.raw
    end = raw.activityId
  }
  const terminal =
    prepared.terminal === null && input.end.kind === 'committed'
      ? null
      : acceptPayload(database, prepared.terminal)
  if (
    input.source === 'live' &&
    database
      .prepare(
        'SELECT activityId FROM replacement_receipts WHERE activityId>? AND' +
          ' activityId<? ORDER BY activityId LIMIT 1',
      )
      .get(input.startActivityId, end) !== undefined
  ) {
    throw new Error('Live foreground execution overlapped an actual replacement receipt')
  }
  database
    .prepare(
      'UPDATE foreground_requests SET endActivityId=?,endKind=?,endPullObserved=?,' +
        'endPayloadId=? WHERE startActivityId=?',
    )
    .run(
      end,
      input.end.kind,
      prepared.observed === null ? null : Number(prepared.observed),
      terminal,
      input.startActivityId,
    )
  return { raw, end }
}

/** Pure stored-response integrity boundary used only when a replay differs. Equal canonical
 * bytes already prove the current prepared input; a damaged stored format is not a caller conflict. */
function acceptedResponseValue(value: SQLOutputValue | undefined): JsonValue {
  if (value === null) return null
  const json = text(value)
  const parsed = JSON.parse(json) as JsonValue
  if (canonicalJson(parsed) !== json)
    throw new Error('Accepted maintenance response has corrupt canonical JSON')
  return parsed
}

/** Actual maintenance end and complete retained response prove completion, independently of
 * summary validation/decision authorization. It accepts no foreground settlement or task success. */
export function finishMaintenanceCall(
  database: DatabaseSync,
  original: FinishMaintenanceCall,
): { readonly acceptance: CallEnd; readonly changed: boolean } {
  const input = prepareMaintenanceEnd(original)
  const body = input.response
  const values = [
    canonicalJson(body.streamOutcome),
    body.assembledResponse === null ? null : canonicalJson(body.assembledResponse),
    body.replayMessage === null ? null : canonicalJson(body.replayMessage),
    body.retainedToolCalls === null ? null : canonicalJson(body.retainedToolCalls),
  ] as const
  return transaction(database, true, () => {
    const call = database
      .prepare(
        'SELECT call.endActivityId,call.endKind,call.endPullObserved,activity.kind FROM' +
          ' maintenance_calls AS call LEFT JOIN activities AS activity ON' +
          ' activity.activityId=call.startActivityId WHERE call.startActivityId=?',
      )
      .get(input.startActivityId)
    if (call === undefined)
      throw new DomainCommandRejected('Maintenance end has no accepted actual start')
    if (call.kind !== 'maintenance-call-start')
      throw new Error('Actual maintenance start lost its promised activity')
    if (call.endActivityId !== null) {
      const response = database
        .prepare(
          'SELECT streamOutcomeJson,assembledResponseJson,replayMessageJson,' +
            'retainedToolCallsJson FROM maintenance_responses WHERE endActivityId=?',
        )
        .get(integer(call.endActivityId))
      if (response === undefined)
        throw new Error('Accepted maintenance end lost its actual response')
      if (
        call.endKind !== input.endKind ||
        persistedPull(call.endPullObserved) !== input.pullObserved ||
        Object.values(response).some((value, index) => value !== values[index])
      ) {
        // Read the promised original source before reporting a healthy content conflict.
        // This neither updates/reinterprets an end nor admits an old response format.
        prepareMaintenanceEnd({
          startActivityId: input.startActivityId,
          endKind: text(call.endKind) as FinishMaintenanceCall['endKind'],
          pullObserved: persistedPull(call.endPullObserved),
          response: {
            streamOutcome: acceptedResponseValue(
              response.streamOutcomeJson,
            ) as FinishMaintenanceCall['response']['streamOutcome'],
            assembledResponse: acceptedResponseValue(response.assembledResponseJson),
            replayMessage: acceptedResponseValue(response.replayMessageJson),
            retainedToolCalls: acceptedResponseValue(response.retainedToolCallsJson),
          },
        })
        throw new DomainCommandRejected('Conflicting accepted actual maintenance end')
      }
      readCallAccountingSource(database, activityId(integer(call.endActivityId)))
      return {
        acceptance: { endActivityId: activityId(integer(call.endActivityId)), raw: null },
        changed: false,
      }
    }
    const end = activityId(
      integer(
        BigInt(
          database
            .prepare(
              "INSERT INTO activities(kind,resultOfActivityId) VALUES ('maintenance-call-end',?)",
            )
            .run(input.startActivityId).lastInsertRowid,
        ),
      ),
    )
    database
      .prepare(
        'UPDATE maintenance_calls SET endActivityId=?,endKind=?,endPullObserved=? WHERE startActivityId=?',
      )
      .run(
        end,
        input.endKind,
        input.pullObserved === null ? null : Number(input.pullObserved),
        input.startActivityId,
      )
    database.prepare('INSERT INTO maintenance_responses VALUES (?,?,?,?,?)').run(end, ...values)
    projectCallEndAccounting(database, end, true)
    return { acceptance: { endActivityId: end, raw: null }, changed: true }
  })
}
