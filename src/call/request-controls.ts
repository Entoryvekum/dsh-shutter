import { meterEffortSchema, meterSelection, type EffortMapping } from './reasoning-effort.js'
import type { MeterEffort, MeterSelection } from './reasoning-effort.js'
import { isRecord, hasDeclaredFields } from '../validation.js'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { MeterContext } from '../measurement/types.js'

import { canonicalJson } from '../storage/core/canonical-json.js'

type MutableRequestControls = Omit<
  GenerateOptions<string>,
  'provider' | 'model' | 'messages' | 'signal' | 'sessionId'
>
/** Actual generation controls only. Route/price and task/accounting identity have independent
 * real sources; neither a control delta nor its restoration may choose or duplicate those facts. */
export type RequestControls = Readonly<MutableRequestControls>
const controlKeys = [
  'reasoningEffort',
  'temperature',
  'maxTokens',
  'stop',
  'purpose',
  'system',
  'tools',
  'toolHistory',
] as const
export type RequestControlKey = (typeof controlKeys)[number]
export interface RequestControlDifference extends MeterSelection {
  readonly tokenCorrection?: number
  readonly set: RequestControls
  readonly omit: readonly RequestControlKey[]
}
/** The sole current durable representation. SQL canonicalization preserves this inner JSON text's
 * observable schema-key order. null means no delta; old object-form payloads are not accepted. */
export type RequestControlOverrides = string | null
type HistoricalControls = Pick<FixedSourceControls, 'loggedHeader' | 'loggedToolHistory'>
const toolKeys = ['tools', 'toolHistory'] as const
const scalarKeys = controlKeys.filter((key) => !toolKeys.includes(key as (typeof toolKeys)[number]))
export interface RequestControlPartitions {
  readonly scalarOverrides: RequestControlOverrides
  readonly controlOverrides: RequestControlOverrides
}
/** Only the actual persisted control slots. Other foreground input-override members belong to
 * the message-difference reader; successful control extraction does not validate those members. */
export type StoredCallControlSource =
  | {
      readonly kind: 'foreground'
      readonly generationOptions: unknown
      readonly inputOverride: unknown
    }
  | { readonly kind: 'maintenance'; readonly generationOptions: unknown }

/** Native consumes these fields. system remains explicit until the request's system-prefix
 * conversion boundary consumes it; it must not disappear into a surface node with a made-up seq.
 * Sampling/purpose remain actual controls but do not change this fixed recipe's input rendering. */
export interface NativeRequestControls {
  readonly tools: readonly ToolSchema[]
  readonly toolHistory?: ToolHistory
  readonly reasoningEffort?: NonNullable<MeterContext['reasoningEffort']>
  readonly system?: string
}

/** Pure lossless validation, then ORDER-PRESERVING detachment. canonicalJson is only a validator
 * here: its sorted string cannot reconstruct actual tool schemas or become the native input. */
function detached(value: unknown): unknown {
  canonicalJson(value)
  return structuredClone(value)
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Request controls require an object')
  return value as Record<string, unknown>
}
function keys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (!hasDeclaredFields(value, required, optional)) {
    throw new TypeError('Unexpected or missing request-control fields')
  }
}
function text(value: unknown, nonempty = false): string {
  if (typeof value !== 'string' || !value.isWellFormed() || (nonempty && value.length === 0))
    throw new TypeError('Request controls require a well-formed string')
  return value
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Request controls require an array')
  return value as unknown[] // detached() has already rejected holes, getters, extra/symbol keys.
}
function jsonStrings(value: unknown): void {
  if (typeof value === 'string') text(value)
  else if (value !== null && typeof value === 'object')
    for (const [key, member] of Object.entries(value)) {
      text(key)
      jsonStrings(member)
    }
}
function tools(value: unknown): ToolSchema[] {
  return list(value).map((value) => {
    const tool = record(value)
    keys(tool, ['name', 'description', 'parameters'], ['deferLoading'])
    if (Object.hasOwn(tool, 'deferLoading') && tool.deferLoading !== true)
      throw new TypeError('deferLoading must be true when present')
    const parameters = record(tool.parameters)
    jsonStrings(parameters)
    text(tool.name)
    text(tool.description)
    // Every member has been checked, but its original observable order is still input material.
    return tool as unknown as ToolSchema
  })
}
function history(value: unknown): ToolHistory {
  const source = record(value)
  keys(source, ['tools', 'updates'])
  tools(source.tools)
  for (const value of list(source.updates)) {
    const update = record(value)
    keys(update, ['messageId', 'additions'])
    text(update.messageId, true)
    tools(update.additions)
  }
  return source as unknown as ToolHistory
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const member of Object.values(value)) freeze(member)
    Object.freeze(value)
  }
  return value
}
function controls(value: unknown): RequestControls {
  const source = record(value)
  const result: MutableRequestControls = {}
  keys(source, [], controlKeys)
  for (const key of controlKeys)
    if (Object.hasOwn(source, key)) {
      const value = source[key]
      switch (key) {
        case 'reasoningEffort':
          result.reasoningEffort = ReasoningEffortId(text(value, true))
          break
        case 'temperature':
          if (typeof value !== 'number' || !Number.isFinite(value))
            throw new TypeError('Temperature must be finite')
          result.temperature = value
          break
        case 'maxTokens':
          if (typeof value !== 'number' || !Number.isFinite(value))
            throw new TypeError('maxTokens must be finite')
          result.maxTokens = value
          break
        case 'stop':
          result.stop = list(value).map((value) => text(value))
          break
        case 'purpose':
          result.purpose = text(value)
          break
        case 'system':
          result.system = text(value)
          break
        case 'tools':
          result.tools = tools(value)
          break
        case 'toolHistory':
          result.toolHistory = history(value)
          break
      }
    }
  return freeze(result)
}

/** Internal fixed sources are data properties, never callbacks that can change another source
 * while it is being detached. loggedHeader's own undefined value is a known absent header. */
function sourceValue(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key)
  if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor))
    throw new TypeError('Historical request-control source is missing or not data')
  return descriptor.value
}

/** Pure validation/detachment for SourceIntake's complete control/route envelope. No model is
 * selected here; the route strings remain borrowed actual sources, independent of the delta. */
export function fixRequestControlSource(
  request: FixedSourceRequestControls,
): FixedSourceRequestControls {
  const source = record(detached(request))
  keys(source, ['provider', 'model'], controlKeys)
  text(source.provider, true)
  text(source.model, true)
  const { provider: _provider, model: _model, ...body } = source
  controls(body) // Validate the entire vocabulary before exposing the fixed original structure.
  return freeze(source) as unknown as FixedSourceRequestControls
}

/** Pure projection of validated actual controls. The source envelope lends route identity,
 * but only its real control fields are returned; messages/signal/sessionId and unknown fields fail. */
export function captureRequestControls(request: FixedSourceRequestControls): RequestControls {
  const { provider: _provider, model: _model, ...body } = fixRequestControlSource(request)
  return controls(body)
}

/** Freeze the local projection with the raw request at the same cut, before any asynchronous work. */
export function fixMeterSource(
  request: FixedSourceRequestControls,
  history: HistoricalControls,
  mapping?: EffortMapping,
): FixedSourceControls {
  return Object.freeze({
    request,
    loggedHeader: history.loggedHeader,
    loggedToolHistory: history.loggedToolHistory,
    ...meterSelection(request, mapping),
  })
}

/* Pair the actual SDK options and the separate local selection only for encoding. */
export function captureMeterControls(input: FixedSourceControls): RequestControls & MeterSelection {
  const controls = captureRequestControls(input.request)
  return input.meterEffort === undefined
    ? controls
    : freeze({ ...controls, meterEffort: input.meterEffort })
}

/** Pure reconstruction of the SAME prefix's logged defaults. buildRequest copies resolved
 * header.config, tools and session.toolHistory. adapterDefaults only informs the NEXT proposal;
 * stripping it from this actual historical input would lose real maxTokens/effort. A known absent
 * header has no historical scalar/tools defaults. Missing source fields never read current config. */
export function historicalRequestControls(input: HistoricalControls): RequestControls {
  const rawHeader = sourceValue(input, 'loggedHeader')
  const rawHistory = sourceValue(input, 'loggedToolHistory')
  const toolHistory = history(detached(rawHistory))
  if (rawHeader === undefined) return controls({ toolHistory })
  const header = record(detached(rawHeader))
  keys(header, ['config'], ['adapterDefaults', 'tools'])
  const config = record(header.config)
  keys(config, ['provider', 'model'], ['reasoningEffort', 'temperature', 'maxTokens', 'stop'])
  text(config.provider, true)
  text(config.model, true)
  if (Object.hasOwn(header, 'adapterDefaults')) {
    const flags = record(header.adapterDefaults)
    keys(flags, [], ['reasoningEffort', 'maxTokens'])
    if (Object.keys(flags).length === 0 || Object.values(flags).some((value) => value !== true))
      throw new TypeError('Invalid historical adapter-default flags')
  }
  const { provider: _provider, model: _model, ...scalars } = config
  const result = controls({
    ...scalars,
    ...(Object.hasOwn(header, 'tools') ? { tools: header.tools } : {}),
    toolHistory,
  })
  if (result.tools?.length === 0) throw new TypeError('Historical header must omit empty tools')
  return result
}

/** Pure body validation. Every omitted key is explicit and disjoint from set; string order inside
 * nested schema values is retained, while our own small container vocabulary has one encoding. */
function difference(value: unknown): RequestControlDifference {
  const source = record(value)
  keys(source, ['set', 'omit'], ['meterEffort', 'tokenCorrection'])
  const correction = source.tokenCorrection
  if (
    Object.hasOwn(source, 'tokenCorrection') &&
    (typeof correction !== 'number' ||
      !Number.isFinite(correction) ||
      correction <= 0 ||
      correction === 1)
  )
    throw new TypeError('Invalid context token correction')
  const meterEffort = Object.hasOwn(source, 'meterEffort')
    ? meterEffortSchema.parse(source.meterEffort)
    : undefined
  const set = controls(source.set)
  const omitted = new Set<RequestControlKey>()
  for (const value of list(source.omit)) {
    if (!controlKeys.includes(value as RequestControlKey))
      throw new TypeError('Invalid omitted request-control field')
    const key = value as RequestControlKey
    if (omitted.has(key) || Object.hasOwn(set, key))
      throw new TypeError('Repeated or competing request-control difference')
    omitted.add(key)
  }
  if (
    Object.keys(set).length === 0 &&
    omitted.size === 0 &&
    meterEffort === undefined &&
    correction === undefined
  )
    throw new TypeError('An empty control difference must be null')
  if (
    meterEffort !== undefined &&
    (omitted.has('reasoningEffort') || meterEffort === set.reasoningEffort)
  )
    throw new TypeError('Invalid local effort difference')
  return freeze({
    set,
    omit: controlKeys.filter((key) => omitted.has(key)),
    ...(meterEffort === undefined ? {} : { meterEffort }),
    ...(typeof correction === 'number' ? { tokenCorrection: correction } : {}),
  })
}

/** Pure encoding of our already validated small container. Nested actual tool schemas retain
 * their original key order. No difference has exactly one representation: null. */
function encodeDifference(
  set: RequestControls,
  omit: readonly RequestControlKey[],
  meterEffort?: MeterEffort,
): RequestControlOverrides {
  if (meterEffort !== undefined) return JSON.stringify({ set, omit, meterEffort })
  return Object.keys(set).length === 0 && omit.length === 0 ? null : JSON.stringify({ set, omit })
}

/** Pure current-format decoder, not a compatibility reader or permissive JSON patch interpreter.
 * Compact stringify after strict validation also rejects duplicate JSON keys/alternate containers. */
export function parseRequestControlOverrides(value: unknown): RequestControlDifference | null {
  if (value === null) return null
  if (typeof value !== 'string')
    throw new TypeError('Request-control overrides require current JSON text or null')
  text(value)
  const parsed = detached(JSON.parse(value) as unknown)
  const result = difference(parsed)
  if (JSON.stringify(result) !== value)
    throw new TypeError('Request-control overrides are not in the current lossless encoding')
  return result
}

/** Pure minimal difference. JSON text equality intentionally observes schema key order; equal
 * lengths or semantic canonical hashes cannot prove equal native encodings. No IDs are allocated. */
export function createRequestControlOverrides(input: FixedSourceControls): RequestControlOverrides {
  const base = historicalRequestControls(input)
  const actual = captureRequestControls(sourceValue(input, 'request') as FixedSourceRequestControls)
  const set: MutableRequestControls = {}
  const omit: RequestControlKey[] = []
  for (const key of controlKeys) {
    const before = Object.hasOwn(base, key)
    const after = Object.hasOwn(actual, key)
    if (before && !after) omit.push(key)
    else if (after && (!before || JSON.stringify(actual[key]) !== JSON.stringify(base[key]))) {
      Object.defineProperty(set, key, { value: actual[key], enumerable: true })
    }
  }
  // The coefficient is local context evidence only. Actual calls refer to their adopted price.
  const tokenCorrection = input.tokenCorrection ?? 1
  if (!Number.isFinite(tokenCorrection) || tokenCorrection <= 0)
    throw new TypeError('Invalid context token correction')
  if (tokenCorrection !== 1)
    return JSON.stringify({ set, omit, meterEffort: input.meterEffort, tokenCorrection })
  return encodeDifference(set, omit, input.meterEffort)
}

/** Pure partition of ONE actual-vs-historical delta, without another defaults lookup. Scalars
 * include one-shot system/purpose/effort. Foreground stores tool controls only in its input
 * override; maintenance stores them in generationOptions.controlOverrides. null parts are omitted
 * by those containers, not written back as default dictionaries or alternate patch formats. */
export function partitionRequestControlOverrides(
  overrides: RequestControlOverrides,
): RequestControlPartitions {
  const delta = parseRequestControlOverrides(overrides)
  if (delta?.tokenCorrection !== undefined)
    throw new TypeError('Context correction is not a call control')
  const part = (allowed: readonly RequestControlKey[]): RequestControlOverrides => {
    if (delta === null) return null
    const set: MutableRequestControls = {}
    for (const key of allowed)
      if (Object.hasOwn(delta.set, key))
        Object.defineProperty(set, key, { value: delta.set[key], enumerable: true })
    return encodeDifference(
      set,
      delta.omit.filter((key) => allowed.includes(key)),
      allowed === scalarKeys ? delta.meterEffort : undefined,
    )
  }
  return Object.freeze({ scalarOverrides: part(scalarKeys), controlOverrides: part(toolKeys) })
}

/** Pure narrow-slot validation; every present slot is a necessary nonempty delta of its own
 * field family. The only body parser remains parseRequestControlOverrides. */
function controlPart(
  container: Record<string, unknown>,
  key: string,
  allowed: readonly RequestControlKey[],
): RequestControlDifference | null {
  if (!Object.hasOwn(container, key)) return null
  if (typeof container[key] !== 'string')
    throw new TypeError('A present call-control slot requires nonempty codec text')
  const delta = parseRequestControlOverrides(container[key])
  if (
    delta === null ||
    delta.tokenCorrection !== undefined ||
    (delta.meterEffort !== undefined && allowed !== scalarKeys) ||
    [...Object.keys(delta.set), ...delta.omit].some(
      (key) => !allowed.includes(key as RequestControlKey),
    )
  ) {
    throw new TypeError('Call-control difference belongs to another partition')
  }
  return delta
}

/** Pure reconstruction of the ONE full control delta from its approved call slots. Fg/M
 * generationOptions are objects, never arbitrary strings interpreted as controls. Only Fg's
 * explicit inputOverride.controlOverrides is consumed here; its messages/other necessary source
 * differences remain untouched and must be validated by their own real-input reader. This proves
 * slot structure/partition, while restoreRequestControls checks necessity against fixed history. */
export function readCallRequestControlOverrides(
  input: StoredCallControlSource,
): RequestControlOverrides {
  const source = record(input)
  const kind = sourceValue(source, 'kind')
  if (kind !== 'foreground' && kind !== 'maintenance')
    throw new TypeError('Unknown stored call-control kind')
  keys(
    source,
    kind === 'foreground'
      ? ['kind', 'generationOptions', 'inputOverride']
      : ['kind', 'generationOptions'],
  )
  const options = record(detached(sourceValue(source, 'generationOptions')))
  keys(
    options,
    [],
    kind === 'foreground' ? ['scalarOverrides'] : ['scalarOverrides', 'controlOverrides'],
  )
  const scalar = controlPart(options, 'scalarOverrides', scalarKeys)
  let toolContainer = options
  if (kind === 'foreground') {
    const inputOverride = sourceValue(source, 'inputOverride')
    toolContainer = inputOverride === null ? {} : record(detached(inputOverride))
    if (Object.hasOwn(toolContainer, 'scalarOverrides'))
      throw new TypeError('Foreground scalar controls belong to generationOptions')
  }
  const tool = controlPart(toolContainer, 'controlOverrides', toolKeys)
  const set: MutableRequestControls = {}
  const omitted = new Set<RequestControlKey>()
  for (const delta of [scalar, tool])
    if (delta !== null) {
      for (const key of controlKeys)
        if (Object.hasOwn(delta.set, key))
          Object.defineProperty(set, key, { value: delta.set[key], enumerable: true })
      for (const key of delta.omit) omitted.add(key)
    }
  return encodeDifference(
    set,
    controlKeys.filter((key) => omitted.has(key)),
    scalar?.meterEffort,
  )
}

/** Pure restoration from explicit historical defaults and the one exact delta, never current
 * model configuration. Redundant fields do not constitute a necessary historical difference. */
export function restoreRequestControls(
  input: HistoricalControls,
  overrides: RequestControlOverrides,
): RequestControls & MeterSelection {
  const base = historicalRequestControls(input)
  const delta = parseRequestControlOverrides(overrides)
  if (delta === null) return base
  const result = { ...base }
  for (const key of delta.omit) {
    if (!Object.hasOwn(base, key)) throw new Error('Control difference omits no historical field')
    delete result[key]
  }
  for (const key of controlKeys)
    if (Object.hasOwn(delta.set, key)) {
      if (Object.hasOwn(base, key) && JSON.stringify(base[key]) === JSON.stringify(delta.set[key]))
        throw new Error('Control difference redundantly stores a historical default')
      Object.defineProperty(result, key, {
        value: delta.set[key],
        enumerable: true,
        configurable: true,
      })
    }
  if (delta.meterEffort !== undefined) {
    if (result.reasoningEffort === undefined || result.reasoningEffort === delta.meterEffort)
      throw new Error('Local effort difference requires a distinct original effort')
    return freeze({ ...result, meterEffort: delta.meterEffort })
  }
  return freeze(result)
}

/** Pure effective Native projection. Only absent tools become an effective empty declaration list;
 * this does not change persisted optional presence or turn omitted toolHistory into series mode. */
export function nativeRequestControls(
  input: RequestControls & MeterSelection,
): NativeRequestControls {
  const { meterEffort, ...original } = record(detached(input))
  const fixed = controls(original)
  const effort = meterEffort ?? fixed.reasoningEffort
  return freeze({
    tools: fixed.tools ?? [],
    ...(fixed.toolHistory === undefined ? {} : { toolHistory: fixed.toolHistory }),
    ...(effort === undefined ? {} : { reasoningEffort: meterEffortSchema.parse(effort) }),
    ...(fixed.system === undefined ? {} : { system: fixed.system }),
  })
}

/** Exact option presence is significant. In particular, omitted tools/toolHistory and explicit
 * empty arrays/history differ for replay even when one native encoding happens to be equal.
 * This is the caller's fixed precheck or actual-call control portion, never a future request. */
export type FixedSourceRequestControls = Readonly<
  Omit<GenerateOptions, 'messages' | 'signal' | 'sessionId'>
>

/** Public DSH defaults from the SAME synchronously captured prefix. Neither current config nor
 * a later Session read can fill omitted actual options. An ordinary request's tool history is
 * the public series-aware fold; omitting request.toolHistory still means active-only dispatch. */
export interface FixedSourceControls extends MeterSelection {
  readonly tokenCorrection?: number
  readonly request: FixedSourceRequestControls
  readonly loggedHeader: Readonly<EpochHeader> | undefined
  readonly loggedToolHistory: ToolHistory
}
