import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ImageAttachmentAccessResolver, RequestMessage } from '@deepseek-ai/dsh-llm'
import { meterInputWithOrigins } from './input.js'
import { convertedContentInput } from './converted-content.js'
import { inspectionReply } from './inspection-reply.js'
import { object, string, array, identifier, fields, integer } from './values.js'
import type {
  ContextMeterOptions,
  MeterContext,
  MeterInspection,
  MeterInspectionResult,
  MeterOperation,
  MeterItem,
  MeterInput,
  InspectionShape,
  FileRequestText,
} from './types.js'

export type {
  ContextMeterOptions,
  MeterContext,
  MeterBlockSelection,
  MeterInspectionInput,
  MeterComparison,
  MeterInspection,
  MeterTokenRange,
  MeterBlockCoverage,
  MeterInspectedInput,
  MeterComparedInputs,
  MeterInspectionResult,
} from './types.js'

/** Current artifact's complete-input fingerprint domain. The native entry rejects any
 * tokenizer bytes except its pinned file; configured executable paths must still contain
 * this project's current artifact. This constant does not authenticate an arbitrary binary. */
export const CONTEXT_METER_SIGNATURE =
  'deepseek-v41:93b0fd229cc9ffa6b1a8c63d42b0bf741bbec170:ideal-prefix-v1:visual-slots-v1'

/** Pure result association; the public responsibility cannot be replaced by a caller. */
function meterOperation<T>(result: Promise<T>, actual: Promise<void>): MeterOperation<T> {
  // Existing result-only consumers still observe the original result failure. Observe this second
  // rejection internally without changing the public actual promise or the shared failure latch.
  void actual.then(undefined, () => undefined)
  return Object.defineProperty(result, 'actual', {
    value: actual,
    enumerable: true,
  }) as MeterOperation<T>
}

/** No IO was issued. Rejection is the caller's original error; actual proves only non-issuance. */
function notIssued<T>(cause: unknown): MeterOperation<T> {
  return meterOperation(Promise.reject(cause), Promise.resolve())
}

/** Pure wire conversion; provenance follows the same public projection but is
 * returned only by inspection, never attached to actual RequestMessages. */
export function toMeterInput(
  context: MeterContext,
  scope: 'context' | 'content' = 'context',
  fileRequestText?: FileRequestText,
  imageAccess?: ImageAttachmentAccessResolver,
): MeterInput {
  return meterInputWithOrigins(context, scope, fileRequestText, imageAccess).context
}

/** One caller's wait; a cancelled sent job still owns its protocol slot. */
interface JobWait {
  line: string
  settled: boolean
  reject: (cause: unknown) => void
  signal: AbortSignal | undefined
  onAbort: (() => void) | undefined
  readonly actual: PromiseWithResolvers<void>
}

export interface SourceWindow {
  readonly text: string
  readonly excerpts: readonly string[]
}
type Windows = readonly SourceWindow[]
type Result = number | string | MeterInspectionResult | Windows

/** Pure protocol validation. A reply can only point into this exact source, in order. */
function sourceWindows(reply: unknown, text: string, split: boolean): Windows {
  const units = array(fields(reply, ['units']).units)
  if (!units.length || (!split && units.length !== 1))
    throw new TypeError('Invalid source partition size')
  let offset = 0
  const result = units.map((item) => {
    const row = array(item)
    const length = integer(row[0])
    if (row.length !== 2 || (!length && text.length > 0))
      throw new TypeError('Invalid source partition')
    const piece = string(text.slice(offset, offset + length))
    offset += length
    const body = piece.trim()
    const excerpts = array(row[1]).map(string)
    if (
      excerpts.length === 1
        ? excerpts[0] !== body
        : excerpts.length !== 2 ||
          !excerpts[0] ||
          !excerpts[1] ||
          !body.startsWith(excerpts[0]) ||
          !body.endsWith(excerpts[1]) ||
          excerpts[0].length + excerpts[1].length >= body.length
    )
      throw new TypeError('Invalid literal source excerpts')
    return Object.freeze({ text: piece, excerpts: Object.freeze(excerpts) })
  })
  if (offset !== text.length) throw new TypeError('Incomplete source partition')
  return Object.freeze(result)
}

type MeterJob = JobWait &
  (
    | { kind: 'source'; source: string; split: boolean; resolve: (result: Windows) => void }
    | { kind: 'count'; resolve: (tokens: number) => void }
    | { kind: 'hash'; resolve: (hash: string) => void }
    | {
        kind: 'inspect'
        expected: InspectionShape
        resolve: (result: MeterInspectionResult) => void
      }
  )

/**
 * One native process with FIFO admission and at most one outstanding JSONL line.
 * It owns only temporary IO state; the caller owns session failure and clocks.
 */
export class ContextMeter {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly queue: MeterJob[] = []
  private active: MeterJob | undefined
  private failure: Error | undefined
  private readonly disposedError = new Error('context meter is disposed')
  private disposed = false
  private closed = false
  private readonly closePromise: Promise<void>
  private output = ''
  private stderr = ''

  /** Spawn once; only a successful count establishes successful metering. */
  constructor(
    options: ContextMeterOptions,
    private readonly fileRequestText?: FileRequestText,
    private readonly imageAccess?: ImageAttachmentAccessResolver,
  ) {
    object(options)
    for (const path of [options.executablePath, options.tokenizerPath]) {
      if (string(path).length === 0 || path.includes('\0'))
        throw new TypeError('meter paths must be nonempty and contain no NUL')
    }
    this.child = spawn(options.executablePath, ['--tokenizer', options.tokenizerPath], {
      stdio: 'pipe',
      windowsHide: true,
    })
    this.closePromise = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.closed = true
        if (!this.disposed && !this.failure) {
          const detail = this.output.length > 0 ? 'unterminated reply; ' : ''
          this.fail(new Error(`context meter exited (${code ?? signal}): ${detail}${this.stderr}`))
        }
        // The close event proves child exit and stdio closure. Neither kill() nor the early
        // waiter rejection releases a sent job's transient native responsibility.
        if (this.active !== undefined) {
          this.active.actual.reject(this.failure ?? this.disposedError)
          this.active = undefined
        }
        this.child.removeAllListeners()
        for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr])
          stream.removeAllListeners()
        resolve()
      })
    })
    this.child.on('error', (error) => this.fail(error))
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      stream.on('error', (error) => this.fail(error))
    }
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk
    })
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.failure || this.disposed) return
      this.output += chunk
      let end: number
      while ((end = this.output.indexOf('\n')) !== -1) {
        const line = this.output.slice(0, end)
        this.output = this.output.slice(end + 1)
        this.acceptReply(line)
        if (this.failure) return
      }
      if (!this.active && this.output.length > 0) {
        this.fail(new Error('context meter emitted unsolicited partial output'))
        return
      }
      // Drain this read before admitting another job: duplicate replies in one
      // chunk must not be mistaken for the next caller's reply.
      this.dispatchNext()
    })
  }

  /** Count one complete active request; fix the payload before FIFO admission. */
  countRequest(context: MeterContext, signal?: AbortSignal): MeterOperation<number> {
    return this.countInput(context, 'context', signal)
  }

  /** Independent complete-prefix reading, including the empty-message recipe scaffold. This is
   * pure IO: no cache position, actual request identity or durable measurement is invented here. */
  countPrefix(context: MeterContext, signal?: AbortSignal): MeterOperation<number> {
    return this.countInput(context, 'prefix', signal)
  }

  /** Count one independent message range, preserving reasoning and partial
   * pairs. This range never represents a position inside a complete request.
   */
  countRange(messages: readonly RequestMessage[], signal?: AbortSignal): MeterOperation<number> {
    return this.countInput({ messages, tools: [] }, 'content', signal)
  }

  /** Pure conversion shared by position cut discovery and actual counting; no IO or state writes. */
  contentInput(messages: readonly RequestMessage[]): MeterInput['input'] {
    return toMeterInput({ messages, tools: [] }, 'content', this.fileRequestText, this.imageAccess)
      .input
  }

  /** Transient FIFO request for literal output without an assistant message template. */
  countOutput(text: string, signal?: AbortSignal): MeterOperation<number> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    if (typeof text !== 'string' || !text.isWellFormed())
      return notIssued(new TypeError('Output must be well-formed Unicode'))
    return this.enqueue(`${JSON.stringify({ op: 'output', text })}\n`, 'count', signal)
  }

  /** Transient literal source tokenization uses the same cancellation and drain as counts. */
  sourceWindows(text: string, split: boolean, signal?: AbortSignal): MeterOperation<Windows> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    if (!text.isWellFormed()) return notIssued(new TypeError('Source must be well-formed Unicode'))
    return this.enqueue(
      JSON.stringify({ op: 'source', text, split }) + '\n',
      'source',
      signal,
      undefined,
      { source: text, split },
    )
  }

  /** Count a range of the already fixed items returned by contentInput, using its same content
   * scope/rendering. This is transient native IO, not a position in a complete request or a new
   * business measurement identity. The JSON/items are detached and validated before queueing;
   * repeated windows never rerun attachment resolvers or reinterpret source messages. */
  countConvertedRange(items: readonly MeterItem[], signal?: AbortSignal): MeterOperation<number> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    let line: string
    try {
      line = `${JSON.stringify(convertedContentInput(items))}\n`
    } catch (cause) {
      return notIssued(cause)
    }
    return this.enqueue(line, 'count', signal)
  }

  /** Freeze all actual inputs and their original-position memberships before
   * joining the existing FIFO. Cancellation ends the wait, not sent native IO.
   * Hash equality shares encoding only; it never merges business fact identity. */
  inspect(request: MeterInspection, signal?: AbortSignal): MeterOperation<MeterInspectionResult> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    try {
      fields(request, ['inputs', 'comparisons'])
      const names = new Set<string>()
      const inputs = array(request.inputs).map((value) => {
        const kind = Object.hasOwn(object(value), 'prefix') ? 'prefix' : 'context'
        const input = fields(value, ['id', kind, 'blocks'])
        const id = identifier(input.id)
        if (names.has(id)) throw new TypeError('repeated input identity')
        names.add(id)
        const captured = meterInputWithOrigins(
          input[kind] as MeterContext,
          kind,
          this.fileRequestText,
          this.imageAccess,
        )
        const blockNames = new Set<string>()
        const members = new Set<number>()
        const blocks = array(input.blocks).map((value) => {
          const block = fields(value, ['id', 'messageIndices'])
          const id = identifier(block.id)
          if (blockNames.has(id)) throw new TypeError('repeated block identity')
          blockNames.add(id)
          const messageIndices = array(block.messageIndices).map((value) => {
            const index = integer(value)
            if (index >= captured.messageCount || members.has(index))
              throw new TypeError('block message membership is invalid or repeated')
            members.add(index)
            return index
          })
          return { id, messageIndices }
        })
        return {
          id,
          [kind]: captured.context,
          messageIndices: captured.messageIndices,
          messageCount: captured.messageCount,
          blocks,
        }
      })
      if (inputs.length === 0) throw new TypeError('inspection requires inputs')
      const comparisonNames = new Set<string>()
      const comparisons = array(request.comparisons).map((value) => {
        const comparison = fields(value, ['id', 'left', 'right'])
        const id = identifier(comparison.id)
        const left = identifier(comparison.left)
        const right = identifier(comparison.right)
        if (comparisonNames.has(id) || !names.has(left) || !names.has(right))
          throw new TypeError('invalid or repeated comparison identity')
        comparisonNames.add(id)
        return { id, left, right }
      })
      return this.enqueue(
        `${JSON.stringify({ op: 'inspect', inputs, comparisons })}\n`,
        'inspect',
        signal,
        {
          inputs: inputs.map((input) => ({
            id: input.id,
            blocks: input.blocks.map((block) => block.id),
          })),
          comparisons,
        },
      )
    } catch (error) {
      // External conversion/selection errors belong to this caller. A malformed
      // native reply, including one for a cancelled sent job, latches failure.
      return notIssued(error)
    }
  }

  /** Hash concatenated UTF-8 parts with Rust BLAKE3; return the full base64url digest. */
  hash(parts: readonly string[], signal?: AbortSignal): MeterOperation<string> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    if (
      !Array.isArray(parts) ||
      parts.some((part) => typeof part !== 'string' || !part.isWellFormed()) ||
      Object.keys(parts).length !== parts.length ||
      Object.keys(parts).some((key, index) => key !== String(index))
    ) {
      return notIssued(new TypeError('hash parts must be a dense array of well-formed strings'))
    }
    return this.enqueue(`${JSON.stringify({ op: 'blake3', parts })}\n`, 'hash', signal)
  }

  /** Check latched process health even when the caller can reuse a cached count. */
  assertUsable(): void {
    if (this.failure !== undefined) throw this.failure
    if (this.disposed) throw this.disposedError
  }

  /** Both scopes fix their payload before joining the same process queue. */
  private countInput(
    context: MeterContext,
    scope: 'context' | 'content' | 'prefix',
    signal?: AbortSignal,
  ): MeterOperation<number> {
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    let line: string
    try {
      const input = meterInputWithOrigins(
        context,
        scope,
        this.fileRequestText,
        this.imageAccess,
      ).context
      line = `${JSON.stringify(scope === 'prefix' ? { op: 'prefix', context: input } : input)}\n`
    } catch (error) {
      // Conversion failure belongs to this caller, not to the shared process.
      return notIssued(error)
    }
    return this.enqueue(line, 'count', signal)
  }

  /** Counts, hashes and inspections share one FIFO and cancellation/drain ownership. */
  private enqueue(line: string, kind: 'count', signal?: AbortSignal): MeterOperation<number>
  private enqueue(
    line: string,
    kind: 'source',
    signal: AbortSignal | undefined,
    expected: undefined,
    source: { source: string; split: boolean },
  ): MeterOperation<Windows>
  private enqueue(line: string, kind: 'hash', signal?: AbortSignal): MeterOperation<string>
  private enqueue(
    line: string,
    kind: 'inspect',
    signal: AbortSignal | undefined,
    expected: InspectionShape,
  ): MeterOperation<MeterInspectionResult>
  private enqueue(
    line: string,
    kind: 'count' | 'hash' | 'inspect' | 'source',
    signal?: AbortSignal,
    expected?: InspectionShape,
    source?: { source: string; split: boolean },
  ): MeterOperation<Result> {
    // Conversion can invoke a caller's attachment resolver. Recheck admission after that synchronous
    // boundary so a reentrant abort/dispose cannot leave a never-issued job waiting forever.
    if (this.failure) return notIssued(this.failure)
    if (this.disposed) return notIssued(this.disposedError)
    if (signal?.aborted) return notIssued(signal.reason)
    const actual = Promise.withResolvers<void>()
    const result = new Promise<Result>((resolve, reject) => {
      const wait = { line, settled: false, reject, signal, onAbort: undefined, actual }
      const job: MeterJob =
        kind === 'inspect'
          ? { ...wait, kind, expected: expected!, resolve }
          : kind === 'source'
            ? { ...wait, kind, ...source!, resolve }
            : { ...wait, kind, resolve }
      job.onAbort = () => {
        this.settle(job, signal!.reason)
        if (this.active !== job) {
          const index = this.queue.indexOf(job)
          if (index !== -1) this.queue.splice(index, 1)
          job.actual.resolve() // It was removed before write; cancellation owns no native IO.
        }
      }
      signal?.addEventListener('abort', job.onAbort, { once: true })
      this.queue.push(job)
      this.dispatchNext()
    })
    return meterOperation(result, actual.promise)
  }

  /** Reject waiters, terminate the child and resolve only after its close event. */
  dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      if (this.active) this.settle(this.active, this.disposedError)
      for (const job of this.queue) {
        this.settle(job, this.disposedError)
        job.actual.resolve() // Queued jobs were never written.
      }
      this.queue.length = 0
      if (!this.closed) this.child.kill()
    }
    return this.closePromise
  }

  /** Admit one job; write callbacks/errors govern pipe failure, not retries. */
  private dispatchNext(): void {
    if (this.active || this.failure || this.disposed) return
    const job = this.queue.shift()
    if (!job) return
    this.active = job
    this.child.stdin.write(job.line, (error) => {
      if (error) this.fail(error)
    })
    job.line = ''
  }

  /** Validate one complete result before resolving or dropping its active job. */
  private acceptReply(line: string): void {
    let result: Result | Error
    try {
      const reply = object(JSON.parse(line) as unknown)
      if (
        Object.hasOwn(reply, 'inputError') &&
        this.active &&
        this.active.kind !== 'hash' &&
        this.active.kind !== 'source'
      ) {
        if (Object.keys(reply).length !== 1 || !string(reply.inputError).trim())
          throw new TypeError('invalid meter input rejection')
        result = new TypeError(`context meter rejected input: ${string(reply.inputError)}`)
      } else if (this.active?.kind === 'inspect') {
        result = inspectionReply(reply, this.active.expected)
      } else if (this.active?.kind === 'source') {
        result = sourceWindows(reply, this.active.source, this.active.split)
      } else if (this.active?.kind === 'hash') {
        if (
          Object.keys(reply).length !== 1 ||
          typeof reply.hash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(reply.hash)
        ) {
          throw new TypeError('hash reply must contain only a 32-byte lowercase hex hash')
        }
        result = Buffer.from(reply.hash, 'hex').toString('base64url')
      } else {
        if (
          Object.keys(reply).length !== 1 ||
          !Object.hasOwn(reply, 'tokens') ||
          typeof reply.tokens !== 'number' ||
          !Number.isSafeInteger(reply.tokens) ||
          reply.tokens < 0
        ) {
          throw new TypeError('meter reply must contain only a nonnegative safe integer tokens')
        }
        result = reply.tokens
      }
    } catch (error) {
      this.fail(new Error('invalid context meter reply', { cause: error }))
      return
    }
    if (!this.active) {
      this.fail(new Error('context meter replied without an outstanding input'))
      return
    }
    const job = this.active
    this.active = undefined
    if (result instanceof Error) this.settle(job, result)
    else this.settle(job, undefined, result)
    job.actual.resolve() // The complete reply was validated, including a cancelled caller's reply.
  }

  /** Preserve the first process/protocol failure for all present/future callers. */
  private fail(cause: Error): void {
    if (this.failure || this.disposed) return
    this.failure = cause
    if (this.active) this.settle(this.active, cause)
    for (const job of this.queue) {
      this.settle(job, cause)
      job.actual.resolve() // Failure prevents these queued inputs from ever being written.
    }
    this.queue.length = 0
    if (!this.closed) this.child.kill()
  }

  /** Settle once and detach cancellation, retaining cancelled active IO slots. */
  private settle(job: MeterJob, cause: unknown, result?: Result): void {
    if (job.settled) return
    job.settled = true
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort)
    if (result === undefined) job.reject(cause)
    else if (job.kind === 'count' && typeof result === 'number') job.resolve(result)
    else if (job.kind === 'hash' && typeof result === 'string') job.resolve(result)
    else if (job.kind === 'source' && Array.isArray(result)) job.resolve(result)
    else if (job.kind === 'inspect' && typeof result === 'object' && 'inputs' in result)
      job.resolve(result)
    else throw new Error('native reply does not match its job kind')
  }
}
