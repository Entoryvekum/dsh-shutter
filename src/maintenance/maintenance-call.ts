import type { EffortMapping } from '../call/reasoning-effort.js'
import { readCallComparisonSources } from '../call/call-reference-reading.js'
import { providerQuantities } from '../call/provider-usage.js'
import { hasSortedEnumerableKeys } from '../validation.js'
import type { Context } from '@deepseek-ai/cordis'
import * as llm from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Binding } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import type { ActivityId, RawCut } from '../storage/primitives.js'
import type {
  CallEnd,
  CallStart,
  MaintenanceInputPart,
  MaintenanceResponse,
  CallReferenceCapture,
} from '../storage/accounting/call-types.js'
import type { RawRef } from '../storage/core/source-types.js'
import type { RouteIdentity } from '../storage/accounting/economic-model.js'
import type { PriceRuleInput } from '../storage/accounting/economic-model.js'
import { activityId, rawCut } from '../storage/primitives.js'
import { validatePriceRuleInput } from '../storage/accounting/price-rule.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import {
  assembleMaintenanceInput,
  reconstructCallInputs,
} from '../call/call-input-reconstruction.js'
import type {
  CallInputMaterial,
  RebuiltCallInput,
  ResolvedRequestInputPart,
} from '../call/call-input-reconstruction.js'
import {
  measureActualCallInput,
  sameActualCallReferences,
} from '../measurement/actual-call-input-reading.js'
import type {
  ActualCallInputReading,
  ActualReferenceOwner,
} from '../measurement/actual-call-input-reading.js'
import type { ForegroundLiveReference } from '../source/foreground-source-owner.js'
import { measureCallOutput } from '../measurement/call-output-readings.js'
import {
  captureRequestControls,
  captureMeterControls,
  fixMeterSource,
  createRequestControlOverrides,
  partitionRequestControlOverrides,
} from '../call/request-controls.js'
import type { RequestControls } from '../call/request-controls.js'
import { fixLocalRequestPart, fixRequestMessages } from '../call/request-message.js'
import type { LocalRequestPart } from '../call/request-message.js'
import {
  MaintenanceResponseAssembler,
  readMaintenanceStreamOutcome,
} from './maintenance-response.js'
import { throwIfMaintenanceStopped } from './maintenance-task-stop.js'
import type { MaintenanceTermination } from './maintenance-response.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import type { MeterOperation } from '../measurement/types.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'

export type MaintenanceSendPart =
  | { readonly raw: RawRef }
  | { readonly local: LocalRequestPart }
  | { readonly replayEndActivityId: ActivityId }
export interface MaintenanceSendInput {
  readonly route: RouteIdentity
  readonly price: PriceRuleInput
  readonly controls: RequestControls
  readonly baseCallStartActivityId: ActivityId | null
  readonly parts: readonly MaintenanceSendPart[]
}
export interface MaintenanceCallResult {
  readonly call: CallStart
  readonly end: CallEnd
  readonly input: RebuiltCallInput
  readonly response: MaintenanceResponse
  /** Actual model/transport errors remain transient objects, separate from safe saved JSON. */
  readonly outcome:
    | { readonly kind: 'complete' }
    | {
        readonly kind: 'error' | 'cancelled'
        readonly cause: unknown
        readonly secondary: readonly unknown[]
      }
}
export interface MaintenanceCallSenderOptions {
  readonly effortMapping?: EffortMapping | undefined
  readonly ctx: Context
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
  readonly taskStartActivityId: ActivityId
  readonly rawEnd: RawCut
  /** Pure lexical read from the already registered, retained source execution. */
  readonly sourceAt: (rawEnd: RawCut) => CallInputMaterial
  readonly readLiveReferences: () => readonly ActualReferenceOwner[]
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
/** Pure ingress. structuredClone retains nested tool-schema key order; canonical JSON only validates. */
function prepare(input: MaintenanceSendInput): MaintenanceSendInput {
  canonicalJson(input)
  const fixed = structuredClone(input)
  if (!hasSortedEnumerableKeys(fixed, 'baseCallStartActivityId,controls,parts,price,route')) {
    throw new TypeError('Invalid maintenance send input')
  }
  validatePriceRuleInput(fixed.price)
  if (
    fixed.route === null ||
    !hasSortedEnumerableKeys(fixed.route, 'model,provider') ||
    typeof fixed.route.provider !== 'string' ||
    fixed.route.provider.length === 0 ||
    typeof fixed.route.model !== 'string' ||
    fixed.route.model.length === 0
  ) {
    throw new TypeError('Invalid maintenance send route')
  }
  // The control codec admits purpose strings; SDK's default type parameter only lists
  // purposes augmented by the importing application. No value is changed by this bridge.
  captureRequestControls({ ...fixed.controls, ...fixed.route } as FixedSourceRequestControls)
  if (fixed.baseCallStartActivityId !== null) activityId(fixed.baseCallStartActivityId)
  if (!Array.isArray(fixed.parts)) throw new TypeError('Maintenance send requires ordered parts')
  for (const part of fixed.parts) {
    if (part === null || typeof part !== 'object' || Object.keys(part).length !== 1) {
      throw new TypeError('Maintenance send part requires one source')
    }
    if ('raw' in part) {
      canonicalJson(part.raw)
      activityId(part.raw.activityId)
    } else if ('local' in part) fixLocalRequestPart(part.local)
    else if ('replayEndActivityId' in part) activityId(part.replayEndActivityId)
    else throw new TypeError('Unknown maintenance send part')
  }
  return freeze(fixed)
}
/** Join transient native IO before interpreting waiter cancellation. Independent result/exit
 * causes both survive; an actual rejection is always fatal, even if it is Binding's reason. */
async function measurement<T>(
  operation: MeterOperation<T>,
): Promise<{ result: T } | { cause: unknown }> {
  const value = await operation.then(
    (result) => ({ result }),
    (cause) => ({ cause: cause as unknown }),
  )
  try {
    await operation.actual
  } catch (cause: unknown) {
    if ('cause' in value && value.cause !== cause) {
      throw new AggregateError(
        [value.cause, cause],
        'Maintenance measurement result and actual exit failed',
        {
          cause: value.cause,
        },
      )
    }
    throw cause
  }
  return value
}

type StartedCall = { readonly call: CallStart; readonly reading: ActualCallInputReading }
type ResolvedParts = {
  readonly stored: readonly MaintenanceInputPart[]
  readonly resolved: readonly ResolvedRequestInputPart[]
}
type GenerationOptions = Parameters<SessionStore['beginMaintenanceCall']>[0]['generationOptions']

interface InvocationInput {
  readonly actual: RebuiltCallInput
  readonly generationOptions: GenerationOptions
  readonly signal: AbortSignal
  readonly request: GenerateOptions
  readonly assembler: MaintenanceResponseAssembler
}

/** These are only one execute invocation's original locals, never another execution owner. */
interface CallExecution {
  iterator: AsyncGenerator<StreamChunk> | undefined
  started: Promise<StartedCall> | undefined
  failure: { cause: unknown } | undefined
  publicFailure: { cause: unknown } | undefined
  cancelledAtBoundary: boolean
  readonly observedErrors: Set<unknown>
}

/** Pure failure collection preserves the first cause and distinct later diagnostics. */
function failed(execution: CallExecution, cause: unknown): void {
  if (execution.failure === undefined) execution.failure = { cause }
  else if (cause !== execution.failure.cause) execution.observedErrors.add(cause)
}

/** Cancellation is a caller intent at this public boundary, not downstream exit proof.
 * Independent model/return errors remain errors; our issued return is always joined. */
function cancelled(execution: CallExecution, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    execution.cancelledAtBoundary &&
    execution.failure === undefined &&
    execution.observedErrors.size === 0 &&
    (execution.publicFailure === undefined || execution.publicFailure.cause === signal.reason)
  )
}

/** An IO/SQL settlement failure retains the original model error and independent diagnostics. */
function rejectSettlement(execution: CallExecution, cause: unknown): never {
  const errors = [
    ...new Set([
      ...(execution.failure === undefined ? [] : [execution.failure.cause]),
      ...execution.observedErrors,
      cause,
    ]),
  ]
  if (errors.length === 1) throw errors[0]
  throw new AggregateError(errors, 'Maintenance call and settlement failed', {
    cause: execution.failure === undefined ? cause : execution.failure.cause,
  })
}

/** One real task's sender. Only the previous actual input is cached for repair/retry; complete
 * input/response history remains SQL-addressed. No foreground frame, SDK attempt or raw is minted.
 * Lifetime belongs to the outer registered task/source execution, not a new service or lock. */
export class MaintenanceCallSender implements ActualReferenceOwner {
  private active: Promise<MaintenanceCallResult> | undefined
  private previous: { readonly call: CallStart; readonly input: RebuiltCallInput } | undefined
  private reference: Omit<ForegroundLiveReference, 'participation'> | undefined
  private pullObserved: boolean | null = false
  private closing: Promise<void> | undefined

  constructor(private readonly options: MaintenanceCallSenderOptions) {
    activityId(options.taskStartActivityId)
    rawCut(options.rawEnd)
    options.binding.ordered.assertOutsideExecution()
    // Fix this execution's owners/callables before any await; the lexical source's receiver
    // remains its original options object, while later container assignment cannot replace it.
    const sourceAt = options.sourceAt
    const readLive = options.readLiveReferences
    this.options = Object.freeze({
      ctx: options.ctx,
      binding: options.binding,
      meter: options.meter,
      effortMapping: options.effortMapping,
      taskStartActivityId: options.taskStartActivityId,
      rawEnd: options.rawEnd,
      sourceAt: (cut: RawCut) => Reflect.apply(sourceAt, options, [cut]) as CallInputMaterial,
      readLiveReferences: () =>
        Reflect.apply(readLive, options, []) as readonly ActualReferenceOwner[],
    })
  }

  /** Pure live view of this exact active call; SQL retains all completed references. */
  readReference(): ForegroundLiveReference | undefined {
    if (this.reference === undefined || this.pullObserved === null) return undefined
    return Object.freeze({
      ...this.reference,
      participation: this.pullObserved ? 'observed-pull' : 'unpulled',
    })
  }

  /** Seal this task-local sender and join its actual last call before releasing the one cached
   * complete input. This neither cancels model IO nor closes/retires Binding/SQL or a SourcePin. */
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      try {
        await this.active
      } finally {
        this.previous = undefined
      }
    })())
  }

  /** Register before source reads or middleware. The returned Promise is actual execution;
   * a caller wanting a cancellable wait must use waitForExecution outside this responsibility. */
  send(original: MaintenanceSendInput, signal: AbortSignal): Promise<MaintenanceCallResult> {
    const input = prepare(original)
    if (this.closing !== undefined) throw new Error('Maintenance task sender is closed')
    if (this.active !== undefined) throw new Error('Maintenance task already has an active call')
    if (
      input.baseCallStartActivityId !== null &&
      input.baseCallStartActivityId !== this.previous?.call.startActivityId
    ) {
      throw new Error("Maintenance base is not this task sender's previous actual input")
    }
    throwIfMaintenanceStopped(this.options.taskStartActivityId, signal)
    this.pullObserved = false
    const actual = this.options.binding.run(() => this.execute(input, signal))
    this.active = actual
    const retire = () => {
      if (this.active === actual) this.active = undefined
      this.reference = undefined
    }
    void actual.then(retire, retire)
    return actual
  }

  /** Only immutable explicit addresses are read here. SQL proves each raw identity, while the
   * sole same-cut builder proves its actual public projection. Replays cannot be supplied as bodies. */
  private async resolveParts(parts: readonly MaintenanceSendPart[]): Promise<ResolvedParts> {
    const { binding } = this.options
    const seqs = [...new Set(parts.flatMap((part) => ('raw' in part ? [part.raw.seq] : [])))]
    const ids = [
      ...new Set(
        parts.flatMap((part) => ('replayEndActivityId' in part ? [part.replayEndActivityId] : [])),
      ),
    ]
    const sources = await binding.ordered.captureCurrent(async () => ({
      raws: seqs.length === 0 ? [] : await binding.store.readRawRefsBySeqs({ seqs }),
      replays:
        ids.length === 0 ? [] : await binding.store.readMaintenanceReplays({ endActivityIds: ids }),
    }))
    const raws = new Map(sources.raws.map((raw) => [raw.seq, raw]))
    const replays = new Map(
      sources.replays.map((replay) => [replay.endActivityId, replay.replayMessage]),
    )
    const stored: MaintenanceInputPart[] = []
    const resolved: ResolvedRequestInputPart[] = []
    for (const part of parts) {
      if ('raw' in part) {
        const raw = raws.get(part.raw.seq)
        if (raw === undefined || canonicalJson(raw) !== canonicalJson(part.raw)) {
          throw new Error('Maintenance raw source differs from its actual SQL identity')
        }
        stored.push({ sourceEventActivityId: raw.activityId })
        resolved.push({ raw })
      } else if ('local' in part) {
        const local = fixLocalRequestPart(part.local)
        stored.push({ payload: local })
        resolved.push({ local })
      } else {
        const replay = replays.get(part.replayEndActivityId)
        if (replay === undefined || replay === null) {
          throw new Error('Maintenance input requires the actual accepted replay message')
        }
        stored.push({ responseEndActivityId: part.replayEndActivityId })
        resolved.push({ replay: fixRequestMessages([replay])[0]! })
      }
    }
    return { stored, resolved }
  }

  /** Immutable addressed payload/replay reads and pure original-prefix reconstruction.
   * The retained task source owns this IO; no Ordered action waits for it. */
  private async rebuildReferences(references: CallReferenceCapture) {
    const { binding, sourceAt } = this.options
    const roots = [
      ...new Set([
        ...(references.cache.kind === 'call' ? [references.cache.callStartActivityId] : []),
        ...(references.hot.kind === 'call' ? [references.hot.callStartActivityId] : []),
      ]),
    ]
    const payloadIds = [
      ...new Set(
        references.inputs.flatMap((source) =>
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
        references.inputs.flatMap((source) =>
          source.purpose === 'foreground'
            ? []
            : source.parts.flatMap((part) =>
                'replayEndActivityId' in part ? [part.replayEndActivityId] : [],
              ),
        ),
      ),
    ]
    const payloads = payloadIds.length === 0 ? [] : await binding.store.readPayloads({ payloadIds })
    const replays =
      endActivityIds.length === 0
        ? []
        : await binding.store.readMaintenanceReplays({ endActivityIds })
    let sourceRawEnd = this.options.rawEnd
    for (const input of references.inputs)
      if (input.rawEnd > sourceRawEnd) sourceRawEnd = input.rawEnd
    return reconstructCallInputs(
      references,
      roots,
      sourceAt(rawCut(sourceRawEnd)),
      payloads,
      replays,
    )
  }

  /** Only begin's original transaction proves call/cache identity. Fix input once, calculate
   * outside Ordered, then revalidate the narrow source/qualification read set at actual adoption.
   * Changed references repeat a pure comparison, never a model call or a task identity. */
  private async start(
    input: MaintenanceSendInput,
    actual: RebuiltCallInput,
    parts: readonly MaintenanceInputPart[],
    generationOptions: GenerationOptions,
  ): Promise<StartedCall> {
    const { binding, meter } = this.options
    const captureReferences = () =>
      readCallComparisonSources({
        store: binding.store,
        liveOwners: this.options.readLiveReferences,
        route: input.route,
        price: input.price,
        signal: binding.signal,
      })
    let sources = await binding.ordered.captureCurrent(captureReferences)
    for (;;) {
      const { references, owners } = sources
      const rebuilt = await this.rebuildReferences(references)
      const measured = await measurement(
        measureActualCallInput(
          actual,
          references,
          rebuilt,
          owners.map((view) => ({ readReference: () => view })),
          meter,
          binding.signal,
        ),
      )
      if ('cause' in measured) throw measured.cause
      const reading = measured.result
      const accepted = await binding.ordered.captureCurrent(async () => {
        const current = await captureReferences()
        if (!sameActualCallReferences(references, current.references, owners, current.owners))
          return { kind: 'changed' as const, sources: current }
        const call = await binding.store.beginMaintenanceCall({
          taskStartActivityId: this.options.taskStartActivityId,
          route: input.route,
          price: input.price,
          generationOptions,
          baseCallStartActivityId: input.baseCallStartActivityId,
          parts,
          cacheInput: reading.cacheInput,
        })
        // This transient view refers only to the exact committed start, never another done flag.
        this.reference = Object.freeze({
          ...call,
          input: freeze({
            provider: input.route.provider,
            model: input.route.model,
            ...input.controls,
            messages: actual.messages,
          }) as Readonly<GenerateOptions>,
          inputTokens: reading.inputTokens,
        })
        return { kind: 'started' as const, call }
      })
      if (accepted.kind === 'started') return { call: accepted.call, reading }
      sources = accepted.sources
    }
  }

  /** Pure same-cut assembly runs at the original point after resolveParts, without new IO. */
  private prepareInvocation(
    input: MaintenanceSendInput,
    parts: ResolvedParts,
    caller: AbortSignal,
  ): InvocationInput {
    const { binding } = this.options
    const source = this.options.sourceAt(this.options.rawEnd)
    const { messages, logged } = assembleMaintenanceInput(
      source,
      this.options.rawEnd,
      input.baseCallStartActivityId === null ? [] : this.previous!.input.messages,
      parts.resolved,
    )
    const options = { ...input.controls, ...input.route } as FixedSourceRequestControls
    const fixed = fixMeterSource(options, logged, this.options.effortMapping)
    const actual = freeze({ messages, controls: captureMeterControls(fixed) })
    const overrides = partitionRequestControlOverrides(createRequestControlOverrides(fixed))
    const generationOptions = {
      ...(overrides.scalarOverrides === null ? {} : { scalarOverrides: overrides.scalarOverrides }),
      ...(overrides.controlOverrides === null
        ? {}
        : { controlOverrides: overrides.controlOverrides }),
    }
    const signal = AbortSignal.any([caller, binding.signal])
    const request = Object.freeze({
      ...input.controls,
      ...input.route,
      messages: actual.messages,
      sessionId: source.sessionHeader.id,
      signal,
    }) as GenerateOptions
    const assembler = new MaintenanceResponseAssembler(input.route)
    return { actual, generationOptions, signal, request, assembler }
  }

  /** One public generator owns only next/return issued here. Returning an unstarted
   * generator does not invoke its body/factory; no cleanup pull or continuation is issued. */
  private async *streamIterator(
    next: () => AsyncIterable<StreamChunk>,
    invocation: InvocationInput,
    execution: CallExecution,
  ): AsyncGenerator<StreamChunk> {
    const { signal, assembler } = invocation
    await execution.started
    if (signal.aborted) {
      execution.cancelledAtBoundary = true
      return
    }
    let iterator: AsyncIterator<StreamChunk> | undefined
    try {
      this.pullObserved = null
      iterator = next()[Symbol.asyncIterator]()
      if (signal.aborted) {
        execution.cancelledAtBoundary = true
        return
      }
      for (;;) {
        this.pullObserved = true
        const value = await iterator.next()
        if (value.done) break
        assembler.push({ time: Date.now(), chunk: value.value })
        if (
          value.value.type === 'finish' &&
          (value.value.reason.kind === 'error' ||
            // DSH also wraps independent provider failures as aborted when a signal races
            // the adapter. Only matching cancellation evidence can await clean return.
            (value.value.reason.kind === 'aborted' &&
              (!signal.aborted || value.value.reason.failure.code.toUpperCase() !== 'ABORTED')))
        ) {
          failed(execution, llm.LlmError.fromFailure(value.value.reason.failure))
        }
        yield value.value
        if (signal.aborted) {
          execution.cancelledAtBoundary = true
          return
        }
      }
    } catch (cause: unknown) {
      failed(execution, cause)
      throw cause
    } finally {
      // Only this acquired iterator's single public return is our obligation. Its result
      // does not prove the SDK's private children exited and is not extra response material.
      try {
        if (iterator?.return !== undefined) await iterator.return()
      } catch (cause: unknown) {
        failed(execution, cause)
        throw cause
      }
      if (signal.aborted && execution.failure === undefined) execution.cancelledAtBoundary = true
    }
  }

  /** Install, stream() and withdraw the exact middleware in one synchronous stack. */
  private openInvocation(
    input: MaintenanceSendInput,
    parts: ResolvedParts,
    caller: AbortSignal,
    invocation: InvocationInput,
    execution: CallExecution,
  ): AsyncIterable<StreamChunk> | undefined {
    const { ctx, binding } = this.options
    const { request, actual, generationOptions } = invocation
    binding.signal.throwIfAborted()
    throwIfMaintenanceStopped(this.options.taskStartActivityId, caller)
    const release = ctx.on(
      'llm/stream',
      (options, next) => {
        if (options !== request) return next()
        if (execution.started !== undefined) {
          throw new Error('Maintenance request was dispatched more than once')
        }
        execution.started = this.start(input, actual, parts.stored, generationOptions)
        // The actual execution below still joins and exposes this exact failure.
        void execution.started.catch(() => {})
        // The genuine next is unused: no downstream factory can prefetch before start.
        execution.iterator = this.streamIterator(next, invocation, execution)
        return execution.iterator
      },
      { prepend: true },
    )
    let stream: AsyncIterable<StreamChunk> | undefined
    try {
      stream = ctx.llm.stream(request)
    } catch (cause: unknown) {
      failed(execution, cause)
    } finally {
      release()
    }
    return stream
  }

  /** Pure response classification runs only after the original start was joined. */
  private finishResponse(
    invocation: InvocationInput,
    execution: CallExecution,
    cleanCancelled: boolean,
  ) {
    const secondary = [...execution.observedErrors].filter(
      (cause) => execution.failure === undefined || cause !== execution.failure.cause,
    )
    if (execution.failure === undefined && secondary.length !== 0) {
      execution.failure = { cause: secondary.shift() }
    }
    if (execution.failure === undefined && cleanCancelled)
      execution.failure = { cause: invocation.signal.reason }
    const termination: MaintenanceTermination =
      execution.failure === undefined
        ? { kind: 'complete' }
        : // Keep the SDK's original Error in outcome; the codec must not invoke arbitrary getters.
          {
            kind: cleanCancelled ? 'cancelled' : 'error',
            error:
              execution.failure.cause instanceof llm.LlmError
                ? execution.failure.cause.failure
                : execution.failure.cause,
          }
    const prepared = invocation.assembler.finish(termination, this.pullObserved)
    if (execution.failure === undefined && prepared.endKind !== 'complete') {
      const error = prepared.response.streamOutcome.error as { message: string; code: string }
      execution.failure = { cause: llm.LlmError.fromFailure(error) }
    }
    return { prepared, secondary }
  }

  /** Our public iterator exited; end/provider/local entries remain independent durable facts. */
  private async settleInvocation(
    invocation: InvocationInput,
    execution: CallExecution,
  ): Promise<MaintenanceCallResult> {
    const { binding, meter } = this.options
    const { actual, signal } = invocation
    const cleanCancelled = cancelled(execution, signal)
    if (execution.publicFailure !== undefined && !cleanCancelled) {
      failed(execution, execution.publicFailure.cause)
    }
    let result: MaintenanceCallResult
    try {
      const accepted = await execution.started!
      const { prepared, secondary } = this.finishResponse(invocation, execution, cleanCancelled)
      const end = await binding.ordered.captureCurrent(() =>
        binding.store.finishMaintenanceCall({
          startActivityId: accepted.call.startActivityId,
          pullObserved: this.pullObserved,
          endKind: prepared.endKind,
          response: prepared.response,
        }),
      )
      this.previous = { call: accepted.call, input: actual }
      if (this.pullObserved !== false) {
        await binding.ordered.captureCurrent(() =>
          binding.store.acceptProviderCallEntry({
            dependsOnActivityId: end.endActivityId,
            quantities: providerQuantities(
              readMaintenanceStreamOutcome(prepared.response.streamOutcome).usage,
            ),
          }),
        )
        if (!binding.signal.aborted) {
          // Actual rejection stays fatal, even if it equals Binding's cancellation reason.
          const local = await measurement(
            measureCallOutput(prepared.response, meter, binding.signal),
          )
          if ('result' in local) {
            await binding.ordered.captureCurrent(() =>
              binding.store.acceptLocalCallEntry({
                dependsOnActivityId: end.endActivityId,
                inputTokens: accepted.reading.inputTokens,
                ...local.result,
                cacheRead: accepted.reading.cacheInput.sharedPrefixTokens,
                cacheWrite:
                  accepted.reading.cacheInput.sharedPrefixTokens === null
                    ? null
                    : accepted.reading.inputTokens - accepted.reading.cacheInput.sharedPrefixTokens,
              }),
            )
          } else throw local.cause // Failed readings retain their real pending obligation.
        }
      }
      result = Object.freeze({
        call: accepted.call,
        end,
        input: actual,
        response: prepared.response,
        outcome:
          execution.failure === undefined
            ? Object.freeze({ kind: 'complete' as const })
            : Object.freeze({
                kind: cleanCancelled ? ('cancelled' as const) : ('error' as const),
                cause: execution.failure.cause,
                secondary: Object.freeze(secondary),
              }),
      })
    } catch (cause: unknown) {
      rejectSettlement(execution, cause)
    }
    return result
  }

  /** One actual invocation owns issued public iteration, saved end and independent entries. */
  private async execute(
    input: MaintenanceSendInput,
    caller: AbortSignal,
  ): Promise<MaintenanceCallResult> {
    const parts = await this.resolveParts(input.parts)
    const invocation = this.prepareInvocation(input, parts, caller)
    const execution: CallExecution = {
      iterator: undefined,
      started: undefined,
      failure: undefined,
      publicFailure: undefined,
      cancelledAtBoundary: false,
      observedErrors: new Set(),
    }
    const stream = this.openInvocation(input, parts, caller, invocation, execution)
    if (stream !== undefined) {
      try {
        // The sole assembler observes our actual public next above, not redelivery.
        for await (const _chunk of stream) {
          /* Actual delivery is intentionally not reassembled. */
        }
      } catch (cause: unknown) {
        execution.publicFailure = { cause }
      }
    }
    if (execution.started === undefined) {
      if (execution.failure !== undefined) throw execution.failure.cause
      if (execution.publicFailure !== undefined) throw execution.publicFailure.cause
      throw new Error('Maintenance request never reached its exact Runtime next')
    }
    // AsyncGenerator.return queues behind every already issued next, then runs our lexical
    // close. It never starts an uniterated body or advances a cleanup-yielding lower iterator.
    try {
      await execution.iterator?.return(undefined)
    } catch (cause: unknown) {
      failed(execution, cause)
    }
    return this.settleInvocation(invocation, execution)
  }
}
