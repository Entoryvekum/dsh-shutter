import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import {
  AssistantStreamAccumulator,
  assembleAssistantStream,
  errorChain,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Binding } from '../storage/core/owner.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import {
  readActualForegroundResponse,
  validateForegroundTermination,
} from '../call/foreground-response.js'
import type { ForegroundResponseDifference } from '../call/foreground-response.js'
import type { ActivityId, JsonValue, RouteId } from '../storage/primitives.js'
import type {
  CallEnd,
  CallStart,
  FinishForegroundCall,
  ForegroundEnd,
} from '../storage/accounting/call-types.js'

export interface StartedForegroundSource {
  readonly call: CallStart
  readonly inputTokens: number
}

/** Source commands, not another Store or a test-only persistence interface. start owns its
 * native operations' actual exits, including when a result waiter rejects before those exits. */
export interface ForegroundSourceCommands {
  hasToolCall(id: string): boolean
  start(request: Readonly<GenerateOptions>, signal: AbortSignal): Promise<StartedForegroundSource>
  /** Atomic raw/end acceptance only; Source calls it inside a short ordered action. */
  finish(input: FinishForegroundCall): Promise<CallEnd>
  /** Independent end-addressed bills/Native IO, outside Ordered and joined by Source.actual. */
  settle(input: FinishForegroundCall, end: CallEnd): Promise<void>
  /** Synchronously fix this raw and its actual last header. The returned source action runs in
   * the short raw/end acceptance, never re-enters this queue or waits for Binding/DSH closure.
   * Only proven no-start/rollback may accept unassociated; ambiguous commit faults recovery instead. */
  captureStartFailure(event: SessionEvent): (cause: unknown) => Promise<void>
}

export interface ForegroundSourceInput {
  readonly agent: Agent
  readonly binding: Pick<Binding, 'coordinator' | 'run' | 'ordered' | 'signal'>
  readonly sink: ForegroundSourceSink
  readonly request: GenerateOptions
  /** The real admitted step from the synchronous event feed, never a later "current step" read. */
  readonly position: { readonly turn: number; readonly step: number }
  readonly next: () => AsyncIterable<StreamChunk>
  readonly commands: ForegroundSourceCommands
}

interface SourceReceiver {
  readonly position: { readonly turn: number; readonly step: number }
  readonly actual: Promise<CallEnd | undefined>
  start(frame: Extract<AssistantStreamFrame, { type: 'start' }>, rawPrefix: number): void
  frame(frame: AssistantStreamFrame): void
  raw(event: SessionEvent, preceding: Promise<unknown>): Promise<void>
  unstarted(event: SessionEvent<'turn/end'>, failure: { readonly cause: unknown } | undefined): void
  fail(cause: unknown): void
}

type ForegroundTerminalCommit =
  { readonly input: FinishForegroundCall; readonly end: CallEnd } | { readonly cause: unknown }

interface ForegroundRawReservation {
  readonly event: SessionEvent
  readonly outcome: PromiseWithResolvers<ForegroundEnd>
  readonly accepted: Promise<CallEnd>
}

/** One Binding's source consumer shares this exact synchronous feed and its actual close. */
export interface UnclaimedForegroundSettlement {
  readonly start: Extract<AssistantStreamFrame, { type: 'start' }>
  readonly end: Extract<AssistantStreamFrame, { type: 'end' }>
  readonly event: SessionEvent
}
export type ForegroundRawClaim =
  | { readonly kind: 'linked'; accept(preceding: Promise<unknown>): Promise<void> }
  | { readonly kind: 'unclaimed'; readonly settlement: Promise<UnclaimedForegroundSettlement> }

export interface ForegroundSessionSource {
  observe(event: SessionEvent, claim: ForegroundRawClaim | undefined): void
  close(): Promise<void>
}

/** One Binding installs the synchronous feed before any stream factory. It owns only the current
 * real SDK start/claim and issued receivers, never a history lookup or a reconstructed last call. */
export class ForegroundSourceSink {
  private readonly receivers = new Set<SourceReceiver>()
  private readonly releases: (() => unknown)[] = []
  private awaiting: SourceReceiver | undefined
  private awaitingFailure:
    { readonly receiver: SourceReceiver; readonly cause: unknown } | undefined
  private current:
    | {
        start: Extract<AssistantStreamFrame, { type: 'start' }>
        chunks: number
        receiver: SourceReceiver | undefined
        unclaimed: Map<
          number,
          {
            readonly event: SessionEvent
            readonly proof: PromiseWithResolvers<UnclaimedForegroundSettlement>
          }
        >
      }
    | undefined
  private closing: Promise<void> | undefined
  private readonly session
  private readonly persistenceIdentity: symbol
  private readonly token: object
  private source: ForegroundSessionSource | undefined

  constructor(
    private readonly agent: Agent,
    private readonly binding: Pick<Binding, 'coordinator' | 'addCleanup' | 'token'>,
    private readonly onFailure: (cause: unknown) => void,
  ) {
    if (binding.coordinator.agent !== agent)
      throw new Error('Foreground source sink has a different DSH owner')
    this.session = agent.session
    this.persistenceIdentity = binding.coordinator.persistenceIdentity
    this.token = binding.token
    // Admission is checked before installing anything. Partial registration is still owned by this
    // exact Binding cleanup; constructor rejection does not orphan an installed listener.
    binding.addCleanup(() => this.close())
    try {
      this.releases.push(
        agent.ctx.on('session/event', (session, event) => this.receiveRaw(session, event), {
          global: true,
        }),
      )
      this.releases.push(
        agent.ctx.on('agent/error', ({ agent: subject, turn, step, error }) => {
          const receiver = this.awaiting
          if (
            subject === agent &&
            receiver !== undefined &&
            receiver.position.turn === turn &&
            receiver.position.step === step
          ) {
            this.awaitingFailure ??= { receiver, cause: error } // One anticipated call keeps its original driver error only.
          }
        }),
      )
      this.releases.push(
        agent.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
          if (subject !== agent) return
          try {
            this.receive(frame)
          } catch (cause: unknown) {
            for (const candidate of this.current?.unclaimed.values() ?? [])
              candidate.proof.reject(cause)
            for (const receiver of this.receivers) receiver.fail(cause)
            onFailure(cause)
          }
        }),
      )
      this.releases.push(
        agent.ctx.effect(() => () => {
          for (const candidate of this.current?.unclaimed.values() ?? [])
            candidate.proof.reject(
              new Error('Unclaimed SDK source scope exited before its real end'),
            )
          if (this.receivers.size !== 0) {
            const cause = new Error(
              'Foreground source scope exited before its terminal notification',
            )
            for (const receiver of this.receivers) receiver.fail(cause)
          }
        }),
      )
    } catch (cause: unknown) {
      void this.close().then(
        () => undefined,
        () => undefined,
      )
      throw cause
    }
  }

  /** Synchronous raw notification: reserve the exact receiver source before passing it to
   * SSI. Unclaimed settlements retain only their own genuine SDK start/end responsibility. */
  private receiveRaw(session: Session, event: SessionEvent): void {
    if (session !== this.agent.session) return
    const current = this.current
    const receiver = current?.receiver
    if (
      event.type === 'turn/end' &&
      this.awaiting !== undefined &&
      this.awaiting.position.turn === event.data.turn
    ) {
      const waiting = this.awaiting
      const failure = this.awaitingFailure
      // This exact real turn has no future SDK start. It does not prove that an outer
      // prefetch/iterator exited; the receiver still owns that separate IO obligation.
      waiting.unstarted(event, failure?.receiver === waiting ? failure : undefined)
    }
    let claim: ForegroundRawClaim | undefined
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      if (receiver !== undefined)
        claim = { kind: 'linked', accept: (preceding) => receiver.raw(event, preceding) }
      else if (current !== undefined && this.source !== undefined) {
        const proof = Promise.withResolvers<UnclaimedForegroundSettlement>()
        void proof.promise.then(
          () => undefined,
          () => undefined,
        )
        current.unclaimed.set(event.seq, { event, proof })
        claim = { kind: 'unclaimed', settlement: proof.promise }
      }
    }
    this.source?.observe(event, claim)
  }

  /** Transient exact ownership, with one consumer rather than another current-attempt registry.
   * Source close keeps this feed for its issued producers/accepts, not future external tools. */
  connectSource(source: ForegroundSessionSource): () => void {
    if (this.closing !== undefined || this.source !== undefined)
      throw new Error('Foreground source feed already belongs to a consumer or is closing')
    this.source = source
    return () => {
      if (this.source !== source) throw new Error('Foreground source consumer ownership was lost')
      this.source = undefined
    }
  }

  /** Pure exact generation check; an old source can never claim its replacement's stream feed. */
  assertTarget(agent: Agent, binding: object): void {
    if (
      agent !== this.agent ||
      binding !== this.binding ||
      agent.session !== this.session ||
      agent.ctx.get('sessionPersistence')?.identity !== this.persistenceIdentity ||
      this.binding.token !== this.token ||
      this.closing !== undefined
    )
      throw new Error('Foreground source sink identity or admission mismatch')
  }

  register(receiver: SourceReceiver): { finish(): void; release(): void } {
    if (this.closing !== undefined) throw new Error('Foreground source sink is closing')
    if (
      this.receivers.has(receiver) ||
      this.awaiting !== undefined ||
      this.current?.receiver !== undefined
    ) {
      throw new Error('Foreground source start was already claimed')
    }
    this.receivers.add(receiver)
    if (this.current === undefined) this.awaiting = receiver
    else {
      const current = this.current
      const start = current.start
      if (start.turn !== receiver.position.turn || start.step !== receiver.position.step) {
        this.receivers.delete(receiver)
        throw new Error('Foreground source claim has a different real step')
      }
      current.receiver = receiver
      try {
        receiver.start(start, current.chunks)
      } catch (cause: unknown) {
        if (current.receiver === receiver) current.receiver = undefined
        this.receivers.delete(receiver)
        throw cause
      }
    }
    return {
      // A verified pre-live.start factory exit retires its anticipated frame immediately; an actual
      // current start stays claimed until its real end, so it cannot be reused after local failure.
      finish: () => {
        if (this.awaiting === receiver) this.awaiting = undefined
        if (this.awaitingFailure?.receiver === receiver) this.awaitingFailure = undefined
        // During detach an issued receiver may retire after its own IO without a later SDK
        // end. Sink admission is already sealed; that retired execution cannot claim new raw.
        if (this.closing !== undefined && this.current?.receiver === receiver)
          this.current.receiver = undefined
      },
      release: () => {
        if (!this.receivers.delete(receiver))
          throw new Error('Foreground source receiver ownership was lost')
        if (this.awaiting === receiver) this.awaiting = undefined
        if (this.awaitingFailure?.receiver === receiver) this.awaitingFailure = undefined
      },
    }
  }

  /** No model/SQL close: stop claims, join existing actual sources, then retire only these hooks. */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    const result = Promise.withResolvers<void>()
    this.closing = result.promise
    void (async () => {
      // Source failures remain on their exact actual Promises, already owned by Binding.run.
      // Keep raw/frame delivery until those issued sources exit, then close their consumer's
      // accepted raw tail. No future external step/tool completion belongs to this wait.
      await Promise.allSettled([...this.receivers].map((receiver) => receiver.actual))
      const errors: unknown[] = []
      try {
        await this.source?.close()
      } catch (cause: unknown) {
        errors.push(cause)
      }
      for (const release of this.releases.splice(0).reverse()) {
        try {
          await release()
        } catch (cause: unknown) {
          errors.push(cause)
        }
      }
      this.current = undefined
      this.awaiting = undefined
      if (errors.length === 1) throw errors[0]
      if (errors.length !== 0)
        throw new AggregateError(errors, 'Foreground source sink cleanup failed')
    })().then(result.resolve, result.reject)
    return result.promise
  }

  private receive(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      if (this.current !== undefined)
        throw new Error('A foreground SDK attempt started before the previous end')
      const receiver = this.awaiting
      this.awaiting = undefined
      this.awaitingFailure = undefined
      const start = Object.freeze({ ...frame }) // Own fixed scalar proof; SDK notifications are readonly, not shared frozen objects.
      this.current = { start, chunks: 0, receiver, unclaimed: new Map() }
      receiver?.start(start, 0)
      return
    }
    const current = this.current
    if (
      current === undefined ||
      current.start.attemptId !== frame.attemptId ||
      frame.index !== current.chunks
    ) {
      throw new Error('Foreground SDK frame has no exact continuous current start')
    }
    if (frame.type === 'chunk') current.chunks++
    else frame = Object.freeze({ ...frame, outcome: Object.freeze({ ...frame.outcome }) })
    current.receiver?.frame(frame)
    if (frame.type === 'end' && this.current === current) {
      for (const candidate of current.unclaimed.values()) {
        if (
          current.receiver === undefined &&
          frame.outcome.kind === 'committed' &&
          frame.outcome.seq === candidate.event.seq &&
          frame.outcome.eventType === candidate.event.type
        ) {
          candidate.proof.resolve(
            Object.freeze({ start: current.start, end: frame, event: candidate.event }),
          )
        } else
          candidate.proof.reject(new Error('Raw settlement has no exact unclaimed SDK end source'))
      }
      this.current = undefined
    }
  }
}

/** An active source can prove participation before SQL end exists. This view lends its one fixed
 * input rather than copying it into startup, and grants no execution or persistent completion. */
export interface ForegroundLiveReference {
  readonly startActivityId: ActivityId
  readonly routeId: RouteId
  readonly originalPriceActivityId: ActivityId
  readonly input: Readonly<GenerateOptions>
  readonly inputTokens: number
  readonly participation: 'unpulled' | 'observed-pull' | 'exited-unpulled'
}

/** Pure source capture; freeze the detached model graph before lending it to another live call.
 * The AbortSignal remains the real caller's read-only cancellation capability, outside that graph. */
function captureRequest(request: GenerateOptions): GenerateOptions {
  const { signal, ...body } = request
  const fixed = structuredClone(body)
  const pending: object[] = [fixed]
  const seen = new WeakSet<object>()
  while (pending.length !== 0) {
    const value = pending.pop()!
    if (seen.has(value)) continue
    seen.add(value)
    for (const child of Object.values(value) as unknown[])
      if (child !== null && typeof child === 'object') pending.push(child)
    Object.freeze(value)
  }
  return Object.freeze({ ...fixed, ...(signal === undefined ? {} : { signal }) })
}

/** One actual foreground invocation. Network iteration and the SDK's later durable settlement
 * are separate obligations. Only their joined actual Promise belongs to Binding.run; iterator
 * finally never waits for the end frame that the SDK can emit only after iteration returns. */
export class ForegroundSourceOwner {
  readonly stream: AsyncIterable<StreamChunk>
  /** Own IO exit may retire without a SDK business end during detach. undefined creates
   * no SQL fact: an accepted start remains genuinely open for later source reconciliation. */
  readonly actual: Promise<CallEnd | undefined>
  private readonly request: GenerateOptions
  private readonly input: ForegroundSourceInput
  private started!: Promise<StartedForegroundSource>
  private startedValue: StartedForegroundSource | undefined
  private iteratorExited = false
  private readonly terminal = Promise.withResolvers<CallEnd | undefined>()
  private readonly releases: (() => unknown)[] = []
  private registration: { finish(): void; release(): void } | undefined
  private readonly raw = new Map<number, ForegroundRawReservation>()
  private readonly rawAcceptances = new Set<Promise<CallEnd>>()
  private attempt: AssistantStreamFrame['attemptId'] | undefined
  private ended = false
  private pulled: boolean | null = false
  private consumer: AsyncIterator<StreamChunk> | undefined
  private iterator: AsyncIterator<StreamChunk> | undefined
  private advancing: Promise<IteratorResult<StreamChunk>> | undefined
  /** The actual received proof closes admission, while its own IO may still be in flight. */
  private observedEnd:
    Extract<AssistantStreamFrame, { type: 'end' }> | SessionEvent<'turn/end'> | undefined
  private returning: Promise<IteratorResult<StreamChunk>> | undefined
  private streamFailure: { readonly cause: unknown } | undefined
  private terminalFailure: { readonly cause: unknown } | undefined
  /** One current invocation's compact response, needed if DSH cannot commit any raw settlement. */
  private response: AssistantStreamAccumulator | undefined = new AssistantStreamAccumulator()
  private sawTool = false
  private readonly pendingChunks: { readonly chunk: StreamChunk; readonly key: string }[] = []
  private rawChunkCount = 0
  private readonly removedRawChunkIndices: number[] = []
  private readonly insertions: { beforeRawChunkIndex: number; chunks: JsonValue[] }[] = []

  constructor(input: ForegroundSourceInput) {
    // Pure capture of this invocation's source/command ownership; mutable caller containers cannot
    // change the position, exact Binding or writer methods after registration.
    input = Object.freeze({
      ...input,
      position: Object.freeze({ ...input.position }),
      commands: Object.freeze({
        hasToolCall: input.commands.hasToolCall.bind(input.commands),
        start: input.commands.start.bind(input.commands),
        finish: input.commands.finish.bind(input.commands),
        settle: input.commands.settle.bind(input.commands),
        captureStartFailure: input.commands.captureStartFailure.bind(input.commands),
      }),
    })
    this.input = input
    if (
      input.request.sessionId !== input.agent.id ||
      input.binding.coordinator.agent !== input.agent ||
      input.request.signal === undefined
    )
      throw new Error('Foreground source identities do not match')
    for (const value of [input.position.turn, input.position.step]) {
      if (!Number.isSafeInteger(value) || value < 1)
        throw new TypeError('Foreground source requires a real turn and step')
    }
    // Pure ingress snapshot. The original frozen LOOP object is never changed, and later middleware
    // changes cannot rewrite the input or controls handed to this invocation's start command.
    this.request = captureRequest(input.request)
    const completed = Promise.withResolvers<CallEnd | undefined>()
    // Refuse a draining/foreign Binding before any listener or start command is installed. The
    // accepted responsibility also owns partial registration failure and its exact cleanup.
    this.actual = input.binding.run(() => completed.promise)
    void this.actual.then(
      () => undefined,
      () => undefined,
    )
    try {
      input.sink.assertTarget(input.agent, input.binding)
      this.registerReceiver()
      this.assertSourceValid()
      // The command synchronously fixes its raw/source capture, then owns calculation outside
      // Ordered. No cached/no-pull terminal may make this queue wait for its unfinished start.
      this.started = input.commands.start(this.request, input.binding.signal)
      void this.started.then(
        (value) => {
          this.startedValue = value
        },
        () => undefined,
      )
    } catch (cause: unknown) {
      this.rejectTerminal(cause)
      void this.join().then(completed.resolve, completed.reject)
      throw cause
    }
    this.stream = {
      [Symbol.asyncIterator]: () => {
        if (
          this.consumer !== undefined ||
          this.observedEnd !== undefined ||
          this.returning !== undefined
        )
          throw new Error('Foreground stream was iterated outside its actual lifetime')
        return (this.consumer = {
          next: () => this.next(),
          return: () => this.returnAfterAdvance(),
        })
      },
    }
    const stop = () => this.retireAtDetach()
    input.binding.signal.addEventListener('abort', stop, { once: true })
    this.releases.push(() => input.binding.signal.removeEventListener('abort', stop))
    if (input.binding.signal.aborted) stop()
    void this.join().then(completed.resolve, completed.reject)
  }

  /** Detach withdraws future SDK-notification admission, never proves an end or downstream
   * network exit. First join our issued start/Native and exact next/return. A real observed
   * terminal still owns its normal raw/end/entry path; no-returned proof is invented here. */
  private retireAtDetach(): void {
    void Promise.allSettled([this.started, this.returnAfterAdvance()]).then(() => {
      if (this.ended || this.observedEnd !== undefined || this.raw.size !== 0) return
      this.ended = true
      this.registration?.finish()
      this.terminal.resolve(undefined)
    })
  }

  /** Same exact receiver registration before the start reservation.
   * Partial failure remains owned by this invocation's Binding actual and original join. */
  private registerReceiver(): void {
    const input = this.input
    this.registration = input.sink.register({
      position: input.position,
      actual: this.actual,
      start: (frame, prefix) => {
        this.frame(frame)
        this.rawChunkCount = prefix
        for (let index = 0; index < prefix; index++) this.removedRawChunkIndices.push(index)
      },
      frame: (frame) => {
        if (this.ended) return
        try {
          this.frame(frame)
        } catch (cause: unknown) {
          this.rejectTerminal(cause)
        }
      },
      raw: (event, preceding) => {
        if (
          this.ended ||
          (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') ||
          event.data.turn !== input.position.turn ||
          event.data.step !== input.position.step
        )
          throw new Error('Foreground raw does not belong to its actual admitted source')
        try {
          return this.reserveRaw(event, preceding)
        } catch (cause) {
          this.rejectTerminal(cause)
          throw cause
        }
      },
      unstarted: (event, failure) => {
        if (this.ended) return
        try {
          this.abandonUnstarted(event, failure)
        } catch (cause: unknown) {
          this.rejectTerminal(cause)
        }
      },
      fail: (cause) => this.rejectTerminal(cause),
    })
    this.releases.push(this.registration.release)
  }

  /** Pure instantaneous proof from this exact execution, not a lookup by session/step/hash. */
  readReference(): ForegroundLiveReference | undefined {
    const started = this.startedValue
    // Once an arbitrary factory has been invoked it may have prefetched before throwing.
    // With no returned iterator/pull proof, this owner cannot exclude the real SQL start or
    // upgrade its qualification. Cold input/source reconstruction remains available there.
    if (started === undefined || this.pulled === null) return undefined
    return Object.freeze({
      ...started.call,
      input: this.request,
      inputTokens: started.inputTokens,
      participation: this.pulled
        ? 'observed-pull'
        : this.iteratorExited
          ? 'exited-unpulled'
          : 'unpulled',
    })
  }

  private next(): Promise<IteratorResult<StreamChunk>> {
    if (
      this.advancing !== undefined ||
      this.returning !== undefined ||
      this.observedEnd !== undefined
    )
      throw new Error('Foreground iterator advanced outside its actual lifetime')
    const advancing = this.pull()
    this.advancing = advancing
    const exited = (): void => {
      if (this.advancing === advancing) this.advancing = undefined
    }
    void advancing.then(exited, exited)
    return advancing
  }

  /** This exact returned Promise owns the next operation, including pre-send start/native work. */
  private async pull(): Promise<IteratorResult<StreamChunk>> {
    try {
      await this.started
      this.assertSourceValid()
      // A lawful outer cached response can finish while this next still waits for its start.
      // No transport may begin after the exact terminal; a constructed iterator still returns.
      if (this.observedEnd !== undefined) return await this.closeIterator()
      // No new model pull is issued by a detached Binding. Already pending IO still exits through
      // its actual next/return below, and its observed usage is retained even if not yielded to DSH.
      this.input.binding.signal.throwIfAborted()
      this.request.signal!.throwIfAborted()
      if (this.iterator === undefined) {
        // This is the actual lower factory boundary. A legal middleware can prefetch in its
        // factory, so even constructing it must wait for the real accepted start above.
        this.pulled = null
        const source = this.input.next()
        this.iterator = source[Symbol.asyncIterator]()
      }
      // A lower factory can synchronously cancel or prefetch before returning.
      // It is now an issued responsibility (participation unknown), but abort
      // still prevents this wrapper from issuing a new first next afterwards.
      this.input.binding.signal.throwIfAborted()
      this.request.signal!.throwIfAborted()
      const next = this.iterator!.next.bind(this.iterator)
      this.pulled = true // Transient observed invocation, persisted only with the genuine end.
      const result = await next()
      if (!result.done) this.observeChunk(result.value)
      this.assertSourceValid()
      if (result.done && this.sawTool) this.validateToolCalls()
      return result
    } catch (cause: unknown) {
      this.streamFailure ??= { cause }
      try {
        await this.closeIterator()
      } catch (cleanup: unknown) {
        const errors = [...new Set([cause, cleanup])]
        if (errors.length === 1) throw cause
        const failure = new AggregateError(
          errors,
          'Foreground iteration and actual iterator cleanup failed',
          { cause },
        )
        this.streamFailure = { cause: failure }
        throw failure
      }
      throw cause
    }
  }

  /** Each actual public next contributes exactly its own occurrence. Ordinary repeats and
   * middleware copies keep their order; no private cleanup/lineage channel is consulted. */
  private observeChunk(chunk: StreamChunk): void {
    const fixed = this.response!.push({ time: Date.now(), chunk }).chunk
    if (
      fixed.type === 'tool-call-delta' ||
      (fixed.type === 'block-start' && fixed.blockType === 'tool-call') ||
      (fixed.type === 'block-end' && fixed.block.type === 'tool-call')
    )
      this.sawTool = true
    this.pendingChunks.push({ chunk: fixed, key: canonicalJson(fixed) })
  }

  /** Reject before DSH commits an executable message. DSH owns the failed attempt, including
   * its real chunks and usage. No reservation is made until an original message exists. */
  private validateToolCalls(): void {
    const output = assembleAssistantStream(this.response!.snapshot())
    if (output.finish.kind === 'error' || output.finish.kind === 'aborted') return
    const seen = new Set<string>()
    for (const block of output.blocks()) {
      if (block.type !== 'tool-call') continue
      const { id, name } = block
      if (typeof id !== 'string' || !id || typeof name !== 'string' || !name)
        throw new TypeError('Model tool call requires a nonempty ID and name')
      if (seen.has(id) || this.input.commands.hasToolCall(id))
        throw new TypeError('Model returned a duplicate tool call ID')
      seen.add(id)
    }
  }

  /** Pure current invariant check across awaits; a rejected source never admits another pull. */
  private assertSourceValid(): void {
    if (this.terminalFailure !== undefined) throw this.terminalFailure.cause
  }

  /** Public return cannot retire a still pending next. The original next remains independently
   * observable; this joins its actual exit before the one real iterator return. */
  private async returnAfterAdvance(): Promise<IteratorResult<StreamChunk>> {
    if (this.advancing !== undefined)
      await this.advancing.then(
        () => undefined,
        () => undefined,
      )
    if (this.returning !== undefined) return this.returning
    return this.closeIterator()
  }

  /** A received SDK terminal/real turn-end is control proof, never an IO exit. Join only this
   * invocation's already issued next/return, then confirm its original reserved source position. */
  private afterNetworkExit(confirm: () => void): void {
    const confirmed = (): void => {
      if (this.ended) return
      try {
        confirm()
      } catch (cause: unknown) {
        this.rejectTerminal(cause)
      }
    }
    // The SDK outcome is control proof only. Join our already issued public operations;
    // no additional read or private downstream exit is required before accepting its end.
    void this.returnAfterAdvance().then(confirmed, (cause: unknown) => {
      this.streamFailure ??= { cause }
      confirmed()
    })
  }

  /** Only the exact awaiting receiver's real turn/end proves that SDK start/end will not follow.
   * An outer throw/cancel is retained; actual prefetched output still belongs to this abandoned end. */
  private abandonUnstarted(
    event: SessionEvent<'turn/end'>,
    failure: { readonly cause: unknown } | undefined,
  ): void {
    if (
      this.attempt !== undefined ||
      this.observedEnd !== undefined ||
      event.data.turn !== this.input.position.turn
    ) {
      throw new Error('Unstarted foreground proof does not match its exact awaiting source')
    }
    this.observedEnd = event
    // No later SDK frame can claim this anticipation. Its receiver/actual IO remain owned until
    // join; releasing only this exact anticipation lets a later real turn register independently.
    this.registration?.finish()
    const original =
      failure ??
      (this.request.signal!.aborted ? { cause: this.request.signal!.reason as unknown } : undefined)
    this.afterNetworkExit(() => {
      const terminal: Record<string, JsonValue> = {
        kind: 'sdk-turn-ended-before-start',
        turn: this.input.position.turn,
        step: this.input.position.step,
        ...this.abandonedResponse(),
      }
      if (original !== undefined)
        terminal.error =
          this.streamFailure !== undefined && this.streamFailure.cause !== original.cause
            ? errorChain(
                new AggregateError(
                  [original.cause, this.streamFailure.cause],
                  'Outer source failure and actual foreground iteration failed',
                  { cause: original.cause },
                ),
              )
            : errorChain(original.cause)
      else if (this.streamFailure !== undefined)
        terminal.error = errorChain(this.streamFailure.cause)
      this.acceptTerminal({ kind: 'abandoned', terminal })
    })
  }

  /** Repeat closes join one actual public return. A missing return issues no operation;
   * fulfilled or rejected return settles only this responsibility, never private SDK IO. */
  private closeIterator(): Promise<IteratorResult<StreamChunk>> {
    return (this.returning ??= (async () => {
      if (this.streamFailure === undefined && this.request.signal!.aborted)
        this.streamFailure = { cause: this.request.signal!.reason }
      try {
        return this.iterator?.return === undefined
          ? { done: true, value: undefined }
          : await this.iterator.return()
      } finally {
        this.iteratorExited = true
      }
    })())
  }

  private frame(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      if (frame.turn !== this.input.position.turn || frame.step !== this.input.position.step)
        throw new Error('Foreground start moved outside its fixed step')
      if (this.attempt !== undefined)
        throw new Error('Foreground received another start before its terminal')
      this.attempt = frame.attemptId
      return
    }
    if (this.attempt === undefined || frame.attemptId !== this.attempt)
      throw new Error('Foreground frame has no exact started attempt')
    if (frame.type === 'chunk') {
      if (frame.index !== this.rawChunkCount)
        throw new Error('Foreground raw chunk notifications are not continuous')
      this.rawChunkCount++
      const key = canonicalJson(frame.chunk)
      const match = this.pendingChunks.findIndex((value) => value.key === key)
      if (match < 0) this.removedRawChunkIndices.push(frame.index)
      else {
        this.insertMissing(
          frame.index,
          this.pendingChunks.slice(0, match).map((value) => value.chunk),
        )
        this.pendingChunks.splice(0, match + 1) // Confirmed pieces no longer need a second pending copy.
      }
      return
    }
    if (frame.index !== this.rawChunkCount)
      throw new Error('Foreground terminal lost its raw chunk boundary')
    if (this.observedEnd !== undefined)
      throw new Error('Foreground source observed a second terminal proof')
    this.observedEnd = frame
    this.afterNetworkExit(() => this.confirmFrame(frame))
  }

  private confirmFrame(frame: Extract<AssistantStreamFrame, { type: 'end' }>): void {
    if (frame.outcome.kind === 'abandoned') {
      this.acceptTerminal({
        kind: 'abandoned',
        terminal: {
          kind: 'dsh-abandoned',
          attemptId: frame.attemptId,
          frame: structuredClone(frame),
          ...(this.streamFailure === undefined
            ? {}
            : { error: errorChain(this.streamFailure.cause) }),
          ...this.abandonedResponse(),
        },
      })
      return
    }
    const reserved = this.raw.get(frame.outcome.seq)
    if (
      reserved === undefined ||
      reserved.event.type !== frame.outcome.eventType ||
      this.raw.size !== 1
    )
      throw new Error('Foreground end lost its one exact raw envelope')
    this.acceptTerminal({
      kind: 'committed',
      event: reserved.event,
      endPayload: this.endPayload(reserved.event),
    })
  }

  /** Fix the real raw/header synchronously before the SDK end frame. Only its commit
   * enters the intake's raw chain; independent bills stay on this Source's actual execution. */
  private reserveRaw(event: SessionEvent, preceding: Promise<unknown>): Promise<void> {
    if (this.raw.has(event.seq))
      throw new Error('Foreground source observed one raw envelope twice')
    const failedStart = this.input.commands.captureStartFailure(event)
    const outcome = Promise.withResolvers<ForegroundEnd>()
    const commit = this.commitTerminal(outcome.promise, preceding, failedStart)
    const accepted = commit.then((result) => this.settleTerminal(result))
    this.raw.set(event.seq, { event, outcome, accepted })
    this.rawAcceptances.add(accepted)
    void accepted.catch(() => undefined)
    return commit.then(() => undefined)
  }

  /** Await only this raw's real predecessors/start/outcome OUTSIDE Ordered. The short end
   * writer atomically proves association; a proved no-start raw handoff can succeed even
   * though the Source itself must still fail with its original start error. */
  private async commitTerminal(
    outcome: Promise<ForegroundEnd>,
    preceding: Promise<unknown>,
    failedStart?: (cause: unknown) => Promise<void>,
  ): Promise<ForegroundTerminalCommit> {
    const fixed = await outcome
    await preceding
    const result = await this.started!.then(
      (started) => ({ started }),
      (cause) => ({ cause: cause as unknown }),
    )
    if ('cause' in result) {
      if (failedStart !== undefined) {
        try {
          await this.input.binding.ordered.captureCurrent(() => failedStart(result.cause))
        } catch (acceptance) {
          if (acceptance === result.cause) throw acceptance
          throw new AggregateError(
            [result.cause, acceptance],
            'Foreground start failure and its raw handoff failed',
            { cause: result.cause },
          )
        }
      }
      return result
    }
    const raw = fixed.kind === 'committed' ? (fixed.event as SessionEvent) : null
    const payload = fixed.kind === 'committed' ? fixed.endPayload : fixed.terminal
    const observed = validateForegroundTermination(readActualForegroundResponse(raw, payload), null)
    const input: FinishForegroundCall = {
      startActivityId: result.started.call.startActivityId,
      end: fixed,
      source: 'live',
      pullObserved: observed ? true : this.pulled,
      inputTokens: result.started.inputTokens,
    }
    const end = await this.input.binding.ordered.captureCurrent(() =>
      this.input.commands.finish(input),
    )
    return { input, end }
  }

  /** These independent entries join this Source.actual; they neither hold its raw position
   * nor change the already committed end. Each writer uses that real end's idempotence key. */
  private async settleTerminal(result: ForegroundTerminalCommit): Promise<CallEnd> {
    if ('cause' in result) throw result.cause
    this.input.binding.ordered.assertOutsideExecution()
    await this.input.commands.settle(result.input, result.end)
    return result.end
  }

  /** Adopt only a real terminal outcome. Raw uses its already reserved position; abandonment
   * without raw reserves at this terminal, without inventing any raw event or source identity. */
  private acceptTerminal(end: ForegroundEnd): void {
    if (this.ended) throw new Error('Foreground source received a second terminal outcome')
    let accepted: Promise<CallEnd>
    if (end.kind === 'committed') {
      const event = end.event as SessionEvent
      const reserved = this.raw.get(event.seq)
      if (reserved === undefined || reserved.event !== event || this.raw.size !== 1)
        throw new Error('Committed terminal has no one exact reserved raw source')
      accepted = reserved.accepted
      reserved.outcome.resolve(end)
    } else {
      if (this.raw.size !== 0)
        throw new Error('Abandoned SDK terminal conflicts with an already observed raw settlement')
      accepted = this.commitTerminal(Promise.resolve(end), Promise.resolve()).then((result) =>
        this.settleTerminal(result),
      )
    }
    // Only successful reservation adopts this terminal. A synchronous invariant failure must still
    // reject terminal through the callback's error boundary instead of leaving its Promise pending.
    this.ended = true
    this.registration?.finish()
    this.raw.clear()
    void accepted.then(this.terminal.resolve, this.terminal.reject)
  }

  private rejectTerminal(cause: unknown): void {
    if (this.ended) return
    this.ended = true
    this.terminalFailure = { cause }
    this.registration?.finish()
    for (const reserved of this.raw.values()) reserved.outcome.reject(cause)
    this.raw.clear()
    this.terminal.reject(cause)
  }

  /** Only actual missing response and diagnostics enter this end.
   * The real raw event remains unchanged and is never used as a cleanup exit proof. */
  private endPayload(event: SessionEvent): JsonValue | null {
    const payload: Record<string, JsonValue> = {}
    if (this.streamFailure !== undefined) payload.error = errorChain(this.streamFailure.cause)
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')
      throw new Error('Foreground terminal has no assistant raw')
    this.insertMissing(
      this.rawChunkCount,
      this.pendingChunks.map((value) => value.chunk),
    )
    this.pendingChunks.length = 0
    if (this.removedRawChunkIndices.length !== 0 || this.insertions.length !== 0) {
      const difference: ForegroundResponseDifference = {
        removedRawChunkIndices: this.removedRawChunkIndices,
        insertions: this.insertions,
      }
      payload.responseDifference = JSON.parse(canonicalJson(difference)) as JsonValue
    }
    return Object.keys(payload).length === 0 ? null : payload
  }

  /** Only pieces missing from real raw enter the durable response difference. Same-position gaps
   * coalesce in actual observation order; confirmed normal output is not duplicated in payload. */
  private insertMissing(position: number, chunks: readonly StreamChunk[]): void {
    if (chunks.length === 0) return
    const values = chunks.map((value) => JSON.parse(canonicalJson(value)) as JsonValue)
    const last = this.insertions.at(-1)
    if (last?.beforeRawChunkIndex === position) {
      for (const value of values) last.chunks.push(value)
    } else this.insertions.push({ beforeRawChunkIndex: position, chunks: values })
  }

  /** Abandonment has no raw body to borrow. The complete actual current response is necessary
   * missing material, not a copy of any persisted response or evidence of successful generation. */
  private abandonedResponse(): Record<string, JsonValue> {
    const observed = expandAssistantStream(this.response!.snapshot()).map(
      (value) => JSON.parse(canonicalJson(value.chunk)) as JsonValue,
    )
    const payload: Record<string, JsonValue> =
      observed.length === 0
        ? {}
        : {
            responseDifference: {
              removedRawChunkIndices: [],
              insertions: [{ beforeRawChunkIndex: 0, chunks: observed }],
            },
          }
    return payload
  }

  /** Join issued responsibilities before removing their precise source listeners. A cleanup error
   * propagates after both sides exit; it cannot be hidden by an already rejected result waiter. */
  private async join(): Promise<CallEnd | undefined> {
    const results = await Promise.allSettled([
      this.terminal.promise,
      ...(this.started === undefined ? [] : [this.started]),
    ])
    // Even terminal/source failure must join an already issued next and the one return
    // before retiring listeners or lending the guard to a successor Binding.
    const iteration = await Promise.allSettled([this.returnAfterAdvance()])
    // Every reserved candidate is actual issued queue responsibility, even when its frame proof
    // failed. Terminal/public cursor exit forbids any further source reservation for this invocation.
    const raw = await Promise.allSettled([...this.rawAcceptances])
    this.rawAcceptances.clear()
    // Both actual IO and the end accept have exited. No later public/cache reader needs this
    // invocation's response budget; durable missing pieces already belong to its real end payload.
    this.response = undefined
    this.pendingChunks.length = 0
    this.removedRawChunkIndices.length = 0
    this.insertions.length = 0
    const failures = [
      ...new Set(
        [...results, ...iteration, ...raw]
          .filter((value) => value.status === 'rejected')
          .map((value) => value.reason as unknown),
      ),
    ]
    // Retirement has no SQL terminal payload in which to retain a real public-operation
    // failure. Preserve it on this actual instead of hiding it behind successful resource exit.
    if (
      results[0]?.status === 'fulfilled' &&
      results[0].value === undefined &&
      this.streamFailure !== undefined &&
      !failures.includes(this.streamFailure.cause)
    )
      failures.unshift(this.streamFailure.cause)
    if (
      iteration.some((value) => value.status === 'rejected') &&
      this.streamFailure !== undefined &&
      !failures.includes(this.streamFailure.cause)
    )
      failures.unshift(this.streamFailure.cause)
    for (const release of this.releases.splice(0).reverse()) {
      try {
        await release()
      } catch (cause: unknown) {
        failures.push(cause)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length !== 0) {
      const terminal = results[0]!
      const primary =
        terminal.status === 'rejected'
          ? (terminal.reason as unknown)
          : this.streamFailure === undefined
            ? failures[0]
            : this.streamFailure.cause
      throw new AggregateError(failures, 'Foreground source cleanup failed', { cause: primary })
    }
    return (results[0] as PromiseFulfilledResult<CallEnd | undefined>).value
  }
}
