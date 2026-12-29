import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readOriginalCallPriceSource, readPriceRule } from './prices.js'
import { validatePriceRuleInput } from './price-rule.js'
import {
  readMaintenanceRawPart,
  readMaintenanceTaskSource,
  readRawCutAtBasis,
} from '../maintenance/task-sources.js'
import type { MaintenanceTaskSource } from '../maintenance/task-sources.js'
import { DomainCommandRejected, integer, text, transaction } from '../core/sql-domain.js'
import { activityBasis, activityId, rawCut, rawSeq, routeId } from '../primitives.js'
import type { ActivityBasis, ActivityId, JsonValue, RouteId } from '../primitives.js'
import type {
  ActualCacheReference,
  ActualHotReference,
  CallInputSource,
  CallInputSourcePart,
  CallReferenceCapture,
  CaptureCallReferences,
  MaintenanceReplay,
  ReadMaintenanceReplays,
  ReadCallInputSources,
} from './call-types.js'
import type { RawRef } from '../core/source-types.js'
import type { PriceRule } from './economic-model.js'

function exact(value: unknown, keys: string): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys
  )
    throw new TypeError('Invalid exact call-reference selection')
}
function ids(values: readonly ActivityId[], maximum?: number): void {
  if (!Array.isArray(values) || (maximum !== undefined && values.length > maximum))
    throw new TypeError('Invalid bounded actual owner/source identities')
  const seen = new Set<number>()
  for (const id of values) {
    activityId(id)
    if (seen.has(id)) throw new TypeError('Call-reference selection repeats an identity')
    seen.add(id)
  }
}
/** Pure fixed actual-start capture ingress, without adopting a rule or asserting owner proof. */
export function prepareCallReferences(original: CaptureCallReferences): CaptureCallReferences {
  const input = JSON.parse(canonicalJson(original)) as CaptureCallReferences
  exact(input, 'excludedUnpulledStartActivityIds,price,route')
  exact(input.route, 'model,provider')
  validatePriceRuleInput(input.price)
  if (
    typeof input.route.provider !== 'string' ||
    input.route.provider.length === 0 ||
    typeof input.route.model !== 'string' ||
    input.route.model.length === 0
  )
    throw new TypeError('Missing actual reference route')
  ids(input.excludedUnpulledStartActivityIds, 2)
  return input
}
/** Pure explicit replay-address ingress; it never broadens into all task responses. */
export function prepareMaintenanceReplays(
  original: ReadMaintenanceReplays,
): ReadMaintenanceReplays {
  const input = JSON.parse(canonicalJson(original)) as ReadMaintenanceReplays
  exact(input, 'endActivityIds')
  ids(input.endActivityIds)
  return input
}
/** Pure detached recovery selection. Repeated explicit roots share one graph traversal;
 * no arbitrary cap, call enumeration or complete input/body wrapper is introduced. */
export function prepareReadCallInputSources(original: ReadCallInputSources): ReadCallInputSources {
  const input = JSON.parse(canonicalJson(original)) as ReadCallInputSources
  exact(input, 'basisActivityId,startActivityIds')
  activityBasis(input.basisActivityId)
  if (!Array.isArray(input.startActivityIds))
    throw new TypeError('Recovery input roots must be an explicit array')
  for (const id of input.startActivityIds) activityId(id)
  return { ...input, startActivityIds: [...new Set(input.startActivityIds)] }
}
function json(value: SQLOutputValue | undefined): JsonValue {
  const saved = text(value)
  const parsed = JSON.parse(saved) as JsonValue
  if (canonicalJson(parsed) !== saved) throw new Error('Persisted source JSON is not canonical')
  return parsed
}
function observed(value: SQLOutputValue | undefined): boolean | null {
  if (value === null) return null
  if (value === 0n || value === 1n) return value === 1n
  throw new Error('Invalid persisted reference participation')
}
function raw(
  database: DatabaseSync,
  id: number,
): RawRef & { readonly resultOf: ActivityId | null } {
  const row = database
    .prepare(
      `SELECT raw.seq,raw.eventType,raw.eventHash,activity.kind,activity.resultOfActivityId FROM raw_events AS raw
    LEFT JOIN activities AS activity ON activity.activityId=raw.activityId WHERE raw.activityId=?`,
    )
    .get(id)
  if (row === undefined || row.kind !== 'raw-event' || !/^[0-9a-f]{64}$/.test(text(row.eventHash)))
    throw new Error('Reference lost its actual complete raw identity')
  return {
    activityId: activityId(id),
    seq: rawSeq(integer(row.seq)),
    eventType: text(row.eventType),
    eventHash: text(row.eventHash),
    resultOf: row.resultOfActivityId === null ? null : activityId(integer(row.resultOfActivityId)),
  }
}
function rawReference(database: DatabaseSync, id: number): RawRef {
  const { resultOf: _, ...source } = raw(database, id)
  return source
}
function payload(database: DatabaseSync, value: SQLOutputValue | undefined): string {
  const id = text(value)
  if (
    !/^[0-9a-f]{64}$/.test(id) ||
    database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(id) === undefined
  )
    throw new Error('Call input lost its promised local payload')
  return id
}
function enrollment(database: DatabaseSync): ActivityId {
  const row = database
    .prepare(
      'SELECT enrollment.activityId,activity.kind FROM enrollments AS enrollment ' +
        'LEFT JOIN activities AS activity ON activity.activityId=enrollment.activityId LIMIT 1',
    )
    .get()
  if (row === undefined) throw new DomainCommandRejected('Session is not managed')
  if (row.kind !== 'enrollment')
    throw new Error('Managed reference capture lost its actual enrollment')
  return activityId(integer(row.activityId))
}

type InputRow = Readonly<Record<string, SQLOutputValue>>

/** Pure start/price proof in the caller's transaction. Every real start retains its own
 * adoption lookup; only complete immutable rule validation is shared by this operation. */
function readInputStart(
  database: DatabaseSync,
  id: ActivityId,
  basis: number,
  rules: Map<ActivityId, PriceRule>,
) {
  const fore = database
    .prepare(
      'SELECT routeId,inputBasisActivityId,generationOptionsJson,inputOverridePayloadId,endActivityId,endKind,' +
        'endPullObserved,endPayloadId FROM foreground_requests WHERE startActivityId=?',
    )
    .get(id)
  const maintenance = database
    .prepare(
      'SELECT taskStartActivityId,routeId,generationOptionsJson,baseCallStartActivityId,endActivityId,endKind,' +
        'endPullObserved FROM maintenance_calls WHERE startActivityId=?',
    )
    .get(id)
  const parent = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(id)
  if (
    (fore === undefined) === (maintenance === undefined) ||
    id > basis ||
    parent?.kind !== (fore === undefined ? 'maintenance-call-start' : 'foreground-request-start')
  )
    throw new Error('Reference has no unique actual call start')
  if (
    database.prepare('SELECT 1 FROM call_cache_inputs WHERE callStartActivityId=?').get(id) ===
    undefined
  )
    throw new Error('Actual reference start lost its promised pre-pull evidence')
  const row = (fore ?? maintenance)!
  const original = readOriginalCallPriceSource(database, id)
  const route = routeId(integer(row.routeId))
  let rule = rules.get(original.activityId)
  if (rule === undefined) {
    rule = readPriceRule(database, original.activityId)
    rules.set(original.activityId, rule)
  }
  if (original.routeId !== route)
    throw new Error('Reference changed its independent original route/adoption')
  if (
    route !== rule.routeId ||
    database.prepare('SELECT 1 FROM routes WHERE routeId=?').get(route) === undefined
  )
    throw new Error('Reference has no matching original route')
  return { fore, maintenance, row, route, originalPriceActivityId: rule.activityId }
}

/** Pure fixed task source, reused only within this graph's outer transaction. Cold
 * completed tasks remain sources; this read does not grant new execution eligibility. */
function readInputTask(
  database: DatabaseSync,
  task: ActivityId,
  id: ActivityId,
  tasks: Map<ActivityId, MaintenanceTaskSource>,
): MaintenanceTaskSource {
  let source = tasks.get(task)
  if (source === undefined) {
    try {
      source = readMaintenanceTaskSource(database, task)
    } catch (cause: unknown) {
      if (cause instanceof DomainCommandRejected)
        throw new Error('Maintenance reference lost its actual task identity', { cause })
      throw cause
    }
    tasks.set(task, source)
  }
  if (source.basisActivityId >= task || task >= id)
    throw new Error('Maintenance reference has invalid fixed task order')
  return source
}

/** Pure exact end proof. Read only the promised response/address existence, without
 * materializing body columns or recomputing an accepted termination or participation. */
function readInputEnd(
  database: DatabaseSync,
  id: ActivityId,
  row: InputRow,
  purpose: CallInputSource['purpose'],
  basis: number,
): CallInputSource['end'] {
  let end: CallInputSource['end'] = null
  if (row.endActivityId !== null) {
    const endId = activityId(integer(row.endActivityId))
    const actual = database
      .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
      .get(endId)
    const kind = row.endKind
    if (
      endId > basis ||
      endId <= id ||
      actual === undefined ||
      integer(actual.resultOfActivityId) !== id
    )
      throw new Error('Reference lost its exact actual end')
    if (purpose === 'foreground') {
      if (kind === 'committed') {
        const event = raw(database, endId)
        if (
          actual.kind !== 'raw-event' ||
          event.resultOf !== id ||
          (event.eventType !== 'assistant/message' && event.eventType !== 'assistant/attempt')
        )
          throw new Error('Committed reference end lost its raw association')
      } else if (
        kind !== 'abandoned' ||
        actual.kind !== 'foreground-request-end' ||
        row.endPayloadId === null
      )
        throw new Error('Abandoned reference lost its actual termination')
      if (row.endPayloadId !== null) payload(database, row.endPayloadId)
    } else if (
      (kind !== 'complete' && kind !== 'error' && kind !== 'cancelled') ||
      actual.kind !== 'maintenance-call-end' ||
      database.prepare('SELECT 1 FROM maintenance_responses WHERE endActivityId=?').get(endId) ===
        undefined
    )
      throw new Error('Maintenance reference lost its actual response')
    if (
      kind !== 'committed' &&
      kind !== 'abandoned' &&
      kind !== 'complete' &&
      kind !== 'error' &&
      kind !== 'cancelled'
    )
      throw new Error('Reference has invalid end kind')
    end = { activityId: endId, kind, pullObserved: observed(row.endPullObserved) }
  } else if (row.endKind !== null || row.endPullObserved !== null)
    throw new Error('Unended reference has an invented result')
  return end
}

/** Pure ordered input-part proof. A raw part uses the original task cut; a response
 * part validates its same-task replay address without following that call's input. */
function readInputPart(
  database: DatabaseSync,
  id: ActivityId,
  task: ActivityId,
  source: Pick<CallInputSource, 'basisActivityId' | 'rawEnd'>,
  part: InputRow,
  index: number,
): CallInputSourcePart {
  if (
    integer(part.ordinal) !== index ||
    [part.sourceEventActivityId, part.payloadId, part.responseEndActivityId].filter(
      (value) => value !== null,
    ).length !== 1
  )
    throw new Error('Actual maintenance input parts lost their exact order/source')
  if (part.sourceEventActivityId !== null) {
    const event = integer(part.sourceEventActivityId)
    let rawSource: RawRef
    try {
      rawSource = readMaintenanceRawPart(database, activityId(event), source)
    } catch (cause: unknown) {
      if (cause instanceof DomainCommandRejected)
        throw new Error('Maintenance input raw escapes its original task cut or message source', {
          cause,
        })
      throw cause
    }
    return { raw: rawSource }
  }
  if (part.payloadId !== null) return { payloadId: payload(database, part.payloadId) }
  const response = activityId(integer(part.responseEndActivityId))
  const owner = database
    .prepare(
      'SELECT call.taskStartActivityId,call.startActivityId,activity.kind,activity.resultOfActivityId,start.kind ' +
        `AS startKind,response.replayMessageJson IS NOT NULL AS hasReplay FROM maintenance_responses AS response
            LEFT JOIN maintenance_calls AS call ON call.endActivityId=response.endActivityId ` +
        `LEFT JOIN activities AS activity ON activity.activityId=response.endActivityId
            LEFT JOIN activities AS start ON start.activityId=call.startActivityId WHERE response.endActivityId=?`,
    )
    .get(response)
  if (
    response >= id ||
    owner === undefined ||
    integer(owner.taskStartActivityId) !== task ||
    owner.kind !== 'maintenance-call-end' ||
    owner.startKind !== 'maintenance-call-start' ||
    integer(owner.resultOfActivityId) !== integer(owner.startActivityId) ||
    owner.hasReplay !== 1n
  )
    throw new Error('Maintenance input lost its actual same-task replay source')
  return { replayEndActivityId: response }
}

/** Pure selected-source graph read. Only actual base links are followed, strictly to earlier
 * starts; response parts add replay addresses, not the referenced call's unrelated input. */
function inputReader(
  database: DatabaseSync,
  basis: number,
  output: Map<ActivityId, CallInputSource>,
): (id: ActivityId) => CallInputSource {
  // One selected graph may contain many repair bases for the SAME immutable task. Reuse only
  // this transaction's narrow source proof rather than redoing it for every base call.
  const tasks = new Map<ActivityId, MaintenanceTaskSource>()
  // Each start keeps its own independent original-adoption lookup. Only validation of one
  // immutable rule's complete tiers is reused inside this exact source-view operation.
  const rules = new Map<ActivityId, PriceRule>()
  return (selected) => {
    let next: ActivityId | null = selected
    while (next !== null && !output.has(next)) {
      const id: ActivityId = next
      const { fore, maintenance, row, route, originalPriceActivityId } = readInputStart(
        database,
        id,
        basis,
        rules,
      )
      let sourceBasis: number
      let sourceRawEnd: number | undefined
      let purpose: CallInputSource['purpose']
      let task: ActivityId | null = null
      if (fore !== undefined) {
        sourceBasis = integer(fore.inputBasisActivityId)
        purpose = 'foreground'
      } else {
        task = activityId(integer(maintenance!.taskStartActivityId))
        const source = readInputTask(database, task, id, tasks)
        sourceBasis = source.basisActivityId
        sourceRawEnd = source.rawEnd
        purpose = source.purpose
      }
      if (sourceBasis >= id) throw new Error('Actual reference input basis is not before its start')
      const end = readInputEnd(database, id, row, purpose, basis)
      const common = {
        startActivityId: id,
        routeId: route,
        originalPriceActivityId,
        basisActivityId: activityBasis(sourceBasis),
        rawEnd:
          sourceRawEnd === undefined
            ? readRawCutAtBasis(database, activityBasis(sourceBasis))
            : rawCut(sourceRawEnd),
        generationOptions: json(row.generationOptionsJson),
        end,
      }
      if (fore !== undefined) {
        output.set(id, {
          ...common,
          purpose: 'foreground',
          inputOverridePayloadId:
            fore.inputOverridePayloadId === null
              ? null
              : payload(database, fore.inputOverridePayloadId),
        })
        next = null
      } else {
        const parts = database
          .prepare(
            'SELECT ordinal,sourceEventActivityId,payloadId,responseEndActivityId FROM maintenance_input_parts' +
              ' WHERE callStartActivityId=? ORDER BY ordinal',
          )
          .all(id)
          .map((part, index) => readInputPart(database, id, task!, common, part, index))
        const base =
          maintenance!.baseCallStartActivityId === null
            ? null
            : activityId(integer(maintenance!.baseCallStartActivityId))
        if (base !== null) {
          const original = database
            .prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE startActivityId=?')
            .get(base)
          if (
            base >= id ||
            original === undefined ||
            integer(original.taskStartActivityId) !== task
          )
            throw new Error('Actual maintenance base is not an earlier same-task input')
        }
        output.set(id, {
          ...common,
          purpose: purpose as 'summary' | 'decision',
          taskStartActivityId: task!,
          baseCallStartActivityId: base,
          parts,
        })
        next = base
      }
    }
    return output.get(selected)!
  }
}

/** Pure internal addressed graph read shared by actual single-reference capture and economic
 * potential-reference selection. The caller owns the outer consistent transaction and chooses
 * real roots within b_E. A base is followed once; response-only parts add replay addresses,
 * never that response call's unrelated input. The RW recovery wrapper below adds external
 * selection/head checks without copying this graph algorithm or granting arbitrary SQL. */
export function readCallInputSources(
  database: DatabaseSync,
  selectedStartActivityIds: readonly ActivityId[],
  basis: ActivityBasis,
): readonly CallInputSource[] {
  if (!database.isTransaction)
    throw new Error('Selected call input sources require their outer consistent transaction')
  activityBasis(basis)
  if (!Array.isArray(selectedStartActivityIds))
    throw new TypeError('Selected call input roots must be explicit')
  const output = new Map<ActivityId, CallInputSource>()
  const read = inputReader(database, basis, output)
  for (const id of selectedStartActivityIds) {
    activityId(id)
    read(id)
  }
  return [...output.values()]
}

/** Pure short RW recovery read over the sole selected graph. The pending page's bound may
 * precede later independent entry acceptance, but cannot exceed this real accepted head.
 * Complete tasks remain valid cold input sources; execution Preparation is not invoked. */
export function readSelectedCallInputSources(
  database: DatabaseSync,
  original: ReadCallInputSources,
): readonly CallInputSource[] {
  const input = prepareReadCallInputSources(original)
  return transaction(database, false, () => {
    enrollment(database)
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Managed recovery input graph lost its actual head')
    if (
      input.basisActivityId > integer(tail.activityId) ||
      input.startActivityIds.some((id) => id > input.basisActivityId)
    )
      throw new DomainCommandRejected('Recovery input selection exceeds its accepted read bound')
    return readCallInputSources(database, input.startActivityIds, input.basisActivityId)
  })
}

/** Pure actual local-reference capture. Cost is two indexed tails plus at most two exclusions,
 * a real unassociated pointer, and the selected input/base/parts graph. It does not scan all
 * uncertain history or claim to return the economic K alternative set. */
export function captureCallReferences(
  database: DatabaseSync,
  original: CaptureCallReferences,
): CallReferenceCapture {
  const input = prepareCallReferences(original)
  return transaction<CallReferenceCapture>(database, false, () => {
    const { basis, reset } = readReferenceBoundary(database, input)
    const route = database
      .prepare('SELECT routeId FROM routes WHERE provider=? AND model=?')
      .get(input.route.provider, input.route.model)
    if (route === undefined)
      return {
        basisActivityId: basis,
        routeId: null,
        adoptedPrice: null,
        resetActivityId: reset,
        cache: { kind: 'none' },
        hot: { kind: 'no-prior' },
        inputs: [],
      }
    const routeIdentity = routeId(integer(route.routeId))
    const adoption = database
      .prepare(
        'SELECT activityId FROM price_adoptions WHERE routeId=? AND activityId<=? ORDER BY activityId DESC LIMIT 1',
      )
      .get(routeIdentity, basis)
    const price =
      adoption === undefined
        ? null
        : readPriceRule(database, activityId(integer(adoption.activityId)))
    let cache = readCacheReference(database, input, routeIdentity, basis)
    const hot = readHotReference(database, input, routeIdentity, basis, reset, price)
    const roots: ActivityId[] = []
    if (cache.kind === 'call') roots.push(cache.callStartActivityId)
    if (hot.kind === 'call') roots.push(hot.callStartActivityId)
    const inputs = readCallInputSources(database, roots, basis)
    const indexed = new Map(inputs.map((source) => [source.startActivityId, source]))
    if (cache.kind === 'call')
      cache = {
        ...cache,
        qualification:
          indexed.get(cache.callStartActivityId)!.end?.pullObserved === true
            ? 'observed'
            : 'uncertain',
      }
    if (hot.kind === 'call') {
      const source = indexed.get(hot.callStartActivityId)!
      if (
        source.purpose !== 'foreground' ||
        source.end?.activityId !== hot.settlement.activityId ||
        source.originalPriceActivityId !== price?.activityId
      )
        throw new Error('Hot predecessor lost its actual original call')
    }
    return {
      basisActivityId: basis,
      routeId: routeIdentity,
      adoptedPrice: price,
      resetActivityId: reset,
      cache,
      hot,
      inputs,
    }
  })
}

/** Pure accepted head/reset and at most two real-owner exclusions, in the original view. */
function readReferenceBoundary(database: DatabaseSync, input: CaptureCallReferences) {
  const enrolled = enrollment(database)
  const tail = database
    .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
    .get()
  if (tail === undefined) throw new Error('Managed reference capture has no accepted activity')
  const basis = activityBasis(integer(tail.activityId))
  const last = database
    .prepare(
      'SELECT activityId FROM replacement_receipts WHERE activityId<=? ORDER BY activityId DESC LIMIT 1',
    )
    .get(basis)
  const reset = last === undefined ? enrolled : activityId(integer(last.activityId))
  if (last !== undefined && raw(database, reset).resultOf !== null)
    throw new Error('Actual receipt reset was reassigned to a call end')
  for (const id of input.excludedUnpulledStartActivityIds) {
    const rows = database
      .prepare(
        "SELECT endActivityId,endPullObserved,'foreground-request-start' AS expectedKind FROM foreground_requests" +
          " WHERE startActivityId=? UNION ALL SELECT endActivityId,endPullObserved,'maintenance-call-start' AS expectedKind" +
          ' FROM maintenance_calls WHERE startActivityId=?',
      )
      .all(id, id)
    const parent = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(id)?.kind
    if (rows.length === 0)
      throw new DomainCommandRejected('Excluded identity has no actual accepted call source')
    if (rows.length !== 1 || id > basis || parent !== rows[0]!.expectedKind)
      throw new Error('Excluded call source has a missing or contradictory actual activity kind')
    if (
      rows[0]!.endPullObserved === 1n ||
      (rows[0]!.endActivityId !== null && rows[0]!.endPullObserved !== 0n)
    )
      throw new DomainCommandRejected(
        'An ended observed/unknown historical call cannot be excluded as a live unpulled owner',
      )
  }
  return { basis, reset }
}

/** Pure cache-M selection. Actual R02 traces remain opaque uncertain references. */
function readCacheReference(
  database: DatabaseSync,
  input: CaptureCallReferences,
  routeIdentity: RouteId,
  basis: ActivityBasis,
): ActualCacheReference {
  const excluded = input.excludedUnpulledStartActivityIds
  const filter =
    excluded.length === 0
      ? ''
      : ` AND startActivityId NOT IN (${excluded.map(() => '?').join(',')})`
  const candidates = ['foreground_requests', 'maintenance_calls'].flatMap((table) => {
    const found = database
      .prepare(
        `SELECT startActivityId FROM ${table} WHERE routeId=? AND (endPullObserved IS NULL OR endPullObserved=1)` +
          ` AND startActivityId<=?${filter} ORDER BY startActivityId DESC LIMIT 1`,
      )
      .get(routeIdentity, basis, ...excluded)
    return found === undefined ? [] : [activityId(integer(found.startActivityId))]
  })
  const selected = candidates.length === 0 ? null : Math.max(...candidates)
  const pointer = database
    .prepare(
      "SELECT lastUnassociatedSettlementActivityId FROM call_accounting_counts WHERE routeId=? AND purpose='foreground'",
    )
    .get(routeIdentity)
  let cache: ActualCacheReference
  if (
    pointer !== undefined &&
    pointer.lastUnassociatedSettlementActivityId !== null &&
    (selected === null || integer(pointer.lastUnassociatedSettlementActivityId) > selected)
  ) {
    const id = integer(pointer.lastUnassociatedSettlementActivityId)
    const source = raw(database, id)
    const settlement = database
      .prepare('SELECT routeId,priceActivityId FROM foreground_settlements WHERE eventActivityId=?')
      .get(id)
    if (
      id > basis ||
      source.resultOf !== null ||
      settlement === undefined ||
      integer(settlement.routeId) !== routeIdentity ||
      settlement.priceActivityId !== null ||
      (source.eventType !== 'assistant/message' && source.eventType !== 'assistant/attempt')
    )
      throw new Error('Unassociated cache pointer lost its actual unknown-priced raw source')
    cache = { kind: 'unassociated', raw: rawReference(database, id), qualification: 'uncertain' }
  } else if (selected === null) cache = { kind: 'none' }
  else {
    cache = {
      kind: 'call',
      callStartActivityId: activityId(selected),
      qualification: 'uncertain',
    }
  }
  return cache
}

/** Pure independent normal-hot A selection, retaining the original price/reset segment. */
function readHotReference(
  database: DatabaseSync,
  input: CaptureCallReferences,
  routeIdentity: RouteId,
  basis: ActivityBasis,
  reset: ActivityId,
  price: PriceRule | null,
): ActualHotReference {
  let hot: ActualHotReference = { kind: 'no-prior' }
  if (
    price !== null &&
    price.fixedCost === input.price.fixedCost &&
    (price.tokenCorrection ?? 1) === (input.price.tokenCorrection ?? 1) &&
    canonicalJson(price.tiers) === canonicalJson(input.price.tiers)
  ) {
    const prior = database
      .prepare(
        'SELECT eventActivityId,priceActivityId FROM foreground_settlements WHERE routeId=? AND hasBillingEvidence=1' +
          ' AND eventActivityId<=? ORDER BY eventActivityId DESC LIMIT 1',
      )
      .get(routeIdentity, basis)
    if (prior !== undefined && integer(prior.eventActivityId) > Math.max(reset, price.activityId)) {
      const event = raw(database, integer(prior.eventActivityId))
      if (event.eventType !== 'assistant/message' && event.eventType !== 'assistant/attempt')
        throw new Error('Hot predecessor is not an actual assistant settlement')
      if (prior.priceActivityId === null) {
        if (event.resultOf !== null)
          throw new Error('Linked hot predecessor lost its promised original price')
        hot = { kind: 'unknown', settlement: rawReference(database, event.activityId) }
      } else if (integer(prior.priceActivityId) === price.activityId) {
        if (event.resultOf === null) throw new Error('Priced hot predecessor has no actual start')
        const local = database
          .prepare(
            'SELECT measurement.inputTokens,activity.kind FROM local_measurements AS measurement ' +
              "LEFT JOIN activities AS activity ON activity.activityId=measurement.activityId WHERE measurement.kind='call'" +
              ' AND measurement.dependsOnActivityId=?',
          )
          .get(event.activityId)
        if (local !== undefined && local.kind !== 'local-measurement')
          throw new Error('Hot input reading lost its actual measurement')
        const boundaries = database
          .prepare(
            'SELECT inputTokens FROM foreground_tier_boundaries WHERE crossingSettlementActivityId=? ORDER BY tierOrdinal',
          )
          .all(event.activityId)
        let length = local === undefined ? null : integer(local.inputTokens)
        for (const boundary of boundaries) {
          const value = integer(boundary.inputTokens)
          if (length !== null && value !== length)
            throw new Error('Hot input has conflicting actual boundary/measurement lengths')
          length = value
        }
        hot = {
          kind: 'call',
          callStartActivityId: event.resultOf,
          settlement: rawReference(database, event.activityId),
          inputTokens: length,
        }
      }
    }
  }
  return hot
}

/** Pure explicit cold replay read. Only the needed replay column is materialized; assembled
 * responses, outcomes, audits and retained tools remain cold for their own consumers. */
export function readMaintenanceReplays(
  database: DatabaseSync,
  original: ReadMaintenanceReplays,
): readonly MaintenanceReplay[] {
  const input = prepareMaintenanceReplays(original)
  return transaction(database, false, () => {
    enrollment(database)
    return input.endActivityIds.map((end) => {
      const row = database
        .prepare(
          'SELECT response.replayMessageJson,call.startActivityId,activity.kind,activity.resultOfActivityId' +
            ` FROM maintenance_responses AS response
        LEFT JOIN maintenance_calls AS call ON call.endActivityId=response.endActivityId ` +
            'LEFT JOIN activities AS activity ON activity.activityId=response.endActivityId WHERE response.endActivityId=?',
        )
        .get(end)
      if (row === undefined)
        throw new DomainCommandRejected('Requested maintenance response does not exist')
      if (
        row.kind !== 'maintenance-call-end' ||
        integer(row.startActivityId) !== integer(row.resultOfActivityId)
      )
        throw new Error('Maintenance replay lost its actual source')
      const replay = row.replayMessageJson === null ? null : json(row.replayMessageJson)
      if (row.replayMessageJson !== null && replay === null)
        throw new Error('Actual replay column encodes missing material as a response')
      return { endActivityId: end, replayMessage: replay }
    })
  })
}
