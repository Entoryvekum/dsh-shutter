import { validRecordedChoice } from '../../maintenance/block.js'
import { readDistillation } from '../maintenance/distillation.js'
import { correctedTokens, localBillQuantities } from '../../economics/token-correction.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { EconomicAmount } from '../../economics/amount.js'
import { knownAmount, unknownAmount } from '../../economics/amount.js'
import { priceTierQuantities } from '../../economics/prices.js'
import { readCallRequestControlOverrides } from '../../call/request-controls.js'
import { readCallAccountingSource } from '../accounting/call-accounting-source.js'
import { prepareMaintenanceEnd } from '../accounting/call-ends.js'
import { prepareLocalCallEntry, prepareProviderCallEntry } from '../accounting/call-entries.js'
import { validateCallCacheInput } from '../accounting/call-starts.js'
import { canonicalJson, canonicalJsonHash } from '../core/canonical-json.js'
import { readDecisionTaskReference } from './decision-task-reads.js'
import type { DecisionTaskReference } from './decision-task-reads.js'
import {
  readDecisionContextSource,
  validateDecisionCallEnd,
} from '../maintenance/decision-sources.js'
import { originalCallPrice } from '../accounting/prices.js'
import { selectPriceTier } from '../accounting/price-rule.js'
import { readForegroundCallBaseline } from '../accounting/quality-period.js'
import {
  readSettlementSource,
  SETTLEMENT_FIELDS,
  SETTLEMENT_JOINS,
} from '../accounting/waiting-read-sources.js'
import { prepareSummaryCompletion } from '../maintenance/summary.js'
import { readSummaryTaskReference } from './summary-task-reads.js'
import type { SummaryTaskReference } from './summary-task-reads.js'
import { readBlockSample, readRawReferenceRow } from './reads.js'
import { readMaintenanceRawPart, readMaintenanceTaskSource } from '../maintenance/task-sources.js'
import {
  DomainCommandRejected,
  amount,
  integer,
  nullableText,
  safeInteger,
  text,
  transaction,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, routeId } from '../primitives.js'
import type {
  AcceptLocalCallEntry,
  CallCacheInput,
  CallInputSourcePart,
  MaintenanceResponse,
} from '../accounting/call-types.js'
import type {
  CompleteSummary,
  DecisionChoice,
  SummaryValidationStatus,
} from '../maintenance/maintenance-types.js'
import type { PayloadValue, RawRef } from '../core/source-types.js'
import type { RouteIdentity } from '../accounting/economic-model.js'
import type {
  ActivityBasis,
  ActivityId,
  BlockNumber,
  CallPurpose,
  EconomicStatus,
  JsonValue,
  RouteId,
} from '../primitives.js'
import type {
  CacheAlternative,
  PriceRule,
  ProviderQuantities,
} from '../accounting/economic-model.js'

export type CallDetailSelection =
  | { readonly kind: 'call'; readonly startActivityId: ActivityId }
  | { readonly kind: 'summary-task'; readonly taskStartActivityId: ActivityId }
  | { readonly kind: 'decision-task'; readonly taskStartActivityId: ActivityId }
export interface LocalCallReading extends Omit<AcceptLocalCallEntry, 'dependsOnActivityId'> {
  readonly activityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly priceActivityId: ActivityId
  readonly tierOrdinal: number | null
}
export interface ProviderCallReading {
  readonly activityId: ActivityId
  readonly priceActivityId: ActivityId
  readonly tierOrdinal: number | null
  readonly quantities: ProviderQuantities | null
}
export interface CallValidationDetail {
  readonly activityId: ActivityId
  readonly diagnostic: JsonValue
  readonly targets: readonly {
    readonly blockNumber: ReturnType<typeof blockNumber>
    readonly status: SummaryValidationStatus
    readonly reason: JsonValue | null
  }[]
}
export interface CallDetail {
  readonly startActivityId: ActivityId
  readonly basisActivityId: ActivityBasis
  readonly purpose: CallPurpose
  readonly taskStartActivityId: ActivityId | null
  readonly route: RouteIdentity & { readonly routeId: RouteId }
  readonly originalPrice: PriceRule
  /** Necessary stored slots only; the encoder owns full input reconstruction. */
  readonly generationOptions: JsonValue
  readonly inputOverridePayloadId: string | null
  readonly baseCallStartActivityId: ActivityId | null
  readonly parts: readonly CallInputSourcePart[]
  readonly cacheInput: CallCacheInput
  readonly end: {
    readonly activityId: ActivityId
    readonly kind: 'committed' | 'abandoned' | 'complete' | 'error' | 'cancelled'
    readonly pullObserved: boolean | null
    readonly raw: RawRef | null
  } | null
  readonly local: LocalCallReading | null
  readonly provider: ProviderCallReading | null
  readonly localBill: EconomicAmount
  readonly providerBill: EconomicAmount
  /** Actual pending rows, not inferred running/completion stages. */
  readonly pendingCalculations: readonly ('local' | 'provider')[]
  readonly response: MaintenanceResponse | null
  /** Only missing foreground outcome material; raw remains a public DSH source reference. */
  readonly terminal: PayloadValue | null
  readonly validations: readonly CallValidationDetail[]
}
export type TaskDetailReference =
  | { readonly kind: 'summary'; readonly source: SummaryTaskReference }
  | { readonly kind: 'decision'; readonly source: DecisionTaskReference }
export interface StoredDecisionAmount {
  readonly status: EconomicStatus
  readonly amount: number | null
}
export interface DecisionCacheEvidenceDetail {
  readonly routeId: RouteId
  readonly priceActivityId: ActivityId | null
  readonly postTierOrdinal: number | null
  readonly referenceStatus: 'none' | 'observed' | 'uncertain'
  readonly referenceInputHash: string | null
  readonly sharedPrefixTokens: number | null
  readonly rewritePosition: number
  readonly rebuildTokens: number | null
  readonly intersectionStatus: 'none' | 'known' | 'unknown'
  readonly alternatives: readonly CacheAlternative[]
}
export interface DecisionTierTermDetail {
  readonly tierOrdinal: number
  readonly boundarySettlementActivityId: ActivityId | null
  readonly previewMeasurementActivityId: ActivityId | null
  /** Retained source endpoint; fork need not retain an activity at this cut. */
  readonly supportStartActivityId: ActivityBasis
  readonly priorEvidenceCalls: number
  readonly inputTokens: number
  readonly normalMissTokens: number | null
  readonly hotReferenceInputHash: string | null
  readonly outputMeasurementActivityId: ActivityId | null
  readonly termStatus: EconomicStatus | 'unsupported-prefix'
}
export interface DecisionUncachedTargetDetail {
  readonly blockNumber: BlockNumber
  readonly classification: 'uncached' | 'cached' | 'excluded-boundary' | 'unknown'
  readonly rangeStart: number
  readonly rangeEnd: number
}
export interface AcceptedDecisionDetails {
  readonly activityId: ActivityId
  readonly decisionKey: string
  readonly force: boolean
  readonly modelRule: string
  readonly choices: readonly DecisionChoice[]
  readonly amounts: Readonly<
    Record<'Hkv' | 'Hquality' | 'J' | 'Bnow' | 'Kcache', StoredDecisionAmount>
  >
  readonly plan: null | {
    readonly activityId: ActivityId
    readonly dependsOnActivityId: ActivityId
    readonly basisActivityId: ActivityBasis
    readonly inputTokens: number
  }
  readonly authorizedBlockNumbers: readonly BlockNumber[]
  readonly cacheEvidence: readonly DecisionCacheEvidenceDetail[]
  readonly tierTerms: readonly DecisionTierTermDetail[]
  readonly uncachedTargets: readonly DecisionUncachedTargetDetail[]
  readonly receipts: readonly { readonly blockNumber: BlockNumber; readonly raw: RawRef }[]
}
export interface CallDetails {
  readonly basisActivityId: ActivityBasis
  readonly task: TaskDetailReference | null
  readonly calls: readonly CallDetail[]
  readonly summaryResults: CompleteSummary['results']
  readonly decision: AcceptedDecisionDetails | null
}
const prefixColumns = ['foreground', 'summary', 'decision'].flatMap((purpose) =>
  ['UncachedInput', 'CacheRead', 'CacheWrite', 'Output'].map((quantity) => purpose + quantity),
)

/** Pure detached addressed selection; there is no all-calls or global activity history mode. */
export function prepareCallDetailSelection(original: CallDetailSelection): CallDetailSelection {
  const input = JSON.parse(canonicalJson(original)) as CallDetailSelection
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new TypeError('Call details require an addressed selection')
  const keys = Object.keys(input).sort().join(',')
  if (input.kind === 'call' && keys === 'kind,startActivityId') activityId(input.startActivityId)
  else if (
    (input.kind === 'summary-task' || input.kind === 'decision-task') &&
    keys === 'kind,taskStartActivityId'
  )
    activityId(input.taskStartActivityId)
  else throw new TypeError('Call details require one exact call/task selection')
  return input
}
/** All helpers below are pure reads/validation inside one caller-owned consistent transaction. */
function json(value: SQLOutputValue | undefined): JsonValue {
  const encoded = text(value)
  const parsed = JSON.parse(encoded) as JsonValue
  if (canonicalJson(parsed) !== encoded)
    throw new Error('Selected call material has corrupt canonical JSON')
  return parsed
}
function optionalJson(value: SQLOutputValue | undefined): JsonValue | null {
  if (value === null) return null
  const result = json(value)
  if (result === null)
    throw new Error('Selected optional column encodes absent material as a response')
  return result
}
function payload(database: DatabaseSync, id: string): PayloadValue {
  if (!/^[0-9a-f]{64}$/.test(id))
    throw new Error('Selected content has a damaged canonical address')
  const row = database.prepare('SELECT payloadJson FROM request_payloads WHERE payloadId=?').get(id)
  if (row === undefined) throw new Error('Selected call/task lost its promised cold content')
  const value = json(row.payloadJson)
  if (canonicalJsonHash(value).hash !== id)
    throw new Error('Selected cold content contradicts its canonical address')
  return { payloadId: id, value }
}
function promised<T>(read: () => T): T {
  try {
    return read()
  } catch (cause: unknown) {
    if (cause instanceof DomainCommandRejected)
      throw new Error('Selected detail lost its promised original source', { cause })
    throw cause
  }
}
function cache(database: DatabaseSync, start: ActivityId): CallCacheInput {
  const row = database
    .prepare(
      'SELECT referenceStatus,referenceInputHash,sharedPrefixTokens,estimationRule FROM call_cache_inputs WHERE callStartActivityId=?',
    )
    .get(start)
  if (row === undefined) throw new Error('Selected call lost its promised fixed cache evidence')
  const result = {
    referenceStatus: text(row.referenceStatus),
    referenceInputHash: nullableText(row.referenceInputHash),
    sharedPrefixTokens: row.sharedPrefixTokens === null ? null : integer(row.sharedPrefixTokens),
    estimationRule: text(row.estimationRule),
  } as CallCacheInput
  validateCallCacheInput(result)
  return result
}
function parts(
  database: DatabaseSync,
  start: ActivityId,
  task: ActivityId,
  basis: ActivityBasis,
): readonly CallInputSourcePart[] {
  const taskSource = promised(() => readMaintenanceTaskSource(database, task))
  if (taskSource.basisActivityId !== basis)
    throw new Error('Selected input changed its original task basis')
  return database
    .prepare(
      'SELECT ordinal,sourceEventActivityId,payloadId,responseEndActivityId FROM maintenance_input_parts' +
        ' WHERE callStartActivityId=? ORDER BY ordinal',
    )
    .all(start)
    .map((part, index) => {
      if (
        integer(part.ordinal) !== index ||
        [part.sourceEventActivityId, part.payloadId, part.responseEndActivityId].filter(
          (value) => value !== null,
        ).length !== 1
      )
        throw new Error('Selected call input parts lost their exact source order')
      if (part.sourceEventActivityId !== null) {
        return {
          raw: promised(() =>
            readMaintenanceRawPart(
              database,
              activityId(integer(part.sourceEventActivityId)),
              taskSource,
            ),
          ),
        }
      }
      if (part.payloadId !== null) {
        const id = text(part.payloadId)
        if (
          database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(id) === undefined
        )
          throw new Error('Selected input lost its promised local content address')
        return { payloadId: id }
      }
      const end = activityId(integer(part.responseEndActivityId))
      const source = database
        .prepare(
          `SELECT call.taskStartActivityId,call.startActivityId,actual.kind,actual.resultOfActivityId,` +
            `response.replayMessageJson IS NOT NULL AS hasReplay
      FROM maintenance_calls AS call LEFT JOIN activities AS actual` +
            ` ON actual.activityId=call.endActivityId LEFT JOIN maintenance_responses AS response` +
            ` ON response.endActivityId=call.endActivityId WHERE call.endActivityId=?`,
        )
        .get(end)
      if (
        end >= start ||
        source === undefined ||
        integer(source.taskStartActivityId) !== task ||
        source.kind !== 'maintenance-call-end' ||
        source.resultOfActivityId !== source.startActivityId ||
        source.hasReplay !== 1n
      )
        throw new Error('Selected input lost its earlier same-task replay reference')
      return { replayEndActivityId: end }
    })
}
function prefix(
  database: DatabaseSync,
  calculator: 'local' | 'provider',
  entry: ActivityId,
  route: RouteId,
  complete: boolean,
): void {
  const row = database
    .prepare(
      `SELECT routeId,${prefixColumns.join(',')} FROM ${calculator}_prefixes WHERE entryActivityId=?`,
    )
    .get(entry)
  if (!complete) {
    if (row !== undefined)
      throw new Error('Partial selected measurement has an invented effective prefix')
    return
  }
  if (row === undefined || integer(row.routeId) !== route)
    throw new Error('Complete selected measurement lost its original prefix')
  for (const column of prefixColumns) integer(row[column])
}
function localReading(
  database: DatabaseSync,
  end: ActivityId,
  basis: ActivityBasis,
  price: PriceRule,
  comparison: CallCacheInput,
  pulled: boolean | null,
): { reading: LocalCallReading | null; bill: EconomicAmount } {
  const row = database
    .prepare(
      `SELECT measurement.*,actual.kind AS activityKind,actual.resultOfActivityId` +
        ` FROM local_measurements AS measurement
    LEFT JOIN activities AS actual ON actual.activityId=measurement.activityId` +
        ` WHERE measurement.kind='call' AND measurement.dependsOnActivityId=?`,
    )
    .get(end)
  if (row === undefined)
    return { reading: null, bill: pulled === false ? knownAmount(0) : unknownAmount(0) }
  const id = activityId(integer(row.activityId))
  const tier = row.tierOrdinal === null ? null : integer(row.tierOrdinal)
  const nullable = (value: SQLOutputValue | undefined) => (value === null ? null : integer(value))
  const input = prepareLocalCallEntry({
    dependsOnActivityId: end,
    inputTokens: integer(row.inputTokens),
    reasoningTokens: nullable(row.reasoningTokens),
    visibleOutputTokens: nullable(row.visibleOutputTokens),
    cacheRead: nullable(row.cacheRead),
    cacheWrite: nullable(row.cacheWrite),
  })
  if (
    id <= end ||
    row.activityKind !== 'local-measurement' ||
    row.resultOfActivityId !== null ||
    integer(row.basisActivityId) !== basis ||
    row.controlOverridesJson !== null ||
    row.foregroundHistoryMeasurementActivityId !== null ||
    row.baselineMeasurementActivityId !== null ||
    row.decisionTaskStartActivityId !== null ||
    integer(row.priceActivityId) !== price.activityId ||
    pulled === false ||
    (pulled === null
      ? tier !== null
      : tier !==
        selectPriceTier(price, correctedTokens(input.inputTokens, price.tokenCorrection))
          .tierOrdinal)
  )
    throw new Error('Selected local measurement contradicts its actual end/original input')
  validateCallCacheInput(comparison, input.inputTokens)
  const cacheMiss = input.cacheRead === null ? null : input.inputTokens - input.cacheRead
  if (input.cacheRead !== comparison.sharedPrefixTokens || input.cacheWrite !== cacheMiss)
    throw new Error('Selected local measurement lost its frozen ideal-prefix evidence')
  const complete =
    tier !== null &&
    input.cacheRead !== null &&
    input.reasoningTokens !== null &&
    input.visibleOutputTokens !== null
  prefix(database, 'local', id, price.routeId, complete)
  const { dependsOnActivityId: _, ...values } = input
  return {
    reading: {
      ...values,
      activityId: id,
      basisActivityId: basis,
      priceActivityId: price.activityId,
      tierOrdinal: tier,
    },
    bill: !complete
      ? unknownAmount(0)
      : knownAmount(
          priceTierQuantities(
            price.tiers[tier]!,
            localBillQuantities(
              input.inputTokens,
              input.cacheRead!,
              safeInteger(BigInt(input.reasoningTokens!) + BigInt(input.visibleOutputTokens!)),
              price.tokenCorrection,
            ),
          ),
        ),
  }
}
function providerReading(
  database: DatabaseSync,
  end: ActivityId,
  price: PriceRule,
  pulled: boolean | null,
): { reading: ProviderCallReading | null; bill: EconomicAmount } {
  const row = database
    .prepare(
      `SELECT measurement.*,actual.kind AS activityKind,actual.resultOfActivityId FROM provider_measurements AS measurement
    LEFT JOIN activities AS actual ON actual.activityId=measurement.activityId WHERE measurement.dependsOnActivityId=?`,
    )
    .get(end)
  if (row === undefined)
    return { reading: null, bill: pulled === false ? knownAmount(0) : unknownAmount(0) }
  const id = activityId(integer(row.activityId))
  const fields = [row.uncachedInput, row.cacheRead, row.cacheWrite, row.output]
  if (fields.some((value) => value === null) && !fields.every((value) => value === null))
    throw new Error('Selected provider evidence has a corrupt partial four-component shape')
  const input = prepareProviderCallEntry({
    dependsOnActivityId: end,
    quantities:
      fields[0] === null
        ? null
        : {
            uncachedInput: integer(row.uncachedInput),
            cacheRead: integer(row.cacheRead),
            cacheWrite: integer(row.cacheWrite),
            output: integer(row.output),
          },
  })
  const tier = row.tierOrdinal === null ? null : integer(row.tierOrdinal)
  const value = input.quantities
  const expected =
    value === null
      ? null
      : selectPriceTier(
          price,
          safeInteger(
            BigInt(value.uncachedInput) + BigInt(value.cacheRead) + BigInt(value.cacheWrite),
          ),
        ).tierOrdinal
  if (
    id <= end ||
    row.activityKind !== 'provider-measurement' ||
    row.resultOfActivityId !== null ||
    integer(row.priceActivityId) !== price.activityId ||
    tier !== expected ||
    pulled === false
  )
    throw new Error('Selected provider measurement contradicts its actual original-price source')
  prefix(database, 'provider', id, price.routeId, value !== null)
  return {
    reading: {
      activityId: id,
      priceActivityId: price.activityId,
      tierOrdinal: tier,
      quantities: value,
    },
    bill:
      value === null
        ? unknownAmount(0)
        : knownAmount(priceTierQuantities(price.tiers[tier!]!, value)),
  }
}
function validations(
  database: DatabaseSync,
  end: ActivityId,
  task: ActivityId,
): readonly CallValidationDetail[] {
  return database
    .prepare(
      `SELECT validation.activityId,validation.diagnosticJson,actual.kind,actual.resultOfActivityId` +
        ` FROM summary_validations AS validation
    LEFT JOIN activities AS actual ON actual.activityId=validation.activityId` +
        ` WHERE validation.callEndActivityId=? ORDER BY validation.activityId`,
    )
    .all(end)
    .map((row) => {
      if (row.kind !== 'summary-validation' || row.resultOfActivityId !== null)
        throw new Error('Selected validation lost its actual activity')
      const id = activityId(integer(row.activityId))
      if (id <= end) throw new Error('Selected validation precedes its actual response')
      const targets = database
        .prepare(
          `SELECT checked.blockNumber,checked.status,checked.reasonJson,target.blockNumber AS fixedNumber` +
            ` FROM summary_validation_targets AS checked
      LEFT JOIN summary_targets AS target ON target.batchStartActivityId=?` +
            ` AND target.blockNumber=checked.blockNumber WHERE checked.validationActivityId=? ORDER BY checked.blockNumber`,
        )
        .all(task, id)
        .map((target) => {
          if (
            target.fixedNumber === null ||
            !['accepted', 'partial', 'rejected', 'retry-batch'].includes(text(target.status))
          )
            throw new Error('Selected validation escaped its fixed summary targets')
          return {
            blockNumber: blockNumber(integer(target.blockNumber)),
            status: text(target.status) as SummaryValidationStatus,
            reason: optionalJson(target.reasonJson),
          }
        })
      return { activityId: id, diagnostic: json(row.diagnosticJson), targets }
    })
}

function readCall(database: DatabaseSync, start: ActivityId): CallDetail {
  const sources = readCallStart(database, start)
  const { foreground, maintenance, row, endId, task } = sources
  const { price, basis, purpose, pulled, actualRaw, comparison } = readCallOriginalSource(
    database,
    start,
    sources,
  )
  if (basis >= start || integer(row.routeId) !== price.routeId)
    throw new Error('Selected call changed its original route/input source')
  const registered = database
    .prepare('SELECT provider,model FROM routes WHERE routeId=?')
    .get(price.routeId)
  const counts = database
    .prepare('SELECT calls FROM call_accounting_counts WHERE routeId=? AND purpose=?')
    .get(price.routeId, purpose)
  if (registered === undefined || counts === undefined || integer(counts.calls) < 1)
    throw new Error('Selected call lost its registered route/accounting responsibility')
  if (text(registered.provider).length === 0 || text(registered.model).length === 0)
    throw new Error('Selected call has an empty actual route')
  const { generationOptions, override, base } = readCallInputAddresses(database, start, sources)
  const pending = database
    .prepare(
      'SELECT calculator FROM pending_call_calculations WHERE callStartActivityId=? ORDER BY calculator',
    )
    .all(start)
    .map((value) => {
      if (value.calculator !== 'local' && value.calculator !== 'provider')
        throw new Error('Selected call has an invalid calculator obligation')
      return value.calculator
    })
  const local =
    endId === null
      ? { reading: null, bill: unknownAmount(0) }
      : localReading(database, endId, basis, price, comparison, pulled)
  const provider =
    endId === null
      ? { reading: null, bill: unknownAmount(0) }
      : providerReading(database, endId, price, pulled)
  if (
    ((endId === null || pulled === false) && pending.length !== 0) ||
    (local.reading !== null && pending.includes('local')) ||
    (provider.reading !== null && pending.includes('provider')) ||
    (endId !== null &&
      pulled !== false &&
      provider.reading === null &&
      !pending.includes('provider'))
  )
    throw new Error('Selected call entry/end contradicts its real calculator obligations')
  const response =
    endId !== null && maintenance !== undefined
      ? readMaintenanceCallResponse(database, start, endId, row.endKind, pulled)
      : null
  return {
    startActivityId: start,
    basisActivityId: basis,
    purpose,
    taskStartActivityId: task,
    route: {
      routeId: routeId(price.routeId),
      provider: text(registered.provider),
      model: text(registered.model),
    },
    originalPrice: price,
    generationOptions,
    inputOverridePayloadId: override,
    baseCallStartActivityId: base,
    parts: task === null ? [] : parts(database, start, task, basis),
    cacheInput: comparison,
    end:
      endId === null
        ? null
        : {
            activityId: endId,
            kind: row.endKind as NonNullable<CallDetail['end']>['kind'],
            pullObserved: pulled,
            raw: actualRaw,
          },
    local: local.reading,
    provider: provider.reading,
    localBill: local.bill,
    providerBill: provider.bill,
    pendingCalculations: pending,
    response,
    terminal:
      foreground?.endPayloadId === null || foreground === undefined
        ? null
        : payload(database, text(foreground.endPayloadId)),
    validations: endId !== null && purpose === 'summary' ? validations(database, endId, task!) : [],
  }
}

/** Selected actual start rows and their immutable address scalars; no body graph expansion. */
function readCallStart(database: DatabaseSync, start: ActivityId) {
  const foreground = database
    .prepare(
      'SELECT routeId,inputBasisActivityId,generationOptionsJson,inputOverridePayloadId,endActivityId,endKind,' +
        'endPullObserved,endPayloadId FROM foreground_requests WHERE startActivityId=?',
    )
    .get(start)
  const maintenance = database
    .prepare(
      'SELECT routeId,taskStartActivityId,generationOptionsJson,baseCallStartActivityId,endActivityId,endKind,' +
        'endPullObserved FROM maintenance_calls WHERE startActivityId=?',
    )
    .get(start)
  if (foreground === undefined && maintenance === undefined)
    throw new DomainCommandRejected('Requested actual call does not exist')
  const row = (foreground ?? maintenance)!
  const parent = database.prepare('SELECT kind FROM activities WHERE activityId=?').get(start)
  if (
    (foreground !== undefined && maintenance !== undefined) ||
    parent?.kind !==
      (foreground === undefined ? 'maintenance-call-start' : 'foreground-request-start')
  )
    throw new Error('Selected call has no unique actual start')
  const endId = row.endActivityId === null ? null : activityId(integer(row.endActivityId))
  const task =
    foreground !== undefined ? null : activityId(integer(maintenance!.taskStartActivityId))
  return { foreground, maintenance, row, endId, task }
}

/** Closed calls use their sole linked end source; open calls prove their own original input/price. */
function readCallOriginalSource(
  database: DatabaseSync,
  start: ActivityId,
  selected: ReturnType<typeof readCallStart>,
) {
  const { foreground, row, endId, task } = selected
  let price: PriceRule
  let basis: ActivityBasis
  let purpose: CallPurpose
  let pulled: boolean | null = null
  let actualRaw: RawRef | null = null
  let comparison: CallCacheInput
  if (endId !== null) {
    const source = readCallAccountingSource(database, endId)
    if (source.kind !== 'linked' || source.startActivityId !== start)
      throw new Error('Selected call lost its unique real end source')
    price = source.originalPrice
    basis = source.basisActivityId
    purpose = source.purpose
    pulled = source.pullObserved
    actualRaw = source.raw
    comparison = source.cacheInput
  } else {
    if (
      row.endKind !== null ||
      row.endPullObserved !== null ||
      (foreground !== undefined && foreground.endPayloadId !== null)
    )
      throw new Error('Selected open call has invented terminal material')
    price = originalCallPrice(database, start)
    comparison = cache(database, start)
    if (foreground !== undefined) {
      basis = activityBasis(integer(foreground.inputBasisActivityId))
      purpose = 'foreground'
      readForegroundCallBaseline(database, start)
    } else {
      const kind = database
        .prepare('SELECT kind FROM activities WHERE activityId=?')
        .get(task!)?.kind
      const source =
        kind === 'summary-batch-start'
          ? database
              .prepare('SELECT basisActivityId FROM summary_batches WHERE startActivityId=?')
              .get(task!)
          : kind === 'decision-task-start'
            ? database
                .prepare(
                  'SELECT context.basisActivityId FROM decision_tasks AS task LEFT JOIN local_measurements AS context' +
                    " ON context.activityId=task.contextMeasurementActivityId AND context.kind='context'" +
                    ' WHERE task.startActivityId=?',
                )
                .get(task!)
            : undefined
      if (source === undefined || task! >= start)
        throw new Error('Selected open maintenance call lost its real fixed task')
      basis = activityBasis(integer(source.basisActivityId))
      purpose = kind === 'summary-batch-start' ? 'summary' : 'decision'
    }
  }
  return { price, basis, purpose, pulled, actualRaw, comparison }
}

/** Selected input slots are checked here; parts and response bodies remain at their original read sites. */
function readCallInputAddresses(
  database: DatabaseSync,
  start: ActivityId,
  selected: ReturnType<typeof readCallStart>,
) {
  const { foreground, maintenance, row, task } = selected
  const generationOptions = json(row.generationOptionsJson)
  readCallRequestControlOverrides(
    foreground === undefined
      ? { kind: 'maintenance', generationOptions }
      : { kind: 'foreground', generationOptions, inputOverride: null },
  )
  const override =
    foreground?.inputOverridePayloadId === null || foreground === undefined
      ? null
      : text(foreground.inputOverridePayloadId)
  if (
    override !== null &&
    database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(override) === undefined
  )
    throw new Error('Selected foreground input lost its promised difference address')
  const base =
    maintenance?.baseCallStartActivityId === null || maintenance === undefined
      ? null
      : activityId(integer(maintenance.baseCallStartActivityId))
  if (base !== null) {
    const source = database
      .prepare(
        'SELECT call.taskStartActivityId,actual.kind FROM maintenance_calls AS call LEFT JOIN activities AS actual' +
          ' ON actual.activityId=call.startActivityId WHERE call.startActivityId=?',
      )
      .get(base)
    if (
      base >= start ||
      source === undefined ||
      source.kind !== 'maintenance-call-start' ||
      integer(source.taskStartActivityId) !== task
    )
      throw new Error('Selected call base is not an earlier same-task input')
  }
  return { generationOptions, override, base }
}

/** Decode only this selected maintenance response through the sole end codec. */
function readMaintenanceCallResponse(
  database: DatabaseSync,
  start: ActivityId,
  endId: ActivityId,
  endKind: SQLOutputValue | undefined,
  pulled: boolean | null,
): MaintenanceResponse {
  const saved = database
    .prepare(
      'SELECT streamOutcomeJson,assembledResponseJson,replayMessageJson,retainedToolCallsJson' +
        ' FROM maintenance_responses WHERE endActivityId=?',
    )
    .get(endId)
  if (saved === undefined) throw new Error('Selected maintenance end lost its actual response')
  return prepareMaintenanceEnd({
    startActivityId: start,
    endKind: endKind as 'complete' | 'error' | 'cancelled',
    pullObserved: pulled,
    response: {
      streamOutcome: json(saved.streamOutcomeJson) as MaintenanceResponse['streamOutcome'],
      assembledResponse: optionalJson(saved.assembledResponseJson),
      replayMessage: optionalJson(saved.replayMessageJson),
      retainedToolCalls: optionalJson(saved.retainedToolCallsJson),
    },
  }).response
}

type Row = Record<string, SQLOutputValue>
const economicStatuses: readonly EconomicStatus[] = [
  'known',
  'approximate',
  'unknown',
  'not-applicable',
  'omitted-positive',
]
function digest(value: SQLOutputValue | undefined): string {
  const result = text(value)
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(result) ||
    Buffer.from(result, 'base64url').toString('base64url') !== result
  )
    throw new Error('Selected decision has an invalid complete encoding identity')
  return result
}
const nullableCount = (value: SQLOutputValue | undefined) =>
  value === null ? null : integer(value)
const nullableActivity = (value: SQLOutputValue | undefined) =>
  value === null ? null : activityId(integer(value))
const nullableDigest = (value: SQLOutputValue | undefined) =>
  value === null ? null : digest(value)
function storedAmount(row: Row, statusColumn: string, valueColumn: string): StoredDecisionAmount {
  const status = text(row[statusColumn]) as EconomicStatus
  const value = row[valueColumn]
  if (
    !economicStatuses.includes(status) ||
    (status === 'known' || status === 'approximate') !== (value !== null)
  )
    throw new Error('Selected decision lost its original complete amount/status')
  const result = value === null ? null : amount(value)
  if (valueColumn === 'Kcache' && result !== null && result < 0)
    throw new Error('Selected decision has a negative original setup cost')
  return { status, amount: result }
}

/** Pure stored vector decoding. Anonymous comparison identities are the adopted evidence,
 * not live call addresses: a fork may discard unadopted references without changing this row. */
function cacheEvidence(
  database: DatabaseSync,
  d: ActivityId,
  inputTokens: number,
): readonly DecisionCacheEvidenceDetail[] {
  return database
    .prepare(
      `SELECT evidence.*,route.routeId AS actualRouteId,price.routeId AS priceRoute,actual.kind AS priceKind,` +
        `tier.tierOrdinal AS actualTier
    FROM decision_cache_evidence AS evidence LEFT JOIN routes AS route ON route.routeId=evidence.routeId
    LEFT JOIN price_adoptions AS price ON price.activityId=evidence.priceActivityId` +
        ` LEFT JOIN activities AS actual ON actual.activityId=price.activityId
    LEFT JOIN price_tiers AS tier ON tier.priceActivityId=evidence.priceActivityId` +
        ` AND tier.tierOrdinal=evidence.postTierOrdinal
    WHERE evidence.decisionActivityId=? ORDER BY evidence.routeId`,
    )
    .all(d)
    .map((row) => {
      const price = nullableActivity(row.priceActivityId)
      const tier = nullableCount(row.postTierOrdinal)
      const status = text(row.referenceStatus)
      if (
        row.actualRouteId === null ||
        (price !== null &&
          (price >= d || row.priceKind !== 'price-adoption' || row.priceRoute !== row.routeId)) ||
        (tier !== null && (price === null || row.actualTier === null)) ||
        !['none', 'observed', 'uncertain'].includes(status)
      )
        throw new Error('Selected cache vector lost its original route/price/tier source')
      const hash = nullableDigest(row.referenceInputHash)
      const c = nullableCount(row.sharedPrefixTokens)
      const alternatives =
        status === 'uncertain'
          ? (json(row.referenceAlternativesJson) as unknown as CacheAlternative[])
          : [
              {
                qualification: status === 'none' ? ('none' as const) : ('observed' as const),
                referenceInputHash: hash,
                sharedPrefixTokens: c,
              },
            ]
      if (
        !Array.isArray(alternatives) ||
        (status === 'uncertain' ? alternatives.length < 2 : row.referenceAlternativesJson !== null)
      )
        throw new Error('Selected cache vector lost its ordered alternative evidence')
      for (const [index, alternative] of alternatives.entries()) {
        if (
          alternative === null ||
          typeof alternative !== 'object' ||
          Array.isArray(alternative) ||
          Object.keys(alternative).sort().join(',') !==
            'qualification,referenceInputHash,sharedPrefixTokens' ||
          (index === 0
            ? !['none', 'observed'].includes(alternative.qualification)
            : alternative.qualification !== 'uncertain')
        )
          throw new Error('Selected cache alternative has an invalid qualification/order')
        if (alternative.qualification === 'none') {
          if (alternative.referenceInputHash !== null || alternative.sharedPrefixTokens !== 0)
            throw new Error('Selected no-reference alternative lost its proved zero')
        } else if (alternative.sharedPrefixTokens === null) {
          if (alternative.qualification === 'observed' || alternative.referenceInputHash !== null)
            throw new Error('Selected cache alternative lost its promised comparison')
        } else {
          if (
            !Number.isSafeInteger(alternative.sharedPrefixTokens) ||
            alternative.sharedPrefixTokens < 0 ||
            alternative.sharedPrefixTokens > inputTokens
          )
            throw new Error('Selected cache comparison escapes its original I')
          digest(alternative.referenceInputHash ?? undefined)
        }
      }
      const p = integer(row.rewritePosition)
      const rebuild = nullableCount(row.rebuildTokens)
      const intersection = text(row.intersectionStatus)
      if (
        p > inputTokens ||
        (c !== null && c > inputTokens) ||
        !['none', 'known', 'unknown'].includes(intersection)
      )
        throw new Error('Selected cache vector has invalid original positions/status')
      return {
        routeId: routeId(integer(row.routeId)),
        priceActivityId: price,
        postTierOrdinal: tier,
        referenceStatus: status as DecisionCacheEvidenceDetail['referenceStatus'],
        referenceInputHash: hash,
        sharedPrefixTokens: c,
        rewritePosition: p,
        rebuildTokens: rebuild,
        intersectionStatus: intersection as DecisionCacheEvidenceDetail['intersectionStatus'],
        alternatives,
      }
    })
}

/** Pure addressed permanent boundary/output provenance. No current support window, price
 * selection, ordinal recalculation or economic authorization participates in cold expansion. */
function tierTerms(
  database: DatabaseSync,
  d: ActivityId,
  task: DecisionTaskReference,
  route: RouteId,
  inputTokens: number,
): readonly DecisionTierTermDetail[] {
  return database
    .prepare('SELECT * FROM decision_tier_terms WHERE decisionActivityId=? ORDER BY tierOrdinal')
    .all(d)
    .map((row) => {
      const boundaryId = nullableActivity(row.boundarySettlementActivityId)
      const previewId = nullableActivity(row.previewMeasurementActivityId)
      const outputId = nullableActivity(row.outputMeasurementActivityId)
      const tier = integer(row.tierOrdinal)
      const tokens = integer(row.inputTokens)
      const miss = nullableCount(row.normalMissTokens)
      const hash = nullableDigest(row.hotReferenceInputHash)
      const status = text(row.termStatus) as DecisionTierTermDetail['termStatus']
      const start = activityBasis(integer(row.supportStartActivityId))
      if (
        tier < 1 ||
        (boundaryId === null) === (previewId === null) ||
        start >= d ||
        (!economicStatuses.includes(status as EconomicStatus) && status !== 'unsupported-prefix')
      )
        throw new Error('Selected tier term lost its original shape/source endpoint')
      if (previewId !== null) {
        if (
          previewId !== task.contextMeasurementActivityId ||
          tokens !== inputTokens ||
          outputId !== null
        )
          throw new Error('Selected preview term lost its original mI')
      } else {
        validateTierBoundaryTerm(database, d, route, {
          boundaryId: boundaryId!,
          tier,
          tokens,
          miss,
          hash,
          outputId,
        })
      }
      return {
        tierOrdinal: tier,
        boundarySettlementActivityId: boundaryId,
        previewMeasurementActivityId: previewId,
        supportStartActivityId: start,
        priorEvidenceCalls: integer(row.priorEvidenceCalls),
        inputTokens: tokens,
        normalMissTokens: miss,
        hotReferenceInputHash: hash,
        outputMeasurementActivityId: outputId,
        termStatus: status,
      }
    })
}

/** Retained boundary/output proof in this same view, never today's tier or a recomputation. */
function validateTierBoundaryTerm(
  database: DatabaseSync,
  d: ActivityId,
  route: RouteId,
  term: {
    readonly boundaryId: ActivityId
    readonly tier: number
    readonly tokens: number
    readonly miss: number | null
    readonly hash: string | null
    readonly outputId: ActivityId | null
  },
): void {
  const { boundaryId, tier, tokens, miss, hash, outputId } = term
  const boundary = database
    .prepare(
      `SELECT boundary.*,threshold.tierOrdinal AS thresholdTier,reset.kind AS resetKind,
        enrollment.activityId AS enrollmentId,receipt.activityId AS receiptId` +
        ` FROM foreground_tier_boundaries AS boundary
        LEFT JOIN price_tiers AS threshold ON threshold.priceActivityId=boundary.priceActivityId` +
        ` AND threshold.tierOrdinal=boundary.tierOrdinal
        LEFT JOIN activities AS reset ON reset.activityId=boundary.resetActivityId` +
        ` LEFT JOIN enrollments AS enrollment ON enrollment.activityId=reset.activityId
        LEFT JOIN replacement_receipts AS receipt ON receipt.activityId=reset.activityId` +
        ` WHERE boundary.crossingSettlementActivityId=? AND boundary.tierOrdinal=?`,
    )
    .get(boundaryId!, tier)
  const settled = database
    .prepare(`SELECT ${SETTLEMENT_FIELDS}${SETTLEMENT_JOINS} WHERE settled.eventActivityId=?`)
    .get(boundaryId!)
  if (
    boundary === undefined ||
    settled === undefined ||
    boundaryId! >= d ||
    boundary.routeId !== BigInt(route) ||
    boundary.thresholdTier === null ||
    integer(boundary.inputTokens) !== tokens ||
    nullableCount(boundary.normalMissTokens) !== miss ||
    nullableDigest(boundary.hotReferenceInputHash) !== hash ||
    (boundary.resetKind === 'enrollment'
      ? boundary.enrollmentId === null
      : boundary.resetKind !== 'raw-event' || boundary.receiptId === null)
  )
    throw new Error('Selected tier term lost its retained original boundary')
  const source = readSettlementSource(database, settled)
  if (
    settled.hasBillingEvidence !== 1n ||
    source.start === null ||
    source.routeId !== route ||
    source.priceActivityId !== integer(boundary.priceActivityId) ||
    source.tierOrdinal === null ||
    source.tierOrdinal < tier
  )
    throw new Error('Selected tier boundary lost its original classified settlement')
  const call = database
    .prepare('SELECT endKind,endPullObserved FROM foreground_requests WHERE startActivityId=?')
    .get(source.start)
  if (call?.endKind !== 'committed' || call.endPullObserved !== 1n)
    throw new Error('Selected tier boundary lost its actual foreground response')
  if (outputId !== null) {
    const output = database
      .prepare(
        `SELECT reading.kind,reading.dependsOnActivityId,reading.reasoningTokens,reading.visibleOutputTokens,` +
          `actual.kind AS actualKind,actual.resultOfActivityId
          FROM local_measurements AS reading LEFT JOIN activities AS actual` +
          ` ON actual.activityId=reading.activityId WHERE reading.activityId=?`,
      )
      .get(outputId)
    if (
      output === undefined ||
      output.actualKind !== 'local-measurement' ||
      output.resultOfActivityId !== null ||
      output.kind !== 'call' ||
      output.dependsOnActivityId !== BigInt(boundaryId!) ||
      outputId <= boundaryId! ||
      outputId >= d ||
      output.reasoningTokens === null ||
      output.visibleOutputTokens === null
    )
      throw new Error('Selected tier term lost its actual local output source')
    integer(output.reasoningTokens)
    integer(output.visibleOutputTokens)
  }
}

/** Pure projection of an accepted historical decision in this addressed view. All values
 * come from its retained rows; never call unfinished/current eligibility or rerun economics. */
function acceptedDecision(
  database: DatabaseSync,
  task: DecisionTaskReference,
): AcceptedDecisionDetails | null {
  const d = task.endActivityId
  if (d === null) return null
  const row = database
    .prepare(
      `SELECT decision.*,task.force,task.schedulingRouteId,task.foregroundHistoryMeasurementActivityId` +
        ` FROM decisions AS decision
    LEFT JOIN activities AS actual ON actual.activityId=decision.activityId LEFT JOIN decision_tasks AS task` +
        ` ON task.startActivityId=actual.resultOfActivityId WHERE decision.activityId=?`,
    )
    .get(d)
  if (row === undefined || (row.force !== 0n && row.force !== 1n))
    throw new Error('Selected decision lost its original accepted intent')
  const key = text(row.decisionKey)
  const owner = json(row.decisionKey)
  const rule = text(row.modelRule)
  const rules = json(row.modelRule)
  if (
    !Array.isArray(owner) ||
    owner.length !== 2 ||
    typeof owner[0] !== 'string' ||
    owner[0].length === 0 ||
    owner[1] !== task.startActivityId ||
    !Array.isArray(rules) ||
    rules.length !== 3 ||
    rules.some((value) => typeof value !== 'string' || value.length === 0)
  )
    throw new Error('Selected decision lost its original owner/model')
  const fixed = promised(() =>
    readDecisionContextSource(database, task.contextMeasurementActivityId),
  )
  const { choices, D } = readAcceptedChoices(
    database,
    d,
    task,
    row.foregroundHistoryMeasurementActivityId,
  )
  const amounts = {
    Hkv: storedAmount(row, 'HStatus', 'Hkv'),
    Hquality: storedAmount(row, 'qualityStatus', 'Hquality'),
    J: storedAmount(row, 'JStatus', 'J'),
    Bnow: storedAmount(row, 'BStatus', 'Bnow'),
    Kcache: storedAmount(row, 'KStatus', 'Kcache'),
  }
  const plan = readAcceptedPlan(database, d, task, fixed, row.netMeasurementActivityId)
  const authorized = database
    .prepare(
      'SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(d)
    .map((value) => blockNumber(integer(value.blockNumber)))
  const cache = cacheEvidence(database, d, fixed.context.inputTokens)
  const terms = tierTerms(
    database,
    d,
    task,
    routeId(integer(row.schedulingRouteId)),
    fixed.context.inputTokens,
  )
  const targets = readAcceptedUncachedTargets(database, d, D, fixed.context.inputTokens)
  validateAcceptedDecisionShape(D, plan, cache, terms, targets, amounts, authorized)
  const receipts = database
    .prepare(
      `SELECT receipt.blockNumber,raw.activityId,raw.seq,raw.eventType,raw.eventHash,actual.kind AS activityKind
    FROM replacement_receipts AS receipt LEFT JOIN raw_events AS raw` +
        ` ON raw.activityId=receipt.activityId LEFT JOIN activities AS actual ON actual.activityId=raw.activityId
    WHERE receipt.decisionActivityId=? ORDER BY receipt.activityId`,
    )
    .all(d)
    .map((value) => ({
      blockNumber: blockNumber(integer(value.blockNumber)),
      raw: readRawReferenceRow(value),
    }))
  return {
    activityId: d,
    decisionKey: key,
    force: row.force === 1n,
    modelRule: rule,
    choices,
    amounts,
    plan,
    authorizedBlockNumbers: authorized,
    cacheEvidence: cache,
    tierTerms: terms,
    uncachedTargets: targets,
    receipts,
  }
}

/** Pure complete-vector and permanent-authorization shape, without a current-state decision. */
function validateAcceptedDecisionShape(
  D: ReadonlySet<BlockNumber>,
  plan: AcceptedDecisionDetails['plan'],
  cache: ReturnType<typeof cacheEvidence>,
  terms: readonly DecisionTierTermDetail[],
  targets: readonly DecisionUncachedTargetDetail[],
  amounts: AcceptedDecisionDetails['amounts'],
  authorized: readonly BlockNumber[],
): void {
  if (
    D.size === 0
      ? plan !== null ||
        cache.length !== 0 ||
        terms.length !== 0 ||
        targets.length !== 0 ||
        Object.values(amounts).some((value) => value.status !== 'not-applicable')
      : plan === null || cache.length === 0 || targets.length !== D.size
  )
    throw new Error('Selected decision lost its complete original renewal/plan/vector shape')
  if (
    authorized.some((number) => !D.has(number)) ||
    (authorized.length !== 0 && authorized.length !== D.size)
  )
    throw new Error('Selected decision lost its permanent complete authorization')
}

/** Original complete choices/renewal ratings, with one operation-local downgrade set. */
function readAcceptedChoices(
  database: DatabaseSync,
  d: ActivityId,
  task: DecisionTaskReference,
  history: SQLOutputValue | undefined,
) {
  const D = new Set<BlockNumber>()
  const choices = database
    .prepare(
      `SELECT target.blockNumber AS targetNumber,block.hash,choice.targetRepresentation,choice.retentionLevel,choice.distilledPayloadId,choice.distilledContextTokens,choice.distilledHiddenTokens,` +
        `sample.*,context.basisActivityId
    FROM decision_task_targets AS target LEFT JOIN blocks AS block ON block.number=target.blockNumber
    LEFT JOIN decision_choices AS choice ON choice.decisionActivityId=?` +
        ` AND choice.blockNumber=target.blockNumber
    LEFT JOIN block_measurements AS sample ON sample.activityId=target.measurementActivityId` +
        ` AND sample.blockNumber=target.blockNumber
    LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId` +
        ` WHERE target.taskStartActivityId=? ORDER BY target.blockNumber`,
    )
    .all(d, task.startActivityId)
    .map((target): DecisionChoice => {
      const number = blockNumber(integer(target.targetNumber))
      const sample = readBlockSample(database, target)
      const representation = text(target.targetRepresentation)
      const level = nullableCount(target.retentionLevel)
      if (
        !validRecordedChoice(
          sample.sourceRepresentation,
          representation,
          target.distilledPayloadId !== null,
        ) ||
        (representation === 'hidden' ? level !== null : level === null || level < 1 || level > 4)
      )
        throw new Error('Selected choice changed its original sample/representation/rating')
      if (representation !== sample.sourceRepresentation) D.add(number)
      else {
        const rating = database
          .prepare(
            'SELECT retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings WHERE activityId=? AND blockNumber=?',
          )
          .get(d, number)
        if (
          rating === undefined ||
          rating.retentionLevel !== target.retentionLevel ||
          rating.foregroundHistoryMeasurementActivityId !== history
        )
          throw new Error('Selected renewal lost its original accepted rating')
      }
      return {
        blockNumber: number,
        hash: digest(target.hash),
        targetRepresentation: representation,
        ...(target.distilledPayloadId === null
          ? {}
          : { distillation: readDistillation(database, target) }),
        retentionLevel: level,
      } as DecisionChoice
    })
  return { choices, D }
}

/** Prove the stored plan against its original I and call end; no authorization/economics rerun. */
function readAcceptedPlan(
  database: DatabaseSync,
  d: ActivityId,
  task: DecisionTaskReference,
  fixed: ReturnType<typeof readDecisionContextSource>,
  netId: SQLOutputValue | undefined,
): AcceptedDecisionDetails['plan'] {
  let plan: AcceptedDecisionDetails['plan'] = null
  if (netId !== null) {
    const id = activityId(integer(netId))
    const saved = database
      .prepare(
        `SELECT reading.kind,reading.dependsOnActivityId,reading.basisActivityId,reading.inputTokens,` +
          `reading.decisionTaskStartActivityId,
      reading.controlOverridesJson IS NULL AS noControls,reading.foregroundHistoryMeasurementActivityId,` +
          `reading.baselineMeasurementActivityId,actual.kind AS actualKind,actual.resultOfActivityId
      FROM local_measurements AS reading LEFT JOIN activities AS actual` +
          ` ON actual.activityId=reading.activityId WHERE reading.activityId=?`,
      )
      .get(id)
    if (
      saved === undefined ||
      saved.kind !== 'plan' ||
      saved.actualKind !== 'local-measurement' ||
      saved.resultOfActivityId !== null ||
      saved.decisionTaskStartActivityId !== BigInt(task.startActivityId) ||
      saved.basisActivityId !== BigInt(fixed.basis) ||
      saved.noControls !== 1n ||
      saved.foregroundHistoryMeasurementActivityId !== null ||
      saved.baselineMeasurementActivityId !== null ||
      integer(saved.dependsOnActivityId) >= id ||
      id >= d
    )
      throw new Error('Selected decision lost its original plan source')
    const end = activityId(integer(saved.dependsOnActivityId))
    promised(() => validateDecisionCallEnd(database, task.startActivityId, end))
    plan = {
      activityId: id,
      dependsOnActivityId: end,
      basisActivityId: activityBasis(integer(saved.basisActivityId)),
      inputTokens: integer(saved.inputTokens),
    }
  }
  return plan
}

/** Decode only this accepted D's retained original input ranges. */
function readAcceptedUncachedTargets(
  database: DatabaseSync,
  d: ActivityId,
  D: ReadonlySet<BlockNumber>,
  inputTokens: number,
): readonly DecisionUncachedTargetDetail[] {
  const targets = database
    .prepare(
      'SELECT blockNumber,classification,rangeStart,rangeEnd FROM decision_uncached_targets' +
        ' WHERE decisionActivityId=? ORDER BY blockNumber',
    )
    .all(d)
    .map((value): DecisionUncachedTargetDetail => {
      const number = blockNumber(integer(value.blockNumber))
      const classification = text(value.classification)
      const start = integer(value.rangeStart)
      const end = integer(value.rangeEnd)
      if (
        !D.has(number) ||
        !['uncached', 'cached', 'excluded-boundary', 'unknown'].includes(classification) ||
        start > end ||
        end > inputTokens
      )
        throw new Error('Selected uncached target lost its original D geometry')
      return {
        blockNumber: number,
        classification: classification as DecisionUncachedTargetDetail['classification'],
        rangeStart: start,
        rangeEnd: end,
      }
    })
  return targets
}

/** Pure addressed expansion. Only selected calls (or the selected task's indexed call range)
 * materialize cold responses/diagnostics/audit. Costs include returned bytes, per-call original
 * rule validation and selected parts/results; no base graph, DSH body or all-session scan is used. */
export function readCallDetails(
  database: DatabaseSync,
  original: CallDetailSelection,
): CallDetails {
  const input = prepareCallDetailSelection(original)
  return transaction(database, false, () => {
    const enrollment = database
      .prepare(
        'SELECT enrollment.activityId,actual.kind FROM enrollments AS enrollment LEFT JOIN activities AS actual' +
          ' ON actual.activityId=enrollment.activityId LIMIT 1',
      )
      .get()
    if (enrollment === undefined) throw new DomainCommandRejected('Session is not managed')
    if (enrollment.kind !== 'enrollment')
      throw new Error('Call details lost their actual enrollment')
    const tail = database
      .prepare('SELECT activityId FROM activities ORDER BY activityId DESC LIMIT 1')
      .get()
    if (tail === undefined) throw new Error('Managed call details lost their accepted basis')
    const task: TaskDetailReference | null =
      input.kind === 'summary-task'
        ? { kind: 'summary', source: readSummaryTaskReference(database, input.taskStartActivityId) }
        : input.kind === 'decision-task'
          ? {
              kind: 'decision',
              source: readDecisionTaskReference(database, input.taskStartActivityId),
            }
          : null
    const selected =
      input.kind === 'call'
        ? [input.startActivityId]
        : database
            .prepare(
              'SELECT startActivityId FROM maintenance_calls WHERE taskStartActivityId=? ORDER BY startActivityId',
            )
            .all(input.taskStartActivityId)
            .map((row) => activityId(integer(row.startActivityId)))
    const results: CompleteSummary['results'][number][] = []
    if (task?.kind === 'summary' && task.source.endActivityId !== null) {
      for (const result of database
        .prepare(
          `SELECT result.blockNumber,result.reducedPayloadId,result.minimalPayloadId,result.auditPayloadId,` +
            `result.acceptedAtValidationActivityId,rating.retentionLevel
        FROM summary_results AS result LEFT JOIN block_ratings AS rating` +
            ` ON rating.activityId=result.completionActivityId AND rating.blockNumber=result.blockNumber` +
            ` WHERE result.completionActivityId=? ORDER BY result.blockNumber`,
        )
        .all(task.source.endActivityId)) {
        const value = {
          blockNumber: blockNumber(integer(result.blockNumber)),
          acceptedAtValidationActivityId: activityId(
            integer(result.acceptedAtValidationActivityId),
          ),
          retentionLevel: integer(result.retentionLevel),
          reduced: payload(database, text(result.reducedPayloadId)).value,
          minimal: payload(database, text(result.minimalPayloadId)).value,
          audit: payload(database, text(result.auditPayloadId)).value,
        }
        results.push(value as CompleteSummary['results'][number])
      }
    }
    const checked =
      results.length === 0
        ? []
        : prepareSummaryCompletion({ batchStartActivityId: task!.source.startActivityId, results })
            .results
    return {
      basisActivityId: activityBasis(integer(tail.activityId)),
      task,
      calls: selected.map((id) =>
        input.kind === 'call' ? readCall(database, id) : promised(() => readCall(database, id)),
      ),
      summaryResults: checked,
      decision: task?.kind === 'decision' ? acceptedDecision(database, task.source) : null,
    }
  })
}
