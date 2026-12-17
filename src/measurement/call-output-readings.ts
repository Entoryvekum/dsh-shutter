import type { ContextMeter } from './context-meter.js'
import type { MeterOperation } from './types.js'
import {
  maintenanceResponseBlocks,
  readMaintenanceResponse,
} from '../maintenance/maintenance-response.js'
import type { MaintenanceResponse } from '../storage/accounting/call-types.js'

/** Actual RECEIVED and saved local output, not provider wire accounting. A missing response
 * source is unknown; an observed empty component is zero. No call/measurement identity lives
 * here and the same values never merge distinct real retries or their eventual SQL entries. */
export interface CallOutputReading {
  readonly reasoningTokens: number | null
  readonly visibleOutputTokens: number | null
}

function operation<T>(waiter: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(waiter, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** Join every issued native responsibility, including those whose waiters already rejected.
 * Native/protocol failures stay failures, never an unknown/zero measurement or a swallowed
 * late error. This only manages transient IO; SQL/resource owners must still register actual. */
function actualExit(issued: readonly MeterOperation<number>[]): Promise<void> {
  return Promise.allSettled(issued.map((item) => item.actual)).then((results) => {
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason as unknown)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1)
      throw new AggregateError(errors, 'Local output native operations failed to exit successfully')
  })
}

/** Pure source preparation before ANY native call. Literal body/name/arguments strings are
 * concatenated in their actual block order with NO added separators/quoting/JSON keys/DSML.
 * IDs remain opaque correlation metadata. Incomplete JSON is valid output text; it must never
 * pass through the request function_call converter (which would parse/re-render arguments).
 * Nontext output is not covered by this local approximation and fails explicitly. */
function output(value: MaintenanceResponse | null): {
  reasoning: string | null
  visible: string | null
} {
  if (value === null) return { reasoning: null, visible: null }
  const response = readMaintenanceResponse(value)
  const reasoning: string[] = []
  const visible: string[] = []
  if (response.assembledResponse !== null)
    for (const block of response.assembledResponse) {
      if (block.type === 'reasoning') reasoning.push(block.text)
      else if (block.type !== 'text')
        throw new TypeError(`Unsupported local maintenance output block: ${block.type}`)
    }
  const merged = maintenanceResponseBlocks(response)
  if (merged !== null)
    for (const block of merged) {
      if ('blockOrdinal' in block) {
        if (block.name !== null) visible.push(block.name)
        visible.push(block.arguments)
      } else if (block.type === 'text') visible.push(block.text)
    }
  const fixed = {
    reasoning: response.assembledResponse === null ? null : reasoning.join(''),
    visible: merged === null ? null : visible.join(''),
  }
  for (const text of [fixed.reasoning, fixed.visible])
    if (text !== null && !text.isWellFormed())
      throw new TypeError('Local output text must be well-formed Unicode')
  return fixed
}

/** Measure the sole current four-column response, including MAX/error partial material, by
 * the same FIFO and tokenizer as other local readings. The metric is received normalized
 * text, not a claim about supplier bytes or output generated after a disconnect. Cold pending
 * recovery needs only this saved response, not a live SDK assembler or its replay state.
 *
 * Before the first call, detach/validate every needed source and build BOTH literal components.
 * Work/memory scale with actual response bytes/blocks; at most two content operations are
 * issued. A cancelled waiter may reject immediately while actual joins ALL issued real exits.
 * The helper performs no SQL, input/cache/price selection, fact acceptance or global disposal. */
export function measureCallOutput(
  response: MaintenanceResponse | null,
  meter: Pick<ContextMeter, 'countOutput'>,
  signal?: AbortSignal,
): MeterOperation<CallOutputReading> {
  const issued: MeterOperation<number>[] = []
  try {
    signal?.throwIfAborted()
    const fixed = output(response)
    const measure = (text: string | null): Promise<number | null> => {
      if (text === null || text.length === 0) return Promise.resolve(text === null ? null : 0)
      const item = meter.countOutput(text, signal)
      issued.push(item)
      return item
    }
    const reasoning = measure(fixed.reasoning)
    const visible = measure(fixed.visible)
    const waiter = Promise.all([reasoning, visible]).then(
      ([reasoningTokens, visibleOutputTokens]) =>
        Object.freeze({ reasoningTokens, visibleOutputTokens }),
    )
    return operation(waiter, actualExit(issued))
  } catch (cause) {
    // Pre-IO validation proves non-issuance; a synchronous boundary failure after another
    // operation was issued must still lend that operation's real exit responsibility.
    for (const item of issued) void item.then(undefined, () => undefined)
    return operation(Promise.reject(cause), actualExit(issued))
  }
}
