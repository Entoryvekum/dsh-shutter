import { setTimeout as delay } from 'node:timers/promises'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { createToolResultMessage, LlmError } from '@deepseek-ai/dsh-llm'
import type { ActivityId, JsonValue, RawCut } from '../storage/primitives.js'
import type {
  SummaryTaskPreparation,
  SummaryCompletion,
  DecisionTaskPreparation,
  DecisionCompletion,
  DecisionChoice,
  MaintenanceTaskPreparation,
  DecisionEconomicSources,
} from '../storage/maintenance/maintenance-types.js'
import type { PayloadValue, RawRef } from '../storage/core/source-types.js'
import { activityId, blockNumber, rawSeq, rawCut } from '../storage/primitives.js'
import { validatePriceRuleInput } from '../storage/accounting/price-rule.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import { MaintenanceCallSender } from './maintenance-call.js'
import type {
  MaintenanceCallResult,
  MaintenanceCallSenderOptions,
  MaintenanceSendInput,
  MaintenanceSendPart,
} from './maintenance-call.js'
import { MaintenanceTaskFailure } from './maintenance-task-failure.js'
import { MaintenanceTaskStopped, throwIfMaintenanceStopped } from './maintenance-task-stop.js'
import { readMaintenanceResponse } from './maintenance-response.js'
import type { DecisionProposal } from './decision-response.js'
import { acceptDecisionEntries, readDecisionSubmissions } from './decision-response.js'
import {
  readSummaryPreparationTargets,
  readDecisionPreparationTargets,
} from './maintenance-preparation.js'
import { preparationPrompt } from './preparation-prompt.js'
import type { PreparationPromptTarget } from './preparation-prompt.js'
import { parsePreparationJson } from './preparation-json.js'
import type { ValidatedPreparation } from './preparation-records.js'
import { diagnosePreparationBatch } from './preparation-diagnostics.js'
import {
  readShutterProjectionSource,
  projectShutterContext,
} from '../source/shutter-context-projection.js'
import { captureRequestControls } from '../call/request-controls.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import type { ActualReferenceOwner } from '../measurement/actual-call-input-reading.js'
import type { FixedSessionSource, FixedSourceSummary } from '../source/session-source-material.js'
import type { MeterOperation } from '../measurement/types.js'
import { decisionPrompt } from './decision-prompt.js'
import type { DecisionPromptTarget } from './decision-prompt.js'
import { assembleFixedContextPlanInput } from '../source/session-source-assembly.js'
import {
  inspectFixedContextPlan,
  measureDistillations,
} from '../measurement/fixed-context-readings.js'
import { measureDecisionEconomicEvidence } from '../measurement/decision-input-readings.js'
import { reconstructCallInputs } from '../call/call-input-reconstruction.js'
import { detachDecisionReadSet } from '../measurement/decision-source.js'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    compaction: true
  }
}

export type MaintenanceCallSettings = Pick<MaintenanceSendInput, 'route' | 'price' | 'controls'>
export type MaintenanceRunnerOptions = Pick<
  MaintenanceCallSenderOptions,
  'ctx' | 'binding' | 'meter' | 'sourceAt' | 'readLiveReferences' | 'effortMapping'
>

const MAX_MAINTENANCE_ROUNDS = 8

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

/** Pure ingress: retain actual control key order before the first source/SQL await. */
function settings(original: MaintenanceCallSettings): MaintenanceCallSettings {
  canonicalJson(original)
  const fixed = structuredClone(original)
  if (Object.keys(fixed).sort().join(',') !== 'controls,price,route')
    throw new TypeError('Maintenance runner requires exact call settings')
  validatePriceRuleInput(fixed.price)
  if (
    fixed.route === null ||
    Object.keys(fixed.route).sort().join(',') !== 'model,provider' ||
    typeof fixed.route.provider !== 'string' ||
    fixed.route.provider.length === 0 ||
    typeof fixed.route.model !== 'string' ||
    fixed.route.model.length === 0
  )
    throw new TypeError('Invalid maintenance runner route')
  captureRequestControls({ ...fixed.controls, ...fixed.route } as FixedSourceRequestControls)
  return freeze(fixed)
}
type Recovered = ReturnType<typeof diagnosePreparationBatch>['recovered']

/** Compare the task's recovered values after supplementation, never raw record counts or block tags. */
function summaryProgress(previous: Recovered, current: Recovered): Set<number> {
  const changed = new Set<number>()
  for (const block of current) {
    const before = previous.find((item) => item.number === block.number)
    const prior = before?.entries ?? []
    if (
      (block.reduced && !before?.reduced) ||
      (block.rating && !before?.rating) ||
      (block.minimal && !before?.minimal) ||
      block.entries.some(
        (entry, index) =>
          prior[index]?.source !== entry.source || prior[index]?.text !== entry.text,
      )
    )
      changed.add(block.number)
  }
  return changed
}

/** Pure feedback uses only the surviving task-local records. No truncated response is replayed. */
function summaryFeedback(
  result: ReturnType<typeof diagnosePreparationBatch>,
  accepted: ReadonlyMap<number, unknown>,
  remaining: readonly PreparationPromptTarget[],
  limited: boolean,
): MaintenanceSendPart {
  const issues = result.diagnostics.filter((issue) => issue.action === 'supplement')
  const pending = remaining.map((target) => ({ id: target.number, hash: target.hash.slice(0, 8) }))
  const retained = result.recovered
    .filter((block) => !accepted.has(block.number))
    .map((block) => ({
      id: block.number,
      entries: block.entries.map((entry) => entry.source),
      reduced: block.reduced,
      minimal: block.minimal,
      rating: block.rating,
    }))
  return {
    local:
      `Preparation data could not be recovered: ${JSON.stringify(issues)}
Accepted blocks: ${JSON.stringify([...accepted.keys()])}.
Submit only remaining blocks: ${JSON.stringify(pending)}.
Previously readable records are retained. Supply only missing or unreadable records; do not regenerate retained content or accepted blocks. Do not call tools.` +
      (limited ? ' Retained by block: ' + JSON.stringify(retained) : ''),
  }
}

/** Join exactly this Native operation's result and actual exit. Independent original causes
 * survive, and an actual rejection is always a hard error rather than model output failure. */
async function measured<T>(operation: MeterOperation<T>): Promise<T> {
  const value = await operation.then(
    (result) => ({ result }),
    (cause) => ({ cause: cause as unknown }),
  )
  try {
    await operation.actual
  } catch (cause: unknown) {
    if ('cause' in value && value.cause !== cause)
      throw new AggregateError(
        [value.cause, cause],
        'Maintenance Native result and actual exit failed',
        { cause: value.cause },
      )
    throw cause
  }
  if ('cause' in value) throw value.cause
  return value.result
}

/** One NEW real task. Runtime's existing foreground/background slots own admission and its
 * lexical source until actual completion; this object neither creates a registry nor resumes
 * a cold unfinished task. It lends only the active Sender's exact live participation view. */
export class MaintenanceRunner implements ActualReferenceOwner {
  private sender: MaintenanceCallSender | undefined
  private readonly options: MaintenanceRunnerOptions

  constructor(original: MaintenanceRunnerOptions) {
    original.binding.ordered.assertOutsideExecution()
    const at = original.sourceAt
    const owners = original.readLiveReferences
    this.options = Object.freeze({
      ctx: original.ctx,
      binding: original.binding,
      meter: original.meter,
      effortMapping: original.effortMapping,
      sourceAt: (cut: RawCut) => Reflect.apply(at, original, [cut]),
      readLiveReferences: () => Reflect.apply(owners, original, []),
    })
  }

  /** Pure borrow. The Runtime supplies this same owner once, never also its private Sender. */
  readReference(): ReturnType<MaintenanceCallSender['readReference']> {
    return this.sender?.readReference()
  }

  /** Register task actual before IO. Persistent completion/validation identities belong to
   * the existing domain commands; this method owns only live collection/model execution. */
  runSummary(
    taskStartActivityId: ActivityId,
    call: MaintenanceCallSettings,
    signal: AbortSignal,
  ): Promise<SummaryCompletion> {
    activityId(taskStartActivityId)
    throwIfMaintenanceStopped(taskStartActivityId, signal)
    const fixed = settings(call)
    const { binding } = this.options
    return binding.run(async () => {
      const task = await binding.ordered.captureCurrent(() =>
        binding.store.readMaintenanceTaskPreparation({ taskStartActivityId }),
      )
      if (task.purpose !== 'summary')
        throw new TypeError('Summary runner requires its actual summary task')
      const { events, projection, targets } = await this.summarySource(task, signal)
      const addresses = await binding.ordered.captureCurrent(async () => ({
        raws: await binding.store.readRawRefsBySeqs({
          seqs: projection.nodes.map((node) => rawSeq(node.seq)),
        }),
        instructions: await binding.store.readPayloads({ payloadIds: [task.instructionPayloadId] }),
      }))
      const parts = this.summaryParts(task, events, projection, targets, addresses)
      binding.signal.throwIfAborted()
      throwIfMaintenanceStopped(taskStartActivityId, signal)
      if (this.sender !== undefined)
        throw new Error('Maintenance runner already has an actual task')
      const sender = new MaintenanceCallSender({
        ...this.options,
        taskStartActivityId,
        rawEnd: task.rawEnd,
      })
      this.sender = sender
      let failure: { cause: unknown } | undefined
      try {
        return await this.collectSummary(task, targets, parts, fixed, sender, signal)
      } catch (cause: unknown) {
        failure = { cause }
        throw cause
      } finally {
        try {
          await sender.close()
        } catch (cause: unknown) {
          if (failure !== undefined && failure.cause !== cause)
            throw new AggregateError(
              [failure.cause, cause],
              'Summary collection and actual sender close failed',
              { cause: failure.cause },
            )
          throw cause
        } finally {
          this.sender = undefined
        }
      }
    })
  }

  /** Read-only same-cut summary material; no SQL reservation or source recapture is introduced. */
  private async summarySource(task: SummaryTaskPreparation, signal: AbortSignal) {
    const { binding } = this.options
    const source = this.options.sourceAt(task.rawEnd)
    const events = Object.freeze(source.rawPrefix.slice(0, task.rawEnd))
    if (source.sessionHeader.id !== binding.coordinator.agent.id || events.length !== task.rawEnd)
      throw new Error('Summary source belongs to another task prefix/owner')
    const folded = foldSurface(events, source.projectionDefinitions)
    const surface = Object.freeze({
      rawEnd: task.rawEnd,
      nodes: Object.freeze(
        folded.nodes.map((seq) =>
          Object.freeze({
            seq,
            message: deriveEventMessage(events[seq]!, folded.projectedMessages),
          }),
        ),
      ),
    })
    const projection = projectShutterContext(
      surface,
      source.capture.firstManagedRawBoundary,
      (seq) => readShutterProjectionSource(events[seq]!),
    )
    const targets = await readSummaryPreparationTargets(
      task,
      surface,
      projection,
      events,
      folded.projectedMessages,
      (text, split) => {
        binding.signal.throwIfAborted()
        throwIfMaintenanceStopped(task.taskStartActivityId, signal)
        return measured(this.options.meter.sourceWindows(text, split))
      },
    )
    return { events, projection, targets }
  }

  /** Pure address-to-part validation using this task's already-read source and payloads. */
  private summaryParts(
    task: SummaryTaskPreparation,
    events: FixedSessionSource['rawPrefix'],
    projection: ReturnType<typeof projectShutterContext>,
    targets: readonly PreparationPromptTarget[],
    addresses: { readonly raws: readonly RawRef[]; readonly instructions: readonly PayloadValue[] },
  ): MaintenanceSendPart[] {
    const raws = new Map(addresses.raws.map((raw) => [raw.seq, raw]))
    if (raws.size !== projection.nodes.length)
      throw new Error('Summary input lost its complete actual raw source set')
    const parts: MaintenanceSendPart[] = projection.nodes.map((node) => {
      const raw = raws.get(rawSeq(node.seq))
      const event = events[node.seq]!
      if (
        raw === undefined ||
        raw.activityId > task.basisActivityId ||
        raw.eventType !== event.type ||
        raw.eventHash !== canonicalJsonHash(event).hash
      )
        throw new Error('Summary model node differs from its actual raw identity')
      return { raw }
    })
    const instruction = addresses.instructions[0]
    if (addresses.instructions.length !== 1 || instruction?.payloadId !== task.instructionPayloadId)
      throw new Error('Summary lost its immutable instruction address')
    parts.push(
      {
        local:
          typeof instruction.value === 'string'
            ? instruction.value
            : JSON.stringify(instruction.value),
      },
      { local: preparationPrompt(targets) },
    )
    return parts
  }

  /** A real task owns its frozen I and all model/Native/SQL actual until this returns.
   * CompleteDecision alone atomically accepts choices, plan/evidence and permanent auth;
   * this Runner neither adopts before nor performs an external replacement. */
  runDecision(
    taskStartActivityId: ActivityId,
    original: FixedSessionSource,
    call: MaintenanceCallSettings,
    signal: AbortSignal,
  ): Promise<DecisionCompletion | null> {
    activityId(taskStartActivityId)
    throwIfMaintenanceStopped(taskStartActivityId, signal)
    const fixed = settings(call)
    const { binding } = this.options
    return binding.run(async () => {
      const task = await binding.ordered.captureCurrent(() =>
        binding.store.readMaintenanceTaskPreparation({ taskStartActivityId }),
      )
      if (task.purpose !== 'decision')
        throw new TypeError('Decision runner requires its actual decision task')
      if (original.sessionHeader.id !== binding.coordinator.agent.id)
        throw new Error('Decision original I belongs to another owner')
      // Read only missing immutable texts for summaries completed after capture.
      const available = new Set(original.summaries.map((item) => item.captured.block.blockNumber))
      const payloadIds = [
        ...new Set(
          task.targets
            .filter((t) => !available.has(t.blockNumber))
            .map((t) => t.summary.minimalPayloadId),
        ),
      ]
      const late =
        payloadIds.length === 0
          ? []
          : await binding.ordered.captureCurrent(() => binding.store.readPayloads({ payloadIds }))
      const targets = readDecisionPreparationTargets(
        task,
        original,
        new Map(late.map((item) => [item.payloadId, item.value])),
      )
      const projection = projectShutterContext(
        original.surface,
        original.capture.firstManagedRawBoundary,
        (seq) => readShutterProjectionSource(original.rawPrefix[seq]!),
      )
      const refs = await binding.ordered.captureCurrent(() =>
        binding.store.readRawRefsBySeqs({ seqs: projection.nodes.map((node) => rawSeq(node.seq)) }),
      )
      const raws = new Map(refs.map((raw) => [raw.seq, raw]))
      if (raws.size !== projection.nodes.length)
        throw new Error('Decision actual model input lost its complete raw source set')
      const parts: MaintenanceSendPart[] = projection.nodes.map((node) => {
        const raw = raws.get(rawSeq(node.seq))
        const event = original.rawPrefix[node.seq]!
        if (
          raw === undefined ||
          raw.activityId > task.basisActivityId ||
          raw.eventType !== event.type ||
          raw.eventHash !== canonicalJsonHash(event).hash
        )
          throw new Error('Decision model node differs from its original SQL identity')
        return { raw }
      })
      parts.push({ local: decisionPrompt(targets, task) })
      binding.signal.throwIfAborted()
      throwIfMaintenanceStopped(taskStartActivityId, signal)
      if (this.sender !== undefined)
        throw new Error('Maintenance runner already has an actual task')
      const sender = new MaintenanceCallSender({
        ...this.options,
        taskStartActivityId,
        rawEnd: task.rawEnd,
      })
      this.sender = sender // Only this task's live sender is lent; SQL retains previous calls.
      let failure: { cause: unknown } | undefined
      try {
        return await this.collectDecision(task, targets, original, parts, fixed, sender, signal)
      } catch (cause: unknown) {
        failure = { cause }
        throw cause
      } finally {
        try {
          await sender.close()
        } catch (cause: unknown) {
          if (failure !== undefined && failure.cause !== cause)
            throw new AggregateError(
              [failure.cause, cause],
              'Decision collection and actual sender close failed',
              { cause: failure.cause },
            )
          throw cause
        } finally {
          this.sender = undefined
        }
      }
    })
  }

  /** Every failed model call is still a real response/fee/diagnostic fact. This narrow branch
   * alone selects the existing provider retry policy; IO/source exceptions never enter it. */
  private async request(
    task: MaintenanceTaskPreparation,
    targets: readonly PreparationPromptTarget[] | null,
    sender: MaintenanceCallSender,
    original: MaintenanceSendInput,
    round: number,
    signal: AbortSignal,
  ): Promise<MaintenanceCallResult> {
    const { binding, ctx } = this.options
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    if (round > MAX_MAINTENANCE_ROUNDS) {
      const stage = task.purpose === 'summary' ? '摘要' : '决策'
      throw new MaintenanceTaskFailure(
        task.taskStartActivityId,
        new Error(`${stage}已达到 ${MAX_MAINTENANCE_ROUNDS} 轮上限，仍未取得完整有效的结果`),
        [],
      )
    }
    const policy = ctx.llm.providerRetryPolicy(original.route.provider)
    let input = original
    // Each round owns its own consecutive provider failures. Only a completed response
    // returns to the collector and spends one of the task's content rounds.
    let backoff = policy.initialDelayMs
    for (let retry = 0; ; retry++) {
      const result = await sender.send(input, signal)
      if (result.outcome.kind === 'complete') {
        binding.signal.throwIfAborted()
        throwIfMaintenanceStopped(task.taskStartActivityId, signal)
        return result
      }
      // Sender has joined cleanup and billing. Only its explicit clean-cancelled outcome
      // can certify stopping here; returned errors are interpreted before actor cancellation.
      if (result.outcome.kind === 'cancelled') {
        binding.signal.throwIfAborted()
        if (signal.aborted && result.outcome.secondary.length === 0)
          throw new MaintenanceTaskStopped(task.taskStartActivityId, signal, result.outcome.cause)
        throw new MaintenanceTaskFailure(
          task.taskStartActivityId,
          result.outcome.cause,
          result.outcome.secondary,
        )
      }
      if (task.purpose === 'summary') {
        if (targets === null) throw new Error('Summary failure lost its actual target set')
        await binding.ordered.captureCurrent(() =>
          binding.store.recordSummaryValidation({
            callEndActivityId: result.end.endActivityId,
            diagnostic: JSON.parse(
              canonicalJson({ kind: 'call-failed', outcome: result.response.streamOutcome }),
            ) as JsonValue,
            targets: targets.map((target) => ({
              blockNumber: blockNumber(target.number),
              status: 'rejected',
              reason: null,
            })),
          }),
        )
      }
      const { cause, secondary } = result.outcome
      if (binding.signal.aborted) {
        const errors = [...new Set([cause, ...secondary, binding.signal.reason as unknown])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'Maintenance model failure and Binding shutdown', {
          cause,
        })
      }
      const retryable =
        result.outcome.kind === 'error' &&
        secondary.length === 0 &&
        cause instanceof LlmError &&
        (policy.mode === 'always' ||
          (retry < policy.maxRetries && policy.retryableCodes.includes(cause.failure.code)))
      if (!retryable || signal.aborted)
        throw new MaintenanceTaskFailure(task.taskStartActivityId, cause, secondary)
      const local = Math.min(backoff, policy.maxDelayMs)
      backoff = local * 2
      const jittered = Math.min(
        local * (1 - policy.jitterRatio + 2 * policy.jitterRatio * Math.random()),
        policy.maxDelayMs,
      )
      const retryAfter = cause.failure.providerRetryAfterMs
      if (retryAfter !== undefined && retryAfter > policy.maxDelayMs && policy.mode === 'normal')
        throw new MaintenanceTaskFailure(task.taskStartActivityId, cause, secondary)
      const cancellation = AbortSignal.any([signal, binding.signal])
      try {
        await delay(
          retryAfter !== undefined && retryAfter <= policy.maxDelayMs ? retryAfter : jittered,
          undefined,
          { signal: cancellation },
        )
      } catch (cause: unknown) {
        binding.signal.throwIfAborted()
        // timers/promises has retired its own abortable delay before this rejection; no
        // model/Native/SQL responsibility is reclassified from its error object.
        throwIfMaintenanceStopped(task.taskStartActivityId, signal)
        throw cause
      }
      input = { ...original, baseCallStartActivityId: result.call.startActivityId, parts: [] }
    }
  }

  /** Only this live task retains cumulative records. Each validation has its real call end;
   * only completeSummary atomically installs the full texts/audit/rating/common clock. */
  private async collectSummary(
    task: SummaryTaskPreparation,
    targets: readonly PreparationPromptTarget[],
    root: readonly MaintenanceSendPart[],
    call: MaintenanceCallSettings,
    sender: MaintenanceCallSender,
    signal: AbortSignal,
  ): Promise<SummaryCompletion> {
    const accepted = new Map<number, { value: ValidatedPreparation; validation: ActivityId }>()
    const records: unknown[] = []
    let previous: Recovered = []
    let input: MaintenanceSendInput = { ...call, baseCallStartActivityId: null, parts: root }
    for (let round = 1; ; round++) {
      const requested = targets.filter((target) => !accepted.has(target.number))
      const response = await this.request(task, requested, sender, input, round, signal)
      const decoded = readMaintenanceResponse(response.response)
      if (decoded.assembledResponse === null || decoded.retainedToolCalls === null)
        throw new Error('Successful summary call lost its complete response source')
      const normal = decoded.assembledResponse
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      const parsed = parsePreparationJson(normal)
      const limited = decoded.streamOutcome.finish?.kind === 'max-tokens'
      records.push(...parsed.records)
      const result = diagnosePreparationBatch(
        records,
        targets,
        [...accepted.values()].map((item) => item.value),
      )
      const completed = new Map(result.blocks.map((value) => [value.number, value]))
      const progress = summaryProgress(previous, result.recovered)
      previous = result.recovered
      const validation = await this.options.binding.ordered.captureCurrent(() =>
        this.options.binding.store.recordSummaryValidation({
          callEndActivityId: response.end.endActivityId,
          diagnostic: {
            parser: parsed.issue ?? null,
            diagnostics: result.diagnostics,
            ignoredToolCalls: decoded.retainedToolCalls!.length,
          } as unknown as JsonValue,
          targets: (result.action === 'retry-batch' ? targets : requested).map((target) => ({
            blockNumber: blockNumber(target.number),
            status:
              result.action === 'retry-batch'
                ? 'retry-batch'
                : completed.has(target.number)
                  ? 'accepted'
                  : progress.has(target.number)
                    ? 'partial'
                    : 'rejected',
            reason: result.diagnostics.filter(
              (issue) => issue.block === undefined || issue.block === target.number,
            ) as unknown as JsonValue,
          })),
        }),
      )
      this.options.binding.signal.throwIfAborted()
      throwIfMaintenanceStopped(task.taskStartActivityId, signal)
      if (result.action === 'retry-batch') {
        accepted.clear()
        records.length = 0
        previous = []
        input = this.restartSummaryInput(call, root, result)
        continue
      }
      for (const value of result.blocks)
        accepted.set(value.number, { value, validation: validation.validationActivityId })
      const remaining = targets.filter((target) => !accepted.has(target.number))
      if (remaining.length === 0) return this.completeSummary(task, targets, accepted)
      const feedback = summaryFeedback(result, accepted, remaining, limited)
      if (limited) {
        if (progress.size === 0 && completed.size === 0)
          throw new MaintenanceTaskFailure(
            task.taskStartActivityId,
            LlmError.fromFailure({
              message: 'Maintenance output limit reached without recoverable record data',
              code: 'MAX_TOKENS',
            }),
            [],
          )
        input = { ...call, baseCallStartActivityId: null, parts: [...root, feedback] }
      } else {
        if (decoded.replayMessage === null)
          throw new MaintenanceTaskFailure(
            task.taskStartActivityId,
            LlmError.fromFailure({
              message: 'Incomplete summary response cannot be replayed for repair',
              code: 'PROVIDER',
            }),
            [],
          )
        const denied = this.deniedSummaryTools(decoded.replayMessage)
        input = {
          ...call,
          baseCallStartActivityId: response.call.startActivityId,
          parts: [{ replayEndActivityId: response.end.endActivityId }, ...denied, feedback],
        }
      }
    }
  }

  /** Pure full-batch feedback; the caller has already discarded its transient records. */
  private restartSummaryInput(
    call: MaintenanceCallSettings,
    root: readonly MaintenanceSendPart[],
    result: ReturnType<typeof diagnosePreparationBatch>,
  ): MaintenanceSendInput {
    const findings = result.diagnostics
      .filter((issue) => issue.action === 'retry-batch')
      .map(({ code, message }) => ({ code, message }))
    return {
      ...call,
      baseCallStartActivityId: null,
      parts: [
        ...root,
        {
          local:
            `The entire previous preparation attempt was discarded: ${JSON.stringify(findings)}
Restart every requested block from the original source context. No results or partial records from that attempt are ` +
            'retained. Complete every requested block in the required JSON records output. Do not call tools.',
        },
      ],
    }
  }

  /** The existing completeSummary transaction alone installs all accepted result facts. */
  private completeSummary(
    task: SummaryTaskPreparation,
    targets: readonly PreparationPromptTarget[],
    accepted: ReadonlyMap<number, { value: ValidatedPreparation; validation: ActivityId }>,
  ): Promise<SummaryCompletion> {
    return this.options.binding.ordered.captureCurrent(() =>
      this.options.binding.store.completeSummary({
        batchStartActivityId: task.taskStartActivityId,
        results: targets.map((target) => {
          const item = accepted.get(target.number)!
          const value = item.value
          return {
            blockNumber: blockNumber(value.number),
            acceptedAtValidationActivityId: item.validation,
            reduced: value.reduced,
            minimal: value.minimal,
            retentionLevel: value.rating.retentionLevel as 0 | 1 | 2 | 3 | 4,
            audit: value.audit,
          }
        }),
      }),
    )
  }

  /** Render real rejected tool calls into ordinary repair feedback; never execute them. */
  private deniedSummaryTools(
    replay: NonNullable<ReturnType<typeof readMaintenanceResponse>['replayMessage']>,
  ): MaintenanceSendPart[] {
    return replay.content
      .filter((part) => part.type === 'tool-call')
      .map(
        (part) =>
          ({
            local: createToolResultMessage({
              callId: part.id,
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'This preparation task permits only normal JSON output. No tool was executed.',
                },
              ],
            }),
          }) as MaintenanceSendPart,
      )
  }

  /** Task-local choices preserve complete valid submissions, never authorization. Every
   * reply already has its own end and independent accepted fees before it reaches here. */
  private async collectDecision(
    task: DecisionTaskPreparation,
    targets: readonly DecisionPromptTarget[],
    original: FixedSessionSource,
    root: readonly MaintenanceSendPart[],
    call: MaintenanceCallSettings,
    sender: MaintenanceCallSender,
    signal: AbortSignal,
  ): Promise<DecisionCompletion | null> {
    const accepted = new Map<number, DecisionProposal>()
    let input: MaintenanceSendInput = { ...call, baseCallStartActivityId: null, parts: root }
    for (let round = 1; ; round++) {
      const response = await this.request(task, null, sender, input, round, signal)
      const decoded = readMaintenanceResponse(response.response)
      if (decoded.assembledResponse === null || decoded.retainedToolCalls === null)
        throw new Error('Successful decision call lost its actual complete response source')
      const limited = decoded.streamOutcome.finish?.kind === 'max-tokens'
      const submissions = readDecisionSubmissions(decoded.assembledResponse, limited)
      const previous = accepted.size
      const feedback = acceptDecisionEntries(submissions.entries, targets, accepted)
      this.options.binding.signal.throwIfAborted()
      throwIfMaintenanceStopped(task.taskStartActivityId, signal)
      const remaining = targets.filter((target) => !accepted.has(target.number))
      if (remaining.length === 0)
        return this.completeDecision(
          task,
          targets.map((target) => accepted.get(target.number)!),
          original,
          response.end.endActivityId,
          signal,
        )
      if (limited && accepted.size === previous)
        throw new MaintenanceTaskFailure(
          task.taskStartActivityId,
          LlmError.fromFailure({
            message: 'Maintenance output limit reached without a complete new block submission',
            code: 'MAX_TOKENS',
          }),
          [],
        )
      const missing: MaintenanceSendPart = {
        local:
          'Submit only the remaining blocks: ' +
          `${JSON.stringify(remaining.map((target) => ({ id: target.number, hash: target.hash.slice(0, 8) })))}. Accepted ` +
          `blocks: ${JSON.stringify([...accepted.keys()])}. Do not resubmit accepted blocks.`,
      }
      const hasTools = decoded.retainedToolCalls.length > 0
      const report = {
        local: [
          limited
            ? 'The previous response reached its output limit.'
            : 'The decision set is incomplete.',
          submissions.issue,
          hasTools ? 'No tools were executed. Do not call tools.' : undefined,
          ...feedback,
          'Return only the missing or corrected decisions as JSON.',
        ]
          .filter(Boolean)
          .join(' '),
      }
      input =
        limited || decoded.replayMessage === null || hasTools
          ? { ...call, baseCallStartActivityId: null, parts: [...root, report, missing] }
          : {
              ...call,
              baseCallStartActivityId: response.call.startActivityId,
              parts: [{ replayEndActivityId: response.end.endActivityId }, report, missing],
            }
    }
  }

  /** Final D retains original samples/I. Native calculations leave Ordered; short source
   * capture fixes b_E, and completed acceptance rechecks current membership. A legal exit
   * returns null without a decision/auth fact; the real model end and fees remain accepted. */
  private async completeDecision(
    task: DecisionTaskPreparation,
    choices: readonly DecisionProposal[],
    original: FixedSessionSource,
    callEndActivityId: ActivityId,
    signal: AbortSignal,
  ): Promise<DecisionCompletion | null> {
    const { binding, meter } = this.options
    const byNumber = new Map(
      original.capture.blocks.map((value) => [value.block.blockNumber, value]),
    )
    const samples = new Map(task.targets.map((target) => [target.blockNumber, target.sample]))
    const D = choices.filter(
      (choice) =>
        choice.targetRepresentation !== samples.get(choice.blockNumber)!.sourceRepresentation,
    )
    if (D.length === 0)
      return binding.ordered.captureCurrent(async () => {
        if (!(await this.currentDecisionTargets(task))) return null
        return binding.store.completeDecision({
          taskStartActivityId: task.taskStartActivityId,
          callEndActivityId,
          choices,
          plan: null,
          economics: null,
        })
      })
    // Only final D needs both late summary texts. Its immutable SQL summary/rating addresses
    // stay those of the original task; original I/source knowledge never changes.
    const numbers = new Set(D.map((choice) => choice.blockNumber))
    const late = task.targets.filter(
      (target) =>
        numbers.has(target.blockNumber) && byNumber.get(target.blockNumber)!.block.summary === null,
    )
    const payloadIds = [
      ...new Set(
        late.flatMap((target) => [
          target.summary.reducedPayloadId,
          target.summary.minimalPayloadId,
        ]),
      ),
    ]
    const payloads =
      payloadIds.length === 0
        ? []
        : await binding.ordered.captureCurrent(() => binding.store.readPayloads({ payloadIds }))
    const texts = new Map(payloads.map((value) => [value.payloadId, value.value]))
    const hypotheses: readonly FixedSourceSummary[] = Object.freeze(
      late.map((target) => {
        const reduced = texts.get(target.summary.reducedPayloadId)
        const minimal = texts.get(target.summary.minimalPayloadId)
        if (typeof reduced !== 'string' || typeof minimal !== 'string')
          throw new Error('Decision first summary lost its immutable accepted texts')
        return Object.freeze({
          captured: byNumber.get(target.blockNumber)!,
          prepared: Object.freeze({
            summary: target.summary,
            rating: target.rating,
            reduced,
            minimal,
          }),
        })
      }),
    )
    const planInput = assembleFixedContextPlanInput(
      original,
      D.map((choice) => {
        if (choice.targetRepresentation === 'raw')
          throw new Error('A real downgrade cannot target raw')
        return {
          captured: byNumber.get(choice.blockNumber)!,
          targetRepresentation: choice.targetRepresentation,
          ...(choice.text === undefined ? {} : { distilledText: choice.text }),
        }
      }),
      hypotheses,
    )
    // Late payload SQL has succeeded and no plan Native IO has been issued yet.
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    const cancellation = AbortSignal.any([signal, binding.signal])
    const plan = await measured(inspectFixedContextPlan(planInput, meter, cancellation))
    if (plan.inputTokens !== task.context.inputTokens)
      throw new Error('Actual decision plan differs from original m_I input length')
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    const proposals = await this.measuredChoices(
      planInput,
      choices,
      task,
      plan.planTokens,
      cancellation,
    )
    cancellation.throwIfAborted()
    return this.completeDecisionEconomics(
      task,
      proposals,
      planInput,
      plan,
      callEndActivityId,
      signal,
      cancellation,
    )
  }

  /** No writes. Attach the two readings to the exact task-local choice before SQL capture. */
  private async measuredChoices(
    input: ReturnType<typeof assembleFixedContextPlanInput>,
    choices: readonly DecisionProposal[],
    task: DecisionTaskPreparation,
    planTokens: number,
    signal: AbortSignal,
  ): Promise<readonly DecisionChoice[]> {
    if (!choices.some((choice) => choice.text !== undefined)) return choices
    const hidden = new Map(
      task.targets
        .filter(({ sample }) => sample.contextMeasurementActivityId === task.context.activityId)
        .map(({ sample }) => [sample.blockNumber, sample.hiddenContextTokens]),
    )
    const readings = await measured(
      measureDistillations(input, planTokens, hidden, this.options.meter, signal),
    )
    return choices.map(({ text, ...choice }) => {
      if (text === undefined) return choice
      const distillation = readings.get(choice.blockNumber)
      if (!distillation || distillation.text !== text)
        throw new Error('Missing measurement for the selected distillation')
      return { ...choice, distillation }
    })
  }

  /** Pure roots and explicit cold addresses from the action's one economic source set. */
  private decisionAddresses(sources: DecisionEconomicSources) {
    const roots = [
      ...new Set(
        sources.cache.routes
          .flatMap((route) =>
            route.alternatives.flatMap((value) =>
              value.source.kind === 'call' ? [value.source.callStartActivityId] : [],
            ),
          )
          .concat(
            sources.tier.previewSource?.reference.kind === 'call'
              ? [sources.tier.previewSource.reference.callStartActivityId]
              : [],
          ),
      ),
    ]
    const payloadIds = [
      ...new Set(
        sources.inputs.flatMap((source) =>
          source.purpose === 'foreground'
            ? source.inputOverridePayloadId === null
              ? []
              : [source.inputOverridePayloadId]
            : source.parts.flatMap((part) => ('payloadId' in part ? [part.payloadId] : [])),
        ),
      ),
    ]
    const endActivityIds = [
      ...new Set(
        sources.inputs.flatMap((source) =>
          source.purpose === 'foreground'
            ? []
            : source.parts.flatMap((part) =>
                'replayEndActivityId' in part ? [part.replayEndActivityId] : [],
              ),
        ),
      ),
    ]
    return { roots, payloadIds, endActivityIds }
  }

  /** Fixed-source calculations and addressed immutable reads run outside Ordered. Only the
   * final source qualification/commit is queued; null means a real dependency ceased to qualify. */
  private async completeDecisionEconomics(
    task: DecisionTaskPreparation,
    choices: readonly DecisionChoice[],
    planInput: ReturnType<typeof assembleFixedContextPlanInput>,
    plan: Awaited<ReturnType<typeof inspectFixedContextPlan>>,
    callEndActivityId: ActivityId,
    signal: AbortSignal,
    cancellation: AbortSignal,
  ): Promise<DecisionCompletion | null> {
    const { binding, meter } = this.options
    const captured = await binding.ordered.captureCurrent(() =>
      this.readDecisionSources(task, choices, callEndActivityId, plan.planTokens, signal),
    )
    if (captured === null) return null
    const { sources, liveReferences } = captured
    const { roots, payloadIds, endActivityIds } = this.decisionAddresses(sources)
    const payloads = payloadIds.length === 0 ? [] : await binding.store.readPayloads({ payloadIds })
    const replays =
      endActivityIds.length === 0
        ? []
        : await binding.store.readMaintenanceReplays({ endActivityIds })
    // Pure cut selection: R/Z/base graph growth must not become a call-argument limit.
    let sourceRawEnd = task.rawEnd
    for (const input of sources.inputs) if (input.rawEnd > sourceRawEnd) sourceRawEnd = input.rawEnd
    const source = this.options.sourceAt(rawCut(sourceRawEnd))
    const rebuilt = reconstructCallInputs(sources, roots, source, payloads, replays)
    // All source/address SQL succeeded; stopping here cannot reclassify issued Native IO.
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    const economics = await measured(
      measureDecisionEconomicEvidence(
        planInput,
        plan,
        sources,
        liveReferences,
        rebuilt,
        meter,
        cancellation,
      ),
    )
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    return binding.ordered.captureCurrent(async () => {
      binding.signal.throwIfAborted()
      throwIfMaintenanceStopped(task.taskStartActivityId, signal)
      const current = await this.readDecisionSources(
        task,
        choices,
        callEndActivityId,
        plan.planTokens,
        signal,
      )
      if (current === null || !this.sameComparisonSources(captured, current, plan)) return null
      // Native encoded the SAME I/references. Adopt current economic sources at this real
      // commit position; all monetary/price/quality arithmetic is recomputed by the writer.
      // Neither old prices/fees nor I/plan identities are rewritten or reused as new facts.
      return binding.store.completeDecision({
        taskStartActivityId: task.taskStartActivityId,
        callEndActivityId,
        choices,
        plan,
        economics: {
          ...economics,
          basisActivityId: current.sources.basisActivityId,
          liveReferences: current.liveReferences,
        },
      })
    })
  }

  /** Current candidate identity is a dependency, not a new completion fact. Corrupt source
   * rows still fail in the domain reader; legitimate exits cannot authorize an old plan. */
  private async currentDecisionTargets(task: DecisionTaskPreparation): Promise<boolean> {
    const current = await this.options.binding.store.readPrecheckTargets({
      contextMeasurementActivityId: task.context.activityId,
      purpose: 'economic',
    })
    if (current.purpose !== 'economic')
      throw new Error('Decision lost its current candidate domain')
    if (current.quality.baseline === null)
      throw new Error('Decision lost its actual quality baseline')
    if (current.quality.baseline.activityId !== task.context.baselineMeasurementActivityId)
      return false
    const samples = new Map(
      current.candidates.map((item) => [
        item.block.block.blockNumber,
        item.interval.sample.activityId,
      ]),
    )
    return task.targets.every(
      (target) => samples.get(target.blockNumber) === target.sample.activityId,
    )
  }

  /** One short SQL view fixes actual owner participation, original prices and economic
   * sources. Addressed immutable body reads and Native comparisons follow outside this view. */
  private async readDecisionSources(
    task: DecisionTaskPreparation,
    choices: readonly DecisionChoice[],
    callEndActivityId: ActivityId,
    planInputTokens: number,
    signal: AbortSignal,
  ) {
    const { binding } = this.options
    if (!(await this.currentDecisionTargets(task))) return null
    // The original I is already fixed. Live participation belongs to this actual action,
    // after prior queued work, so a real intervening first pull is never excluded.
    const views = this.options
      .readLiveReferences()
      .map((owner) => owner.readReference())
      .filter((value) => value !== undefined)
    if (
      views.length > 2 ||
      new Set(views.map((view) => view.startActivityId)).size !== views.length
    )
      throw new Error('Final decision has contradictory live execution owners')
    const liveReferences = Object.freeze(
      views.map((view) =>
        Object.freeze({
          startActivityId: view.startActivityId,
          participation:
            view.participation === 'observed-pull' ? ('pulled' as const) : ('unpulled' as const),
        }),
      ),
    )
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(task.taskStartActivityId, signal)
    const sources = await binding.store.captureDecisionEconomics({
      taskStartActivityId: task.taskStartActivityId,
      callEndActivityId,
      choices,
      planInputTokens,
      liveReferences,
    })
    return { sources, liveReferences }
  }

  /** Pure reuse proof for completed Native values only. The entire consumed source graph,
   * cache alternatives/qualification, preview, original I and live evidence must match.
   * Only economic adoption position may advance; prices/H/J/quality are writer inputs, not
   * encoded messages. Changed comparison material is left uncommitted, never filled unknown. */
  private sameComparisonSources(
    before: NonNullable<Awaited<ReturnType<MaintenanceRunner['readDecisionSources']>>>,
    after: NonNullable<Awaited<ReturnType<MaintenanceRunner['readDecisionSources']>>>,
    plan: Awaited<ReturnType<typeof inspectFixedContextPlan>>,
  ): boolean {
    const old = detachDecisionReadSet(before.sources, plan, before.liveReferences)
    const current = detachDecisionReadSet(after.sources, plan, after.liveReferences)
    const { basisActivityId: _oldBasis, ...prior } = old.fixed
    const { basisActivityId: _currentBasis, ...next } = current.fixed
    return (
      canonicalJson(prior) === canonicalJson(next) &&
      canonicalJson(old.live) === canonicalJson(current.live)
    )
  }
}
