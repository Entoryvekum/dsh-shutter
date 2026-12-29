import { isRecord, hasDeclaredFields, isSafeInteger } from '../validation.js'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  FinishReason,
  RequestMessage,
  TimedStreamChunk,
  ToolCallBlock,
} from '@deepseek-ai/dsh-llm'
import { isProxy } from 'node:util/types'
import { parseTokenUsage } from '../call/provider-usage.js'
import { fixLocalRequestPart, fixRequestMessages } from '../call/request-message.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import type {
  FinishMaintenanceCall,
  MaintenanceResponse,
} from '../storage/accounting/call-types.js'
import type { RouteIdentity } from '../storage/accounting/economic-model.js'

export type MaintenanceBodyBlock = Exclude<ContentBlock, ToolCallBlock>
/** The global SDK first-seen block ordinal, not its numeric stream index. Null means that
 * metadata was never observed; SDK's synthesized call-N/name defaults are not observations. */
export interface RetainedMaintenanceToolCall {
  readonly blockOrdinal: number
  readonly id: string | null
  readonly name: string | null
  readonly arguments: string
}
/** Only safe routing facts survive. No arbitrary thrown object, stack, cause, headers or
 * request is reflected into durable JSON. The original exception remains with the IO owner. */
export interface MaintenanceFailure {
  readonly code: string
  readonly message: string
  readonly status?: number
  readonly providerRetryAfterMs?: number
}
export interface ReadMaintenanceResponse {
  readonly streamOutcome: {
    readonly finish?: FinishReason
    readonly usage?: ReturnType<typeof parseTokenUsage>
    readonly error?: MaintenanceFailure
  }
  readonly assembledResponse: readonly MaintenanceBodyBlock[] | null
  readonly replayMessage: RequestMessage | null
  readonly retainedToolCalls: readonly RetainedMaintenanceToolCall[] | null
}
export interface AssembledMaintenanceResponse {
  readonly endKind: FinishMaintenanceCall['endKind']
  readonly response: MaintenanceResponse
}
export type MaintenanceTermination =
  { readonly kind: 'complete' } | { readonly kind: 'error' | 'cancelled'; readonly error: unknown }

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Expected a maintenance response object')
  return value as Record<string, unknown>
}
function fields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (!hasDeclaredFields(value, required, optional)) {
    throw new TypeError('Unexpected or missing maintenance response fields')
  }
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Maintenance response text must be a string')
  return value
}
function count(value: unknown): number {
  if (!isSafeInteger(value, 0, 'reject'))
    throw new TypeError('Invalid maintenance block ordinal or index')
  return value as number
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const member of Object.values(value)) freeze(member)
    Object.freeze(value)
  }
  return value
}
function failure(value: unknown): MaintenanceFailure {
  const input = object(value)
  fields(input, ['code', 'message'], ['status', 'providerRetryAfterMs'])
  if (text(input.code).length === 0) throw new TypeError('Maintenance failure has no routing code')
  text(input.message)
  if (
    input.status !== undefined &&
    (!Number.isSafeInteger(input.status) ||
      (input.status as number) < 100 ||
      (input.status as number) > 599)
  )
    throw new TypeError('Invalid maintenance HTTP status')
  if (input.providerRetryAfterMs !== undefined) count(input.providerRetryAfterMs)
  return input as unknown as MaintenanceFailure
}
function safeFailure(value: unknown, fallback = 'TRANSPORT'): MaintenanceFailure {
  // Pure diagnostic projection: own data fields only. Never invoke an exception's getters.
  const data = (key: string): unknown =>
    value !== null && typeof value === 'object' && !isProxy(value)
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined
  const code = data('code')
  const status = data('status')
  const retry = data('providerRetryAfterMs')
  return freeze({
    code:
      typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_:-]{0,127}$/.test(code) ? code : fallback,
    message: 'Maintenance stream failed',
    ...(Number.isSafeInteger(status) && (status as number) >= 100 && (status as number) <= 599
      ? { status: status as number }
      : {}),
    ...(Number.isSafeInteger(retry) && (retry as number) >= 0 && !Object.is(retry, -0)
      ? { providerRetryAfterMs: retry as number }
      : {}),
  })
}
function finish(value: unknown): FinishReason {
  const input = object(value)
  if (input.kind === 'max-tokens') {
    fields(input, ['kind'], ['maxTokens'])
    if (
      'maxTokens' in input &&
      (typeof input.maxTokens !== 'number' ||
        !Number.isSafeInteger(input.maxTokens) ||
        input.maxTokens <= 0)
    )
      throw new TypeError('Invalid maxTokens')
  } else if (input.kind === 'stop' || input.kind === 'tool-calls') fields(input, ['kind'])
  else if (input.kind === 'error' || input.kind === 'aborted') {
    fields(input, ['kind', 'failure'])
    failure(input.failure)
  } else throw new TypeError('Unknown actual maintenance finish kind')
  return input as unknown as FinishReason
}
function body(value: unknown): readonly MaintenanceBodyBlock[] | null {
  if (value === null) return null
  if (!Array.isArray(value))
    throw new TypeError('Maintenance assembled response must be an array or null')
  // Reuse the sole strict current ContentBlock boundary without manufacturing a message ID,
  // source or durable input. This request-only container is pure structural validation only.
  const checked = fixLocalRequestPart({ role: 'user', content: value })
  if (typeof checked === 'string') throw new Error('Content validation returned a text part')
  for (const block of checked.content)
    if (block.type === 'tool-call')
      throw new TypeError('Tool calls belong only to retained maintenance slots')
  return checked.content as readonly MaintenanceBodyBlock[]
}
function tools(
  value: unknown,
  nonTools: readonly MaintenanceBodyBlock[] | null,
): readonly RetainedMaintenanceToolCall[] | null {
  if (value === null) return null
  if (!Array.isArray(value))
    throw new TypeError('Maintenance retained tools must be an array or null')
  const size = value.length
  let previous = -1
  const result = value.map((value) => {
    const call = object(value)
    fields(call, ['blockOrdinal', 'id', 'name', 'arguments'])
    const ordinal = count(call.blockOrdinal)
    if (ordinal <= previous || (nonTools !== null && ordinal >= nonTools.length + size))
      throw new TypeError('Invalid or duplicate maintenance tool ordinal')
    previous = ordinal
    if (call.id !== null) text(call.id)
    if (call.name !== null) text(call.name)
    text(call.arguments)
    return call as unknown as RetainedMaintenanceToolCall
  })
  return result
}

/** Pure merge of two disjoint, fixed response sources. No tool identity, separator, JSON
 * punctuation or body is invented. Cost and allocation grow with actual response blocks. */
export function maintenanceResponseBlocks(
  response: ReadMaintenanceResponse,
): readonly (MaintenanceBodyBlock | RetainedMaintenanceToolCall)[] | null {
  if (response.assembledResponse === null || response.retainedToolCalls === null) return null
  const blocks: (MaintenanceBodyBlock | RetainedMaintenanceToolCall)[] = []
  let bodyIndex = 0
  let toolIndex = 0
  const size = response.assembledResponse.length + response.retainedToolCalls.length
  for (let ordinal = 0; ordinal < size; ordinal++) {
    const call = response.retainedToolCalls[toolIndex]
    if (call?.blockOrdinal === ordinal) {
      blocks.push(call)
      toolIndex++
    } else {
      const block = response.assembledResponse[bodyIndex++]
      if (block === undefined) throw new Error('Maintenance response has a missing body position')
      blocks.push(block)
    }
  }
  if (
    bodyIndex !== response.assembledResponse.length ||
    toolIndex !== response.retainedToolCalls.length
  )
    throw new Error('Maintenance response lost its global block positions')
  return freeze(blocks)
}

/** Pure strict public-stream outcome decoder, also used by narrow SQL success readers.
 * No response body scan or private lineage/provider-evidence fallback is permitted. */
export function readMaintenanceStreamOutcome(
  value: unknown,
): ReadMaintenanceResponse['streamOutcome'] {
  canonicalJson(value)
  const outcome = object(structuredClone(value))
  fields(outcome, [], ['finish', 'usage', 'error'])
  if (Object.hasOwn(outcome, 'finish')) finish(outcome.finish)
  if (Object.hasOwn(outcome, 'usage')) outcome.usage = parseTokenUsage(outcome.usage)
  if (Object.hasOwn(outcome, 'error')) failure(outcome.error)
  return freeze(outcome) as ReadMaintenanceResponse['streamOutcome']
}

/** The ONLY current durable response decoder. JSON admission is lossless and detached before
 * any caller can await; null means unavailable, [] means observed empty. No old text/object
 * format, implicit defaults, replay-derived body or reconstructed tool ID is accepted. */
export function readMaintenanceResponse(value: unknown): ReadMaintenanceResponse {
  canonicalJson(value)
  const input = object(structuredClone(value))
  fields(input, ['streamOutcome', 'assembledResponse', 'replayMessage', 'retainedToolCalls'])
  const outcome = readMaintenanceStreamOutcome(input.streamOutcome)
  const nonTools = body(input.assembledResponse)
  const calls = tools(input.retainedToolCalls, nonTools)
  const replay = input.replayMessage === null ? null : fixRequestMessages([input.replayMessage])[0]!
  const result: ReadMaintenanceResponse = {
    streamOutcome: outcome as ReadMaintenanceResponse['streamOutcome'],
    assembledResponse: nonTools,
    replayMessage: replay,
    retainedToolCalls: calls,
  }
  if (
    outcome.error === undefined &&
    calls !== null &&
    (outcome.finish as FinishReason | undefined)?.kind !== 'max-tokens' &&
    ((outcome.finish as FinishReason | undefined)?.kind === 'tool-calls' ||
      (outcome.finish as FinishReason | undefined)?.kind === 'stop') &&
    ((outcome.finish as FinishReason).kind === 'tool-calls') !== calls.length > 0
  )
    throw new TypeError('Maintenance terminal contradicts its observed tool calls')
  if (replay !== null) {
    if (
      replay.role !== 'assistant' ||
      outcome.error !== undefined ||
      !['stop', 'tool-calls'].includes(finish(outcome.finish).kind)
    )
      throw new TypeError('Maintenance replay requires a normal actual terminal response')
    const merged = maintenanceResponseBlocks(result)
    if (merged === null)
      throw new TypeError('Maintenance replay lost its actual assembled material')
    const replayBlocks = merged.map((block) =>
      'blockOrdinal' in block
        ? { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
        : block,
    )
    if (
      calls!.some(
        (call) =>
          call.id === null || call.name === null || call.id.length === 0 || call.name.length === 0,
      ) ||
      new Set(calls!.map((call) => call.id)).size !== calls!.length ||
      canonicalJson(replay.content) !== canonicalJson(replayBlocks)
    )
      throw new TypeError('Maintenance replay invents or changes actual output/tool identity')
  }
  return freeze(result)
}

/** Pure writer ingress shared with cold consumers; no SQL/fact is accepted here. The cast
 * bridges the existing JsonValue columns only after every current field has been checked. */
export function prepareMaintenanceResponse(value: unknown): MaintenanceResponse {
  return readMaintenanceResponse(value) as unknown as MaintenanceResponse
}

/** Pure termination/source consistency after the sole current response decoder. The return
 * value proves actual observation only; this function never upgrades an accepted historical
 * NULL or turns a diagnostic into evidence of provider participation. */
export function validateMaintenanceTermination(
  response: MaintenanceResponse,
  endKind: FinishMaintenanceCall['endKind'],
  pullObserved: boolean | null,
): boolean {
  if (endKind !== 'complete' && endKind !== 'error' && endKind !== 'cancelled')
    throw new TypeError('Invalid actual maintenance termination')
  if (pullObserved !== true && pullObserved !== false && pullObserved !== null)
    throw new TypeError('Actual pull observation must be explicit')
  // Invocation return and business success are separate facts. A normally returned
  // public iterator can lack finish/material; preserve that actual end for diagnostics.
  // Summary/decision acceptance independently requires a complete normal response.
  const outcome = response.streamOutcome
  readMaintenanceStreamOutcome(outcome)
  const observed =
    outcome.usage !== undefined ||
    outcome.finish !== undefined ||
    response.assembledResponse !== null ||
    response.replayMessage !== null ||
    response.retainedToolCalls !== null
  if (pullObserved === false && observed)
    throw new TypeError(
      'No-pull maintenance termination contradicts actual provider response material',
    )
  return observed
}

/** Pure accepted-output gate shared by full current-codec and narrow SQL consumers. noPull
 * is exactly the original explicit false, not NULL or a quantity inference. Callers retain
 * their own promised-source error; diagnostics may remain facts even when the output
 * cannot supply a successful business result. */
export function isSuccessfulMaintenanceTermination(
  endKind: string,
  noPull: boolean,
  finishKind: string | null,
  hasError: boolean,
): boolean {
  if (
    typeof endKind !== 'string' ||
    typeof noPull !== 'boolean' ||
    (finishKind !== null && typeof finishKind !== 'string') ||
    typeof hasError !== 'boolean'
  )
    throw new TypeError('Invalid maintenance success evidence')
  return (
    endKind === 'complete' &&
    !noPull &&
    !hasError &&
    (finishKind === 'stop' || finishKind === 'max-tokens' || finishKind === 'tool-calls')
  )
}

interface SeenBlock {
  readonly index: number
  readonly type: ContentBlock['type']
  id: string | null
  name: string | null
  closed: boolean
}

/** One transient computation over the real public SDK vocabulary. It owns no iterator, SQL,
 * signal or stream resource and never proves underlying IO exit. The accumulator is temporary
 * input for SDK replay assembly, NOT a fifth durable raw-stream layer. */
export class MaintenanceResponseAssembler {
  private readonly route: RouteIdentity
  private readonly stream = new AssistantStreamAccumulator()
  // Keep the two independently recoverable columns in separate SDK assemblers. An open
  // nontext block can make non-tool assembly unavailable without erasing actual tool args.
  // Never push finish: max-tokens would otherwise discard those real arguments.
  private readonly output = new BlockAssembler()
  private readonly toolOutput = new BlockAssembler()
  private readonly order: SeenBlock[] = []
  private readonly byIndex = new Map<number, SeenBlock>()
  private terminal: FinishReason | undefined
  private usage: ReturnType<typeof parseTokenUsage> | undefined
  private protocolError: MaintenanceFailure | undefined
  private observedBody = false
  private completed = false

  constructor(route: RouteIdentity) {
    canonicalJson(route)
    const input = object(route)
    fields(input, ['provider', 'model'])
    if (text(input.provider).length === 0 || text(input.model).length === 0)
      throw new TypeError('Maintenance response requires its actual route')
    this.route = freeze(structuredClone(route))
  }

  /** Pure transient accumulation in actual arrival order; no activity or completion is written.
   * SDK owns text/argument assembly. Only observed tool metadata and first-seen positions are
   * tracked separately to distinguish real fields from its synthetic call-N defaults. */
  push(value: TimedStreamChunk): void {
    if (this.completed) throw new Error('Maintenance response computation already completed')
    // Validate the timed shell before the SDK's public accumulator boundary. Preserve
    // descriptors/prototype so this cannot omit an accessor,
    // symbol or nonenumerable envelope field. No private chunk metadata is interpreted here.
    if (isProxy(value)) throw new TypeError('JSON containers cannot be proxies')
    const envelope = Object.getOwnPropertyDescriptors(value)
    const member = envelope.chunk
    if (member === undefined || !('value' in member))
      throw new TypeError('Timed maintenance chunk must be an own data property')
    canonicalJson(
      Object.create(Object.getPrototypeOf(value), {
        ...envelope,
        chunk: { ...member, value: null },
      }),
    )
    const chunk = this.stream.push(value).chunk
    if (this.terminal !== undefined) this.protocolError ??= safeFailure(undefined)
    if (chunk.type === 'finish') {
      const reason = chunk.reason
      this.terminal =
        reason.kind === 'error' || reason.kind === 'aborted'
          ? { kind: reason.kind, failure: safeFailure(reason.failure) }
          : finish(reason)
      return
    }
    if (chunk.type === 'usage') {
      this.usage = freeze(parseTokenUsage(chunk.usage))
      return
    }
    const index = count(chunk.index)
    const type =
      chunk.type === 'block-start'
        ? chunk.blockType
        : chunk.type === 'block-end'
          ? chunk.block.type
          : chunk.type === 'tool-call-delta'
            ? 'tool-call'
            : chunk.type === 'text-delta'
              ? 'text'
              : 'reasoning'
    let seen = this.byIndex.get(index)
    if (seen === undefined) {
      seen = { index, type, id: null, name: null, closed: false }
      this.byIndex.set(index, seen)
      this.order.push(seen)
    } else if (seen.type !== type) throw new TypeError('Maintenance stream changed a block type')
    this.observedBody = true
    if (!seen.closed && chunk.type === 'tool-call-delta') {
      seen.id = text(chunk.id)
      if (chunk.name !== undefined) {
        const name = text(chunk.name)
        // SDK ignores empty name updates after a real name. Retain that actual selection,
        // while distinguishing an explicitly empty first value from unobserved metadata.
        if (name.length > 0 || seen.name === null) seen.name = name
      }
    }
    if (!seen.closed && chunk.type === 'block-end') {
      if (chunk.block.type === 'tool-call') {
        seen.id = text(chunk.block.id)
        seen.name = text(chunk.block.name)
      }
      seen.closed = true
    }
    if (type === 'tool-call') this.toolOutput.push(chunk)
    else this.output.push(chunk)
  }

  /** Pure body-column assembly; no IO completion is inferred from these positions. */
  private assembleBody(assembled: MaintenanceBodyBlock[] | null): void {
    if (assembled === null) return
    const blocks = this.output.blocks()
    if (blocks.length !== this.order.filter((block) => block.type !== 'tool-call').length)
      throw new Error('SDK maintenance assembly lost a body position')
    for (const block of blocks) {
      if (block.type === 'tool-call') throw new Error('SDK non-tool assembly contains a tool')
      assembled.push(block)
    }
  }

  /** Pure tool-column assembly preserving observed metadata and global block ordinals. */
  private assembleToolCalls(calls: RetainedMaintenanceToolCall[] | null): void {
    if (calls === null) return
    const blocks = this.toolOutput.blocks()
    let toolIndex = 0
    for (const [blockOrdinal, seen] of this.order.entries())
      if (seen.type === 'tool-call') {
        const block = blocks[toolIndex++]
        if (block?.type !== 'tool-call')
          throw new Error('SDK maintenance assembly lost a tool position')
        calls.push({ blockOrdinal, id: seen.id, name: seen.name, arguments: block.arguments })
      }
    if (toolIndex !== blocks.length)
      throw new Error('SDK tool assembly contains an unowned position')
  }

  /** One-shot assembly after the public iterator exits. An observed pull with no body
   * proves zero locally received output, even on timeout. It proves neither a successful
   * response nor the provider's usage. A factory failure alone gives no such evidence. */
  finish(
    termination: MaintenanceTermination,
    pullObserved: boolean | null,
  ): AssembledMaintenanceResponse {
    if (this.completed) throw new Error('Maintenance response computation already completed')
    this.completed = true // Transient one-shot computation ownership, never persisted task state.
    const ending = object(termination)
    if (!['complete', 'error', 'cancelled'].includes(termination.kind))
      throw new TypeError('Invalid maintenance owner termination')
    fields(ending, termination.kind === 'complete' ? ['kind'] : ['kind', 'error'])
    const healthy =
      this.terminal?.kind === 'stop' ||
      this.terminal?.kind === 'tool-calls' ||
      this.terminal?.kind === 'max-tokens'
    const error =
      termination.kind !== 'complete'
        ? safeFailure(termination.error, termination.kind === 'cancelled' ? 'ABORTED' : 'TRANSPORT')
        : (this.protocolError ??
          (!healthy
            ? this.terminal?.kind === 'error' || this.terminal?.kind === 'aborted'
              ? safeFailure(this.terminal.failure)
              : safeFailure(undefined)
            : undefined))
    const endKind =
      termination.kind === 'cancelled' ? 'cancelled' : error === undefined ? 'complete' : 'error'
    const observed = pullObserved === true || this.observedBody || healthy
    const available =
      observed &&
      !this.order.some(
        (block) => !block.closed && !['text', 'reasoning', 'tool-call'].includes(block.type),
      )
    const assembled: MaintenanceBodyBlock[] | null = available ? [] : null
    const calls: RetainedMaintenanceToolCall[] | null = observed ? [] : null
    this.assembleBody(assembled)
    this.assembleToolCalls(calls)
    let replay: RequestMessage | null = null
    if (
      endKind === 'complete' &&
      available &&
      this.terminal?.kind !== 'max-tokens' &&
      (this.terminal?.kind === 'tool-calls') !== calls!.length > 0
    )
      this.protocolError ??= safeFailure(undefined)
    if (
      endKind === 'complete' &&
      this.terminal?.kind !== 'max-tokens' &&
      available &&
      this.protocolError === undefined &&
      calls!.every(
        (call) =>
          call.id !== null && call.name !== null && call.id.length > 0 && call.name.length > 0,
      ) &&
      new Set(calls!.map((call) => call.id)).size === calls!.length
    ) {
      const actual = new BlockAssembler()
      for (const value of expandAssistantStream(this.stream.snapshot())) actual.push(value.chunk)
      replay = actual.message({
        ...this.route,
        ...(actual.replayState === undefined ? {} : { replayState: actual.replayState }),
      })
    }
    const protocol = error ?? this.protocolError
    const response = prepareMaintenanceResponse({
      streamOutcome: {
        ...(this.terminal === undefined ? {} : { finish: this.terminal }),
        ...(this.usage === undefined ? {} : { usage: this.usage }),
        ...(protocol === undefined ? {} : { error: protocol }),
      },
      assembledResponse: assembled,
      retainedToolCalls: calls,
      replayMessage: protocol === undefined ? replay : null,
    })
    return freeze({
      endKind: endKind === 'complete' && protocol !== undefined ? 'error' : endKind,
      response,
    })
  }
}
