import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { canonicalJson } from '../core/canonical-json.js'
import { readBlockSample } from '../reads/reads.js'
import { readPriceRule, readOriginalCallPriceSource } from '../accounting/prices.js'
import { readMaintenanceTaskSource, readMaintenanceRawPart } from '../maintenance/task-sources.js'
import type { MaintenanceTaskSource } from '../maintenance/task-sources.js'
import { prepareMaintenanceResponse } from '../../maintenance/maintenance-response.js'
import { prepareReconstructionFact } from './reconstruction-ingress.js'
import {
  DomainCommandRejected,
  integer,
  nullableText,
  signedInteger,
  text,
  amount,
} from '../core/sql-domain.js'
import { activityBasis, activityId, blockNumber, rawSeq, routeId } from '../primitives.js'
import type { ActivityId, ActivityKind } from '../primitives.js'
import type { PriceRule, NormalHotEvidence } from '../accounting/economic-model.js'
import type { RawRef } from '../core/source-types.js'
import type { CallCacheInput } from '../accounting/call-types.js'
import type {
  ReconstructionFact,
  RouteSource,
  SourceActivity,
  ForegroundEndSource,
  RatingSource,
  LocalMeasurementSource,
} from './reconstruction-types.js'

type Row = Record<string, SQLOutputValue>
const nullableId = (value: SQLOutputValue | undefined) =>
  value === null ? null : activityId(integer(value))
const nullableCount = (value: SQLOutputValue | undefined) =>
  value === null ? null : integer(value)
const observed = (value: SQLOutputValue | undefined): boolean | null => {
  if (value === null) return null
  if (value === 0n || value === 0) return false
  if (value === 1n || value === 1) return true
  throw new Error('Persisted source has an invalid participation observation')
}
function json(value: SQLOutputValue | undefined) {
  const source = text(value)
  const parsed: unknown = JSON.parse(source)
  if (canonicalJson(parsed) !== source) throw new Error('Persisted source JSON is not canonical')
  return parsed
}
/** One short source view. Maps deduplicate only this actual read's immutable parents/rules;
 * no source iterator, connection, statement or cache escapes into the returned material.
 * Private kind decoders only read source groups in this same transaction; read() alone
 * passes the assembled group through the current fact admission codec. */
export class ReconstructionFactReader {
  private readonly parents = new Map<number, SourceActivity<ActivityKind>>()
  private readonly prices = new Map<number, PriceRule>()
  private readonly tasks = new Map<number, MaintenanceTaskSource>()
  constructor(
    private readonly database: DatabaseSync,
    readonly S: number,
  ) {
    if (!database.isTransaction)
      throw new Error('Reconstruction facts require their short source transaction')
  }
  actual(id: ActivityId, kinds?: readonly ActivityKind[]): SourceActivity<ActivityKind> {
    let source = this.parents.get(id)
    if (source === undefined) {
      const row = this.database
        .prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?')
        .get(id)
      if (row === undefined || id > this.S)
        throw new Error('Reconstruction source lost its fixed actual activity')
      source = {
        activityId: id,
        kind: text(row.kind) as ActivityKind,
        resultOfActivityId: nullableId(row.resultOfActivityId),
      }
      this.parents.set(id, source)
    }
    if (kinds !== undefined && !kinds.includes(source.kind))
      throw new Error('Reconstruction parent has the wrong actual kind')
    return source
  }
  private row(table: string, column: string, id: number): Row {
    // Table/column are literal calls from this closed kind decoder, never request fields.
    const row = this.database.prepare(`SELECT * FROM ${table} WHERE ${column}=?`).get(id)
    if (row === undefined) throw new Error('Reconstruction source lost its ' + table + ' fact')
    return row
  }
  private parent(id: ActivityId, kinds: readonly ActivityKind[], before: number): void {
    this.actual(id, kinds)
    if (id >= before) throw new Error('Reconstruction source has a later permanent parent')
  }
  private payload(value: SQLOutputValue | undefined): string {
    const id = text(value)
    if (
      !/^[0-9a-f]{64}$/.test(id) ||
      this.database.prepare('SELECT 1 FROM request_payloads WHERE payloadId=?').get(id) ===
        undefined
    )
      throw new Error('Reconstruction source lost its promised payload')
    return id
  }
  private block(value: SQLOutputValue | undefined) {
    const id = blockNumber(integer(value))
    if (this.database.prepare('SELECT 1 FROM blocks WHERE number=?').get(id) === undefined)
      throw new Error('Reconstruction source lost its original block')
    return id
  }
  price(id: ActivityId): PriceRule {
    let price = this.prices.get(id)
    if (price === undefined) {
      this.actual(id, ['price-adoption'])
      price = readPriceRule(this.database, id)
      this.prices.set(id, price)
    }
    return price
  }
  private priceGroup(id: ActivityId, route: number, tier: number | null): void {
    this.actual(id, ['price-adoption'])
    const adopted = this.database
      .prepare('SELECT routeId FROM price_adoptions WHERE activityId=?')
      .get(id)
    if (
      adopted === undefined ||
      integer(adopted.routeId) !== route ||
      (tier !== null &&
        this.database
          .prepare('SELECT 1 FROM price_tiers WHERE priceActivityId=? AND tierOrdinal=?')
          .get(id, tier) === undefined)
    )
      throw new Error('Reconstruction source lost its original price group')
  }
  raw(id: ActivityId): RawRef {
    this.actual(id, ['raw-event'])
    const row = this.row('raw_events', 'activityId', id)
    return {
      activityId: id,
      seq: rawSeq(integer(row.seq)),
      eventType: text(row.eventType),
      eventHash: text(row.eventHash),
    }
  }
  route(id: number): RouteSource {
    const row = this.row('routes', 'routeId', id)
    const provider = text(row.provider)
    const model = text(row.model)
    if (provider.length === 0 || model.length === 0)
      throw new Error('Reconstruction route has no actual provider/model identity')
    return { routeId: routeId(integer(row.routeId)), provider, model }
  }
  private ratings(id: ActivityId): readonly RatingSource[] {
    return this.database
      .prepare(
        'SELECT blockNumber,retentionLevel,foregroundHistoryMeasurementActivityId FROM block_ratings' +
          ' WHERE activityId=? ORDER BY blockNumber',
      )
      .all(id)
      .map((row) => {
        const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
        this.parent(history, ['foreground-history-measurement'], id)
        return {
          blockNumber: this.block(row.blockNumber),
          retentionLevel: integer(row.retentionLevel) as RatingSource['retentionLevel'],
          foregroundHistoryMeasurementActivityId: history,
        }
      })
  }
  private end(row: Row, end: ActivityId): ForegroundEndSource {
    const start = activityId(integer(row.startActivityId))
    this.parent(start, ['foreground-request-start'], end)
    if (this.actual(end).resultOfActivityId !== start)
      throw new Error('Reconstruction foreground end lost its exact start')
    return {
      startActivityId: start,
      endKind: text(row.endKind) as ForegroundEndSource['endKind'],
      pullObserved: observed(row.endPullObserved),
      endPayloadId: row.endPayloadId === null ? null : this.payload(row.endPayloadId),
    }
  }
  private cache(id: ActivityId): { cache: CallCacheInput; hot: NormalHotEvidence | null } {
    const row = this.row('call_cache_inputs', 'callStartActivityId', id)
    return {
      cache: {
        referenceStatus: text(row.referenceStatus) as CallCacheInput['referenceStatus'],
        referenceInputHash: nullableText(row.referenceInputHash),
        sharedPrefixTokens: nullableCount(row.sharedPrefixTokens),
        estimationRule: text(row.estimationRule) as 'ideal-prefix-v1',
      },
      hot:
        row.hotStatus === null
          ? null
          : {
              status: text(row.hotStatus) as NormalHotEvidence['status'],
              referenceInputHash: nullableText(row.hotReferenceInputHash),
              referenceInputTokens: nullableCount(row.hotReferenceInputTokens),
              normalMissTokens: nullableCount(row.normalMissTokens),
            },
    }
  }
  private entry(depends: ActivityId, priceId: ActivityId | null, tier: number | null): void {
    const source = this.actual(depends, [
      'raw-event',
      'foreground-request-end',
      'maintenance-call-end',
    ])
    if (source.resultOfActivityId === null) {
      const settlement = this.database
        .prepare(
          'SELECT priceActivityId,tierOrdinal FROM foreground_settlements WHERE eventActivityId=?',
        )
        .get(depends)
      if (
        source.kind !== 'raw-event' ||
        settlement === undefined ||
        settlement.priceActivityId !== null ||
        settlement.tierOrdinal !== null ||
        priceId !== null ||
        tier !== null
      )
        throw new Error('Reconstruction unassociated entry acquired an original price')
    } else {
      const original = readOriginalCallPriceSource(this.database, source.resultOfActivityId)
      if (original.activityId !== priceId)
        throw new Error('Reconstruction entry changed its actual original price')
      this.priceGroup(original.activityId, original.routeId, tier)
    }
  }
  private rawFields(actual: SourceActivity<ActivityKind>): object {
    const id = actual.activityId
    const db = this.database
    const raw = this.raw(id)
    const member = db.prepare('SELECT blockNumber FROM block_sources WHERE seq=?').get(raw.seq)
    const user = db
      .prepare('SELECT eventActivityId FROM user_inputs WHERE eventActivityId=?')
      .get(id)
    const foreground = db
      .prepare(
        'SELECT startActivityId,endKind,endPullObserved,endPayloadId FROM foreground_requests WHERE endActivityId=?',
      )
      .get(id)
    const settlement = db
      .prepare(
        'SELECT routeId,hasBillingEvidence,priceActivityId,tierOrdinal FROM foreground_settlements WHERE eventActivityId=?',
      )
      .get(id)
    if (
      (actual.resultOfActivityId !== null && foreground === undefined) ||
      (foreground !== undefined && settlement === undefined)
    )
      throw new Error('Reconstruction linked raw lost its complete end/settlement group')
    const receipt = db
      .prepare('SELECT decisionActivityId,blockNumber FROM replacement_receipts WHERE activityId=?')
      .get(id)
    if (receipt !== undefined)
      this.parent(activityId(integer(receipt.decisionActivityId)), ['decision'], id)
    const tierBoundaries = this.readRawTierBoundaries(id)
    if (settlement !== undefined) {
      this.route(integer(settlement.routeId))
      if (settlement.priceActivityId !== null)
        this.priceGroup(
          activityId(integer(settlement.priceActivityId)),
          integer(settlement.routeId),
          nullableCount(settlement.tierOrdinal),
        )
      if (actual.resultOfActivityId !== null) {
        const original = readOriginalCallPriceSource(db, actual.resultOfActivityId)
        if (
          settlement.priceActivityId !== BigInt(original.activityId) ||
          settlement.routeId !== BigInt(original.routeId)
        )
          throw new Error('Linked settlement changed its real start original price')
      }
      if (
        actual.resultOfActivityId === null &&
        (settlement.priceActivityId !== null || settlement.tierOrdinal !== null)
      )
        throw new Error('Unassociated settlement cannot prove its original price')
    }
    return {
      raw,
      original: member === undefined ? null : { blockNumber: this.block(member.blockNumber) },
      userInput: user === undefined ? null : { eventActivityId: id },
      openedTools: db
        .prepare('SELECT toolCallId FROM tool_calls WHERE eventActivityId=? ORDER BY toolCallId')
        .all(id)
        .map((row) => ({ toolCallId: text(row.toolCallId) })),
      closedTools: db
        .prepare(
          'SELECT eventActivityId,toolCallId FROM tool_calls WHERE resultEventActivityId=? ORDER BY eventActivityId,toolCallId',
        )
        .all(id)
        .map((row) => {
          const open = activityId(integer(row.eventActivityId))
          this.parent(open, ['raw-event'], id)
          return { eventActivityId: open, toolCallId: text(row.toolCallId) }
        }),
      foregroundEnd: foreground === undefined ? null : this.end(foreground, id),
      settlement:
        settlement === undefined
          ? null
          : {
              routeId: routeId(integer(settlement.routeId)),
              hasBillingEvidence: observed(settlement.hasBillingEvidence),
              priceActivityId: nullableId(settlement.priceActivityId),
              tierOrdinal: nullableCount(settlement.tierOrdinal),
            },
      receipt:
        receipt === undefined
          ? null
          : {
              decisionActivityId: activityId(integer(receipt.decisionActivityId)),
              blockNumber: this.block(receipt.blockNumber),
            },
      ratings: this.ratings(id),
      tierBoundaries,
    }
  }

  /** Decode this raw settlement's retained tier vector and its real reset parents in the same view. */
  private readRawTierBoundaries(id: ActivityId) {
    const db = this.database
    const tierBoundaries = db
      .prepare(
        'SELECT * FROM foreground_tier_boundaries WHERE crossingSettlementActivityId=? ORDER BY tierOrdinal',
      )
      .all(id)
      .map((row) => {
        const priceId = activityId(integer(row.priceActivityId))
        const reset = activityId(integer(row.resetActivityId))
        this.priceGroup(priceId, integer(row.routeId), integer(row.tierOrdinal))
        this.parent(reset, ['enrollment', 'raw-event'], id)
        if (
          reset !== id &&
          this.actual(reset).kind === 'raw-event' &&
          db.prepare('SELECT 1 FROM replacement_receipts WHERE activityId=?').get(reset) ===
            undefined
        )
          throw new Error('Reconstruction J reset lost its actual receipt')
        return {
          routeId: routeId(integer(row.routeId)),
          priceActivityId: priceId,
          resetActivityId: reset,
          tierOrdinal: integer(row.tierOrdinal),
          crossingSettlementActivityId: id,
          inputTokens: integer(row.inputTokens),
          normalMissTokens: nullableCount(row.normalMissTokens),
          hotReferenceInputHash: nullableText(row.hotReferenceInputHash),
          supportStatus: text(row.supportStatus),
        }
      })
    return tierBoundaries
  }

  private sealFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('blocks', 'sealActivityId', id)
    const end = db
      .prepare('SELECT activityId FROM raw_events WHERE seq=?')
      .get(integer(row.endTagSeq))
    if (end === undefined) throw new Error('Seal lost its real end raw')
    const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
    this.parent(history, ['foreground-history-measurement'], id)
    const endRaw = this.raw(activityId(integer(end.activityId)))
    if (endRaw.activityId >= id || endRaw.eventType !== 'user/message')
      throw new Error('Seal has no earlier actual end tag')
    return {
      blockNumber: this.block(row.number),
      endRaw,
      foregroundHistoryMeasurementActivityId: history,
    }
  }

  private foregroundStartFields(id: ActivityId): object {
    const row = this.row('foreground_requests', 'startActivityId', id)
    const cache = this.cache(id)
    if (cache.hot === null) throw new Error('Foreground start lost its actual normal-hot evidence')
    return {
      routeId: routeId(integer(row.routeId)),
      inputBasisActivityId: activityBasis(integer(row.inputBasisActivityId)),
      generationOptions: json(row.generationOptionsJson),
      inputOverridePayloadId:
        row.inputOverridePayloadId === null ? null : this.payload(row.inputOverridePayloadId),
      ...cache,
    }
  }

  private foregroundEndFields(id: ActivityId): object {
    const db = this.database
    const row = db
      .prepare(
        'SELECT startActivityId,endKind,endPullObserved,endPayloadId FROM foreground_requests WHERE endActivityId=?',
      )
      .get(id)
    if (row === undefined) throw new Error('Abandoned source lost its actual foreground end row')
    return { end: this.end(row, id) }
  }

  private summaryStartFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('summary_batches', 'startActivityId', id)
    const seal = activityId(integer(row.sourceEndActivityId))
    this.parent(seal, ['block-seal'], id)
    return {
      sourceEndActivityId: seal,
      basisActivityId: activityBasis(integer(row.basisActivityId)),
      instructionPayloadId: this.payload(row.instructionPayloadId),
      blockNumbers: db
        .prepare(
          'SELECT blockNumber FROM summary_targets WHERE batchStartActivityId=? ORDER BY blockNumber',
        )
        .all(id)
        .map((row) => this.block(row.blockNumber)),
    }
  }

  private summaryEndFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('summary_batches', 'endActivityId', id)
    const start = activityId(integer(row.startActivityId))
    this.parent(start, ['summary-batch-start'], id)
    const results = db
      .prepare('SELECT * FROM summary_results WHERE completionActivityId=? ORDER BY blockNumber')
      .all(id)
      .map((row) => {
        const validation = activityId(integer(row.acceptedAtValidationActivityId))
        this.parent(validation, ['summary-validation'], id)
        return {
          blockNumber: this.block(row.blockNumber),
          reducedPayloadId: this.payload(row.reducedPayloadId),
          minimalPayloadId: this.payload(row.minimalPayloadId),
          auditPayloadId: this.payload(row.auditPayloadId),
          acceptedAtValidationActivityId: validation,
        }
      })
    const targets = db
      .prepare(
        'SELECT blockNumber FROM summary_targets WHERE batchStartActivityId=? ORDER BY blockNumber',
      )
      .all(start)
      .map((row) => integer(row.blockNumber))
    if (canonicalJson(results.map((row) => row.blockNumber)) !== canonicalJson(targets))
      throw new Error('Complete summary lost its full original result group')
    return { batchStartActivityId: start, results, ratings: this.ratings(id) }
  }

  private maintenanceStartFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('maintenance_calls', 'startActivityId', id)
    const task = activityId(integer(row.taskStartActivityId))
    const cache = this.cache(id)
    this.parent(task, ['summary-batch-start', 'decision-task-start'], id)
    let taskInput = this.tasks.get(task)
    if (taskInput === undefined) {
      taskInput = readMaintenanceTaskSource(db, task)
      this.tasks.set(task, taskInput)
    }
    if (cache.hot !== null) throw new Error('Maintenance start acquired foreground hot evidence')
    const base = nullableId(row.baseCallStartActivityId)
    if (base !== null) {
      this.parent(base, ['maintenance-call-start'], id)
      if (
        integer(this.row('maintenance_calls', 'startActivityId', base).taskStartActivityId) !== task
      )
        throw new Error('Maintenance base changed its actual task')
    }
    const parts = db
      .prepare('SELECT * FROM maintenance_input_parts WHERE callStartActivityId=? ORDER BY ordinal')
      .all(id)
      .map((part) => {
        const ordinal = integer(part.ordinal)
        if (
          [part.sourceEventActivityId, part.payloadId, part.responseEndActivityId].filter(
            (value) => value !== null,
          ).length !== 1
        )
          throw new Error('Maintenance part lost its exact source union')
        if (part.sourceEventActivityId !== null) {
          const source = activityId(integer(part.sourceEventActivityId))
          this.parent(source, ['raw-event'], id)
          try {
            readMaintenanceRawPart(db, source, taskInput!)
          } catch (cause: unknown) {
            if (cause instanceof DomainCommandRejected)
              throw new Error('Accepted maintenance source lost its promised original input cut', {
                cause,
              })
            throw cause
          }
          return { ordinal, sourceEventActivityId: source }
        }
        if (part.payloadId !== null) return { ordinal, payloadId: this.payload(part.payloadId) }
        const source = activityId(integer(part.responseEndActivityId))
        this.parent(source, ['maintenance-call-end'], id)
        const prior = this.row('maintenance_calls', 'endActivityId', source)
        const response = this.row('maintenance_responses', 'endActivityId', source)
        if (integer(prior.taskStartActivityId) !== task || response.replayMessageJson === null)
          throw new Error('Maintenance replay lost its real same-task source')
        return { ordinal, responseEndActivityId: source }
      })
    return {
      taskStartActivityId: task,
      routeId: routeId(integer(row.routeId)),
      generationOptions: json(row.generationOptionsJson),
      baseCallStartActivityId: base,
      parts,
      cache: cache.cache,
    }
  }

  private maintenanceEndFields(id: ActivityId): object {
    const db = this.database
    const row = db
      .prepare(
        'SELECT startActivityId,endKind,endPullObserved FROM maintenance_calls WHERE endActivityId=?',
      )
      .get(id)
    if (row === undefined) throw new Error('Maintenance source lost its actual end row')
    const start = activityId(integer(row.startActivityId))
    this.parent(start, ['maintenance-call-start'], id)
    const response = this.row('maintenance_responses', 'endActivityId', id)
    return {
      startActivityId: start,
      endKind: text(row.endKind),
      pullObserved: observed(row.endPullObserved),
      response: prepareMaintenanceResponse({
        streamOutcome: json(response.streamOutcomeJson),
        assembledResponse:
          response.assembledResponseJson === null ? null : json(response.assembledResponseJson),
        replayMessage:
          response.replayMessageJson === null ? null : json(response.replayMessageJson),
        retainedToolCalls:
          response.retainedToolCallsJson === null ? null : json(response.retainedToolCallsJson),
      }),
    }
  }

  private summaryValidationFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('summary_validations', 'activityId', id)
    const end = activityId(integer(row.callEndActivityId))
    this.parent(end, ['maintenance-call-end'], id)
    this.row('maintenance_responses', 'endActivityId', end)
    return {
      callEndActivityId: end,
      diagnostic: json(row.diagnosticJson),
      targets: db
        .prepare(
          'SELECT * FROM summary_validation_targets WHERE validationActivityId=? ORDER BY blockNumber',
        )
        .all(id)
        .map((row) => ({
          blockNumber: this.block(row.blockNumber),
          status: text(row.status),
          reason: row.reasonJson === null ? null : json(row.reasonJson),
        })),
    }
  }

  private decisionTaskFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('decision_tasks', 'startActivityId', id)
    const context = activityId(integer(row.contextMeasurementActivityId))
    const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
    this.parent(context, ['local-measurement'], id)
    this.parent(history, ['foreground-history-measurement'], id)
    return {
      contextMeasurementActivityId: context,
      foregroundHistoryMeasurementActivityId: history,
      schedulingRouteId: routeId(integer(row.schedulingRouteId)),
      force: observed(row.force),
      targets: db
        .prepare(
          'SELECT blockNumber,measurementActivityId FROM decision_task_targets WHERE taskStartActivityId=? ORDER BY blockNumber',
        )
        .all(id)
        .map((row) => {
          const sample = activityId(integer(row.measurementActivityId))
          this.parent(sample, ['block-measurement'], id)
          return { blockNumber: this.block(row.blockNumber), measurementActivityId: sample }
        }),
    }
  }

  private localMeasurementFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('local_measurements', 'activityId', id)
    const depends = activityId(integer(row.dependsOnActivityId))
    const kind = text(row.kind) as LocalMeasurementSource['kind']
    this.parent(depends, ['raw-event', 'foreground-request-end', 'maintenance-call-end'], id)
    const price = nullableId(row.priceActivityId)
    const tier = nullableCount(row.tierOrdinal)
    if (kind === 'call') this.entry(depends, price, tier)
    const history = nullableId(row.foregroundHistoryMeasurementActivityId)
    const baseline = nullableId(row.baselineMeasurementActivityId)
    const task = nullableId(row.decisionTaskStartActivityId)
    if (history !== null) this.parent(history, ['foreground-history-measurement'], id)
    if (baseline !== null && baseline !== id) this.parent(baseline, ['local-measurement'], id)
    if (task !== null) this.parent(task, ['decision-task-start'], id)
    const completion =
      kind === 'after'
        ? db
            .prepare(
              'SELECT activityId,decisionActivityId,afterMeasurementActivityId FROM compression_completions WHERE activityId=?',
            )
            .get(depends)
        : undefined
    if (
      kind === 'after' &&
      (completion === undefined || integer(completion.afterMeasurementActivityId) !== id)
    )
      throw new Error('Actual after lost its complete compression source')
    return {
      measurement: {
        kind,
        dependsOnActivityId: depends,
        basisActivityId: activityBasis(integer(row.basisActivityId)),
        controlOverrides: row.controlOverridesJson === null ? null : json(row.controlOverridesJson),
        inputTokens: integer(row.inputTokens),
        reasoningTokens: nullableCount(row.reasoningTokens),
        visibleOutputTokens: nullableCount(row.visibleOutputTokens),
        cacheRead: nullableCount(row.cacheRead),
        cacheWrite: nullableCount(row.cacheWrite),
        priceActivityId: price,
        tierOrdinal: tier,
        foregroundHistoryMeasurementActivityId: history,
        baselineMeasurementActivityId: baseline,
        decisionTaskStartActivityId: task,
      },
      completion:
        completion === undefined
          ? null
          : {
              receiptActivityId: activityId(integer(completion.activityId)),
              decisionActivityId: activityId(integer(completion.decisionActivityId)),
            },
    }
  }

  private historyFields(id: ActivityId): object {
    const row = this.row('foreground_history_measurements', 'activityId', id)
    const depends = activityId(integer(row.dependsOnActivityId))
    this.parent(depends, ['raw-event'], id)
    return {
      dependsOnActivityId: depends,
      tokens: integer(row.tokens),
      anchorStartSeq: integer(row.anchorStartSeq),
      conversionBoundarySeq: integer(row.conversionBoundarySeq),
      anchorOffset: signedInteger(row.anchorOffset),
    }
  }

  private blockMeasurementFields(id: ActivityId): object {
    const db = this.database
    const row = db
      .prepare(
        'SELECT sample.*,context.basisActivityId FROM block_measurements AS sample' +
          ' LEFT JOIN local_measurements AS context ON context.activityId=sample.contextMeasurementActivityId' +
          ' WHERE sample.activityId=?',
      )
      .get(id)
    if (row === undefined) throw new Error('Source lost its actual block measurement')
    this.parent(activityId(integer(row.contextMeasurementActivityId)), ['local-measurement'], id)
    const sample = readBlockSample(db, row)
    const interval = db
      .prepare('SELECT exitActivityId FROM economic_intervals WHERE measurementActivityId=?')
      .get(id)
    const exit =
      interval === undefined ||
      interval.exitActivityId === null ||
      integer(interval.exitActivityId) > this.S
        ? null
        : activityId(integer(interval.exitActivityId))
    if (exit !== null) this.actual(exit)
    return {
      sample,
      interval: interval === undefined ? null : { measurementActivityId: id, exitActivityId: exit },
    }
  }

  private providerMeasurementFields(id: ActivityId): object {
    const row = this.row('provider_measurements', 'activityId', id)
    const depends = activityId(integer(row.dependsOnActivityId))
    const price = nullableId(row.priceActivityId)
    const tier = nullableCount(row.tierOrdinal)
    this.parent(depends, ['raw-event', 'foreground-request-end', 'maintenance-call-end'], id)
    this.entry(depends, price, tier)
    return {
      dependsOnActivityId: depends,
      priceActivityId: price,
      tierOrdinal: tier,
      uncachedInput: nullableCount(row.uncachedInput),
      cacheRead: nullableCount(row.cacheRead),
      cacheWrite: nullableCount(row.cacheWrite),
      output: nullableCount(row.output),
    }
  }

  private expiryFields(id: ActivityId): object {
    const db = this.database
    const row = this.row('block_expiries', 'activityId', id)
    const rating = activityId(integer(row.ratingActivityId))
    const history = activityId(integer(row.foregroundHistoryMeasurementActivityId))
    this.parent(rating, ['summary-batch-end', 'decision', 'raw-event'], id)
    this.parent(history, ['foreground-history-measurement'], id)
    if (
      db
        .prepare('SELECT 1 FROM block_ratings WHERE activityId=? AND blockNumber=?')
        .get(rating, integer(row.blockNumber)) === undefined
    )
      throw new Error('Expiry source lost its original same-block rating')
    return {
      blockNumber: this.block(row.blockNumber),
      ratingActivityId: rating,
      foregroundHistoryMeasurementActivityId: history,
    }
  }

  private instructionFields(id: ActivityId): object {
    const row = this.row('maintenance_instructions', 'activityId', id)
    const resumes = nullableId(row.resumesActivityId)
    const task = nullableId(row.referenceTaskStartActivityId)
    if (resumes !== null) {
      this.parent(resumes, ['maintenance-instruction'], id)
      if (this.row('maintenance_instructions', 'activityId', resumes).kind !== 'silence')
        throw new Error('Resume source lost its actual silence')
    }
    if (task !== null) this.parent(task, ['summary-batch-start', 'decision-task-start'], id)
    return {
      instruction: {
        activityId: id,
        kind: text(row.kind),
        resumesActivityId: resumes,
        referenceTaskStartActivityId: task,
        reasonJson: nullableText(row.reasonJson),
      },
    }
  }

  private beforeFields(id: ActivityId): object {
    const row = this.row('decisions', 'beforeAdoptionActivityId', id)
    const decision = activityId(integer(row.activityId))
    const measurement = activityId(integer(row.beforeMeasurementActivityId))
    this.parent(decision, ['decision'], id)
    this.parent(measurement, ['local-measurement'], id)
    return { decisionActivityId: decision, measurementActivityId: measurement }
  }

  read(id: ActivityId): ReconstructionFact {
    const actual = this.actual(id)
    let fields: object
    switch (actual.kind) {
      case 'raw-event':
        fields = this.rawFields(actual)
        break
      case 'enrollment':
        this.row('enrollments', 'activityId', id)
        fields = {}
        break
      case 'block-seal':
        fields = this.sealFields(id)
        break
      case 'foreground-request-start':
        fields = this.foregroundStartFields(id)
        break
      case 'foreground-request-end':
        fields = this.foregroundEndFields(id)
        break
      case 'summary-batch-start':
        fields = this.summaryStartFields(id)
        break
      case 'summary-batch-end':
        fields = this.summaryEndFields(id)
        break
      case 'maintenance-call-start':
        fields = this.maintenanceStartFields(id)
        break
      case 'maintenance-call-end':
        fields = this.maintenanceEndFields(id)
        break
      case 'summary-validation':
        fields = this.summaryValidationFields(id)
        break
      case 'decision-task-start':
        fields = this.decisionTaskFields(id)
        break
      case 'decision':
        fields = this.decision(id)
        break
      case 'local-measurement':
        fields = this.localMeasurementFields(id)
        break
      case 'foreground-history-measurement':
        fields = this.historyFields(id)
        break
      case 'block-measurement':
        fields = this.blockMeasurementFields(id)
        break
      case 'provider-measurement':
        fields = this.providerMeasurementFields(id)
        break
      case 'block-expiry':
        fields = this.expiryFields(id)
        break
      case 'price-adoption':
        fields = { rule: this.price(id) }
        break
      case 'maintenance-instruction':
        fields = this.instructionFields(id)
        break
      case 'before-adoption':
        fields = this.beforeFields(id)
        break
      default:
        throw new Error('Unknown actual source activity kind')
    }
    return prepareReconstructionFact({ ...actual, ...fields } as ReconstructionFact)
  }
  private decision(id: ActivityId): object {
    const db = this.database
    const row = this.row('decisions', 'activityId', id)
    const task = this.actual(id).resultOfActivityId
    if (task === null) throw new Error('Decision source lost its actual task result')
    this.parent(task, ['decision-task-start'], id)
    const record = {
      decisionKey: text(row.decisionKey),
      Hkv: row.Hkv === null ? null : amount(row.Hkv),
      Hquality: row.Hquality === null ? null : amount(row.Hquality),
      J: row.J === null ? null : amount(row.J),
      Bnow: row.Bnow === null ? null : amount(row.Bnow),
      Kcache: row.Kcache === null ? null : amount(row.Kcache),
      HStatus: text(row.HStatus),
      qualityStatus: text(row.qualityStatus),
      JStatus: text(row.JStatus),
      BStatus: text(row.BStatus),
      KStatus: text(row.KStatus),
      modelRule: text(row.modelRule),
      netMeasurementActivityId: nullableId(row.netMeasurementActivityId),
    }
    if (record.netMeasurementActivityId !== null)
      this.parent(record.netMeasurementActivityId, ['local-measurement'], id)
    const choices = db
      .prepare(
        'SELECT choice.*,block.hash FROM decision_choices AS choice LEFT JOIN blocks AS block' +
          ' ON block.number=choice.blockNumber WHERE decisionActivityId=? ORDER BY blockNumber',
      )
      .all(id)
      .map((row) => ({
        blockNumber: this.block(row.blockNumber),
        hash: text(row.hash),
        targetRepresentation: text(row.targetRepresentation),
        ...(row.distilledPayloadId === null
          ? {}
          : {
              distillation: {
                payloadId: this.payload(row.distilledPayloadId),
                contextTokens: integer(row.distilledContextTokens),
                hiddenTokens: integer(row.distilledHiddenTokens),
              },
            }),
        retentionLevel: row.retentionLevel === null ? null : integer(row.retentionLevel),
      }))
    const cacheEvidence = db
      .prepare('SELECT * FROM decision_cache_evidence WHERE decisionActivityId=? ORDER BY routeId')
      .all(id)
      .map((row) => ({
        routeId: routeId(integer(row.routeId)),
        priceActivityId: nullableId(row.priceActivityId),
        postTierOrdinal: nullableCount(row.postTierOrdinal),
        referenceStatus: text(row.referenceStatus),
        referenceInputHash: nullableText(row.referenceInputHash),
        sharedPrefixTokens: nullableCount(row.sharedPrefixTokens),
        rewritePosition: integer(row.rewritePosition),
        rebuildTokens: nullableCount(row.rebuildTokens),
        intersectionStatus: text(row.intersectionStatus),
        referenceAlternativesJson: nullableText(row.referenceAlternativesJson),
      }))
    const tierTerms = this.readDecisionTierTerms(id)
    return {
      taskStartActivityId: task,
      record,
      choices,
      authorizedBlockNumbers: db
        .prepare(
          'SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber',
        )
        .all(id)
        .map((row) => this.block(row.blockNumber)),
      cacheEvidence,
      tierTerms,
      uncachedTargets: db
        .prepare(
          'SELECT * FROM decision_uncached_targets WHERE decisionActivityId=? ORDER BY blockNumber',
        )
        .all(id)
        .map((row) => ({
          blockNumber: this.block(row.blockNumber),
          classification: text(row.classification),
          rangeStart: integer(row.rangeStart),
          rangeEnd: integer(row.rangeEnd),
        })),
      ratings: this.ratings(id),
    }
  }
  /** Retained decision-term addresses and permanent parents only; never recompute their amounts. */
  private readDecisionTierTerms(id: ActivityId) {
    const db = this.database
    const tierTerms = db
      .prepare('SELECT * FROM decision_tier_terms WHERE decisionActivityId=? ORDER BY tierOrdinal')
      .all(id)
      .map((row) => {
        const boundary = nullableId(row.boundarySettlementActivityId)
        const preview = nullableId(row.previewMeasurementActivityId)
        const output = nullableId(row.outputMeasurementActivityId)
        if (boundary !== null) {
          this.parent(boundary, ['raw-event'], id)
          this.row('foreground_settlements', 'eventActivityId', boundary)
        }
        if (preview !== null) this.parent(preview, ['local-measurement'], id)
        if (output !== null) this.parent(output, ['local-measurement'], id)
        return {
          tierOrdinal: integer(row.tierOrdinal),
          boundarySettlementActivityId: boundary,
          previewMeasurementActivityId: preview,
          supportStartActivityId: activityBasis(integer(row.supportStartActivityId)),
          priorEvidenceCalls: integer(row.priorEvidenceCalls),
          inputTokens: integer(row.inputTokens),
          normalMissTokens: nullableCount(row.normalMissTokens),
          hotReferenceInputHash: nullableText(row.hotReferenceInputHash),
          outputMeasurementActivityId: output,
          termStatus: text(row.termStatus),
        }
      })
    return tierTerms
  }

  /** Pure narrow routes explicitly referenced by this batch, not a configuration dump. */
  routes(facts: readonly ReconstructionFact[]): readonly RouteSource[] {
    const selected = new Set<number>()
    for (const fact of facts) {
      switch (fact.kind) {
        case 'raw-event':
          if (fact.settlement !== null) selected.add(fact.settlement.routeId)
          for (const value of fact.tierBoundaries) selected.add(value.routeId)
          break
        case 'foreground-request-start':
        case 'maintenance-call-start':
          selected.add(fact.routeId)
          break
        case 'decision-task-start':
          selected.add(fact.schedulingRouteId)
          break
        case 'decision':
          for (const value of fact.cacheEvidence) selected.add(value.routeId)
          break
        case 'price-adoption':
          selected.add(fact.rule.routeId)
          break
      }
    }
    return [...selected].sort((a, b) => a - b).map((id) => this.route(id))
  }
}
