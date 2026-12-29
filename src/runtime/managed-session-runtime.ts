import type { EffortMapping } from '../call/reasoning-effort.js'
import { readCallComparisonSources } from '../call/call-reference-reading.js'
import { sameActualCallReferences } from '../measurement/actual-call-input-reading.js'
import { composeMaintenanceRuntime } from './composition.js'
import { ManualMaintenanceRecovery } from './manual-recovery.js'
import type { PrecheckCoordinator } from './precheck-coordinator.js'
import type { RuntimeOrdinaryReadings } from './ordinary-readings.js'
import type { MaintenanceExecution } from './maintenance-execution.js'
import { RuntimeExecutionSlots } from './execution-slots.js'
import type { RuntimeRequestControls } from './request-controls.js'
import { RuntimeCallAccounting } from './call-accounting.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { nativeResult } from './native-result.js'
import { RuntimeSourceWindow } from './source-window.js'
import { RuntimeBlockBoundary } from './block-boundary.js'
import { ApplicationDriver } from './application-driver.js'
import { measureActualCallInput } from '../measurement/actual-call-input-reading.js'
import type { ActualCallInputReading } from '../measurement/actual-call-input-reading.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { SessionArchiveReader } from '../retrieval/context-retrieval.js'
import { ForegroundSourceOwner, ForegroundSourceSink } from '../source/foreground-source-owner.js'
import { measureCapturedModelContext } from '../measurement/fixed-context-readings.js'
import type { MaintenanceRetryResult } from '../maintenance/maintenance-events.js'
import type { RolloverTolerance } from '../maintenance/preparation-schedule.js'
import {
  createRequestControlOverrides,
  captureMeterControls,
  fixMeterSource,
  fixRequestControlSource,
  nativeRequestControls,
  partitionRequestControlOverrides,
} from '../call/request-controls.js'
import type { RequestControlOverrides } from '../call/request-controls.js'
import { createForegroundInputOverride } from '../call/request-message-overrides.js'
import { mergePrefix, SessionSourceIntake } from '../source/session-source-intake.js'
import type { SessionSourceEntry } from '../source/session-source-intake.js'
import { ForegroundLane, waitForExecution } from './execution.js'
import { publicShutterMessages } from '../source/shutter-context-projection.js'
import type { ShutterPublicContext } from '../source/shutter-context-projection.js'
import { readRuntimePrice } from './runtime-prices.js'
import type { RuntimePrices } from './runtime-prices.js'
import type { SearchIndex } from '../retrieval/search-index.js'
import type { Binding, SessionRuntimeReaders } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { rawCut } from '../storage/primitives.js'
import type { RawCut } from '../storage/primitives.js'
import type { CallStart } from '../storage/accounting/call-types.js'
import type { RouteIdentity, PriceRuleInput } from '../storage/accounting/economic-model.js'
import type { ContextCapture, PrecheckAcceptance } from '../storage/accounting/context-types.js'
import type { CapturedBlock } from '../storage/maintenance/block-types.js'

export interface ManagedSessionRuntimeOptions {
  readonly agent: Agent
  readonly binding: Binding<SessionStore>
  readonly meter: ContextMeter
  readonly search: SearchIndex
  readonly persistence: SessionPersistence
  readonly entry: SessionSourceEntry
  readonly firstManagedRawBoundary: RawCut
  readonly effortMapping?: EffortMapping | undefined
  readonly prices: RuntimePrices
  readonly tolerance: RolloverTolerance
  readonly onFailure: (cause: unknown) => void
}

/** One actual admitted Binding's business execution. It owns neither SQL/guard closure nor
 * another publication token. The published reader is the actual nine-method ArchiveReader;
 * the only retained body window is the current real K1/open-block source needed for aging/hash.
 * Completed call inputs/pages/results are never cached here as completion or reference facts. */
export class ManagedSessionRuntime {
  readonly readers: SessionRuntimeReaders
  readonly intake: SessionSourceIntake
  readonly application: ApplicationDriver
  private readonly agent: Agent
  private readonly binding: Binding<SessionStore>
  private readonly meter: ContextMeter
  private readonly prices: RuntimePrices
  private readonly sink: ForegroundSourceSink
  private readonly firstManaged: RawCut
  private readonly reportFailure: (cause: unknown) => void
  private readonly sourceWindow: RuntimeSourceWindow
  private readonly boundary: RuntimeBlockBoundary
  private readonly accounting: RuntimeCallAccounting
  private readonly ordinary: RuntimeOrdinaryReadings
  private readonly coordinator: PrecheckCoordinator
  private readonly slots = new RuntimeExecutionSlots()
  private readonly maintenance: MaintenanceExecution
  private readonly requestControls: RuntimeRequestControls
  private readonly manual: ManualMaintenanceRecovery
  private readonly foregroundLane = new ForegroundLane()

  constructor({
    agent,
    binding,
    meter,
    search,
    persistence,
    entry,
    effortMapping,
    firstManagedRawBoundary,
    prices,
    tolerance,
    onFailure,
  }: ManagedSessionRuntimeOptions) {
    binding.assertCurrent()
    this.agent = agent
    this.binding = binding
    this.meter = meter
    this.prices = prices
    this.firstManaged = firstManagedRawBoundary
    this.reportFailure = onFailure
    const prefix = mergePrefix(entry.read, entry.tail, entry.rawEnd)
    this.sourceWindow = new RuntimeSourceWindow(prefix, firstManagedRawBoundary, meter)
    this.application = new ApplicationDriver({ agent, binding, meter })
    const sink = new ForegroundSourceSink(agent, binding, (cause) => this.fail(cause))
    this.sink = sink
    this.intake = this.createIntake(persistence, entry, effortMapping)
    this.boundary = new RuntimeBlockBoundary(agent, binding, meter, this.sourceWindow, this.intake)
    this.accounting = new RuntimeCallAccounting(agent, binding, meter, this.intake)
    const components = composeMaintenanceRuntime({
      agent,
      binding,
      meter,
      prices,
      tolerance,
      intake: this.intake,
      application: this.application,
      sourceWindow: this.sourceWindow,
      boundary: this.boundary,
      accounting: this.accounting,
      slots: this.slots,
      firstManaged: firstManagedRawBoundary,
      onFailure: (cause) => this.fail(cause),
    })
    this.ordinary = components.ordinary
    this.requestControls = components.controls
    this.maintenance = components.maintenance
    this.coordinator = components.precheck
    this.installSourceHooks()
    this.readers = new SessionArchiveReader({ binding, intake: this.intake, index: search })
    this.manual = new ManualMaintenanceRecovery({
      agent,
      binding,
      readers: this.readers,
      intake: this.intake,
      slots: this.slots,
      maintenance: this.maintenance,
      precheck: this.coordinator,
      accounting: this.accounting,
      ordinary: this.ordinary,
      controls: this.requestControls,
      sourceWindow: this.sourceWindow,
      firstManaged: firstManagedRawBoundary,
      onFailure: (cause) => this.fail(cause),
    })
  }

  /** The Intake owns its actual source/pin lifetime; this method adds no source owner. */
  private createIntake(
    persistence: SessionPersistence,
    entry: SessionSourceEntry,
    effortMapping?: EffortMapping,
  ) {
    return new SessionSourceIntake({
      agent: this.agent,
      binding: this.binding,
      sink: this.sink,
      persistence,
      entry,
      correctionFor: (request) =>
        readRuntimePrice(this.prices, { provider: request.provider!, model: request.model! })
          ?.tokenCorrection ?? 1,
      effortMapping,
      replacement: (event, preceding) => this.application.observeReplacement(event, preceding),
      onFailure: (cause) => this.fail(cause),
      loadSummary: (captured) => this.loadSummary(captured),
    })
  }

  /** Address only this captured immutable summary/rating pair, never current block state. */
  private async loadSummary(captured: CapturedBlock) {
    const { summary, rating } = captured.block
    if (summary === null || rating === null) {
      throw new Error('Metric target lacks its captured accepted visible summary/rating')
    }
    const payloads = await this.binding.store.readPayloads({
      payloadIds: [...new Set([summary.reducedPayloadId, summary.minimalPayloadId])],
    })
    const texts = new Map(payloads.map((payload) => [payload.payloadId, payload.value]))
    const reduced = texts.get(summary.reducedPayloadId)
    const minimal = texts.get(summary.minimalPayloadId)
    if (typeof reduced !== 'string' || typeof minimal !== 'string') {
      throw new Error('Accepted summary payload is missing')
    }
    return { summary, rating, reduced, minimal }
  }

  /** SSI already owns the real feed. Only then install metadata/raw/projection consumers;
   * cleanup joins SSI before removing consumers and clearing their finite source windows. */
  private installSourceHooks(): void {
    const { agent, binding } = this
    // Authenticate the newly committed event before ordinary observers may reenter public
    // projection. This metadata-only observer does not reserve SQL or move SSI's raw/seal order.
    const stopMetadata = agent.ctx.on(
      'session/event',
      (session, event) => {
        if (session !== agent.session) return
        try {
          this.sourceWindow.projectionSources.observe(event)
        } catch (cause: unknown) {
          this.fail(cause)
          throw cause
        }
      },
      { prepend: true },
    )
    // Listeners only manage this Binding's transient feed. The original frozen envelopes remain
    // authoritative; no rewritten/current surface becomes original history or hash input.
    const stopRaw = agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return
      try {
        this.sourceWindow.observe(event)
        this.boundary.observe(event)
      } catch (cause: unknown) {
        this.fail(cause)
        throw cause
      }
    })
    binding.addCleanup(async () => {
      await this.intake.close()
      await stopRaw()
      await stopMetadata()
      // The actual feed/issued consumers have exited. These finite borrowed source bodies
      // are no longer needed for K1/open/tool closure, not a durable completion cache.
      this.sourceWindow.clear()
    })
  }

  /** Synchronous user intent only. Empty first prechecks and a healthy canceled wait retain
   * it; actual task/auth/receipt facts, not this flag, prove any work completed. */
  requestRollover(): boolean {
    return this.maintenance.requestRollover()
  }

  /** Both human controls use the same live prompts, including headless responders. */
  get awaitingMaintenanceChoice(): boolean {
    return this.maintenance.awaitingChoice
  }

  /** Restore the committed maintenance instruction before accepting user actions. */
  restoreMaintenanceMode(): Promise<void> {
    return this.maintenance.restoreMode()
  }

  /** Pure observation of the actual recovery execution, never a durable mode or phase. */
  get retryActive(): boolean {
    return this.manual.active
  }

  /** Pure pending intent view for the existing UI message; it grants no execution. */
  get retryWaitingForRequest(): boolean {
    return this.manual.waitingForRequest
  }

  /** One explicit recovery actual, captured by the original Runtime/Session. Public caller
   * cancellation retires only its waiter; Binding and the real source own every issued IO. */
  retryMaintenance(signal?: AbortSignal): Promise<MaintenanceRetryResult> {
    return this.manual.retry(signal)
  }
  /** Internal UI admission port; the same Manual owner preserves the final public result. */
  requestMaintenanceRetry() {
    return this.manual.request()
  }
  get retryFailure(): string | null {
    return this.manual.failure
  }

  /** New foreground admission waits outside its lane. A model error is owned by its actual
   * interaction Promise, never copied into Startup's hard-fault/disabled record. */
  async enterStep(signal: AbortSignal): Promise<() => void> {
    for (;;) {
      for (const gate of [this.manual.actual, this.slots.interaction, this.slots.check])
        if (gate !== undefined) await waitForExecution(gate, signal)
      const release = await this.foregroundLane.acquireForeground(signal)
      if (
        this.manual.actual === undefined &&
        this.slots.interaction === undefined &&
        this.slots.check === undefined
      )
        return release
      // A real failure can be raised while this entry waits for the previous SSI step.
      // Return this transient lease before waiting; recovery must never need our lane.
      release()
    }
  }

  /** Finish only real ended-call obligations. The pending PKs bound every addressed read;
   * provider-only pages never load the input graph. Each old basis/rawEnd/price/cache/NULL is
   * unchanged; sole writers accept calculator entries once and remove their matching pending.
   * This actual Promise includes every issued worker/Native exit, never model re-execution. */
  completePendingCalls(at: (cut: RawCut) => CallInputMaterial): Promise<void> {
    return this.accounting.completePendingCalls(at)
  }

  /** Before publication, finish already accepted end/seal facts from the SAME initialization
   * body. No new end/threshold decision, public read, price/authorization or fake source is made.
   * The real old seal proves whether to compute history; its missing successor is an append fact. */
  recoverBoundary(): Promise<void> {
    this.assertCurrent()
    return this.binding.run((signal) => this.boundary.recover(signal))
  }

  /** Join the previous step and settle its durable boundary before consuming
   * the one-shot intent. A decision retry already runs the current request's check. */
  async prepareBoundary(
    requestSignal: AbortSignal,
  ): ReturnType<ManualMaintenanceRecovery['runRequested']> {
    const predecessor = this.slots.foregroundActual
    if (predecessor !== undefined) await predecessor
    await this.coordinator.prepareBoundary(requestSignal)
    return this.manual.runRequested(requestSignal)
  }

  /** A proposal only: accepting the real start event is the sole numbering fact. Hashing an
   * empty session header is valid; ordinary context measurement still requires real messages. */
  firstBlockStart() {
    return this.boundary.firstBlockStart()
  }

  /** Lend transient admission before returning the genuine pre-step payload. Retirement is
   * accepted terminal metadata or own detach, never proof that external tools/SDK have exited. */
  admitStep(
    turn: number,
    step: number,
    selection: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>,
  ): Promise<void> {
    this.assertCurrent()
    this.requestControls.admit(turn, step, selection)
    const retired = this.intake.admitStep(turn, step)
    void retired.then(undefined, (cause) => this.fail(cause))
    return retired
  }

  /** One real foreground execution owns every retry and the lane's error gate. Each round
   * finishes its lexical source before the next synchronously fixed I is constructed. No old
   * prefix/tail remains retained merely because the user selected retry again. */
  precheck(requestSignal: AbortSignal): Promise<PrecheckAcceptance | undefined> {
    return this.coordinator.precheck(requestSignal)
  }

  /** The actual llm/stream factory hook, before arbitrary lower middleware may prefetch. Source
   * owns genuine SDK next/cleanup/frame/raw/end; this class supplies only the real domain IO. */
  stream(
    request: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    this.assertCurrent()
    if (this.slots.foreground !== undefined || this.requestControls.position === undefined)
      throw new Error('Foreground request has no exclusive real admitted step')
    const { agent, binding } = this
    const position = this.requestControls.position
    const surface = this.sourceWindow.projectionSources.capturePublic(agent.session)
    const rawEnd = rawCut(surface.rawEnd)
    const {
      messages: _messages,
      signal: _signal,
      sessionId: _sessionId,
      ...requestControls
    } = request
    const fixedControls = fixRequestControlSource(requestControls)
    const route = Object.freeze({ provider: fixedControls.provider!, model: fixedControls.model! })
    const logged = {
      loggedHeader: agent.session.requestHeader(),
      loggedToolHistory: agent.session.toolHistory(),
    }
    const mapping = this.intake.effortMapping
    const fixedLogged = fixMeterSource(fixedControls, logged, mapping)
    // The first nonempty ordinary source uses this same public prefix and its fixed step
    // selection. Actual send controls have their own necessary call delta/measurement below.
    const ordinaryControls = this.requestControls.ordinary(logged)
    const ordinary = this.intake.fixContextControls(ordinaryControls, logged)
    const ordinaryOverrides = createRequestControlOverrides(ordinary)
    const ordinaryNative = nativeRequestControls(captureMeterControls(ordinary))
    const overrides = createRequestControlOverrides(fixedLogged)
    const historical = publicShutterMessages(surface, this.firstManaged)
    let reading: ActualCallInputReading | undefined
    let submitted: Promise<CallStart> | undefined
    const source = new ForegroundSourceOwner({
      agent,
      binding,
      sink: this.sink,
      request,
      position,
      next,
      commands: {
        hasToolCall: (id) => this.sourceWindow.hasToolCall(id),
        start: async (actual, signal) => {
          const { messages } = actual
          const controls = captureMeterControls(fixedLogged)
          const price = readRuntimePrice(this.prices, route)
          if (price === undefined)
            throw new TypeError('Actual foreground route has no configured price')
          const capture = await this.intake.captureContext(rawEnd, [])
          // First real nonempty send needs its genuine ordinary baseline before independent start.
          if (capture.quality.baseline === null) {
            await this.establishOrdinaryBaseline(
              capture,
              surface,
              ordinaryNative,
              ordinaryOverrides,
              signal,
            )
          }
          const { scalarOverrides } = partitionRequestControlOverrides(overrides)
          return this.startForegroundInput(
            messages,
            controls,
            capture,
            route,
            price,
            signal,
            (value) => {
              reading = value
              submitted = binding.store.beginForegroundCall({
                route,
                price,
                inputBasisActivityId: capture.basisActivityId,
                generationOptions: scalarOverrides === null ? {} : { scalarOverrides },
                inputOverride: createForegroundInputOverride(historical, messages, overrides),
                actualInputTokens: value.inputTokens,
                cacheInput: value.cacheInput,
                normalHot: value.normalHot,
              })
              return submitted
            },
          )
        },
        finish: (input) => binding.store.finishForegroundCall(input),
        settle: (input, end) => this.accounting.settle(input, end, reading, route),
        captureStartFailure: (event) => this.intake.captureStartFailure(event, () => submitted),
      },
    })
    this.trackForeground(source)
    return source.stream
  }

  /** This single live source owns the slot until its real exit, even after caller cancellation. */
  private trackForeground(source: ForegroundSourceOwner): void {
    this.slots.claimForeground(source, source.actual)
    this.intake.retainSource(this.binding, source.actual)
    void source.actual.then(
      () => {
        this.slots.retireForeground(source)
      },
      (cause) => {
        this.slots.retireForeground(source)
        this.fail(cause)
      },
    )
  }

  /** Only this start's selected reference graph and actual input are measured. This method
   * returns data after Native actual, never a new call identity or execution owner. */
  private async startForegroundInput(
    messages: GenerateOptions['messages'],
    controls: ReturnType<typeof captureMeterControls>,
    capture: ContextCapture,
    route: RouteIdentity,
    price: PriceRuleInput,
    signal: AbortSignal,
    begin: (reading: ActualCallInputReading) => Promise<CallStart>,
  ) {
    const { binding, meter } = this
    const captureReferences = () =>
      readCallComparisonSources({
        store: binding.store,
        liveOwners: () => this.slots.liveReferences(),
        route,
        price,
        signal,
      })
    let sources = await binding.ordered.captureCurrent(captureReferences)
    for (;;) {
      const { references, owners } = sources
      const rebuilt = await this.accounting.rebuildReferences(
        references,
        capture.firstManagedRawBoundary,
      )
      const reading = await nativeResult(
        measureActualCallInput(
          { messages, controls },
          references,
          rebuilt,
          owners.map((view) => ({ readReference: () => view })),
          meter,
          signal,
        ),
      )
      const accepted = await binding.ordered.captureCurrent(async () => {
        const current = await captureReferences()
        if (!sameActualCallReferences(references, current.references, owners, current.owners))
          return { kind: 'changed' as const, sources: current }
        return { kind: 'started' as const, call: await begin(reading) }
      })
      if (accepted.kind === 'started')
        return { call: accepted.call, inputTokens: reading.inputTokens }
      sources = accepted.sources
    }
  }

  /** The first ordinary baseline uses the already fixed surface/controls. Its original
   * precheck commit and history trimming precede the independent foreground start. */
  private async establishOrdinaryBaseline(
    capture: ContextCapture,
    surface: ShutterPublicContext,
    ordinaryNative: ReturnType<typeof nativeRequestControls>,
    ordinaryOverrides: RequestControlOverrides,
    signal: AbortSignal,
  ): Promise<void> {
    const { binding, meter } = this
    if (capture.dependsOnActivityId === null)
      throw new Error('Actual ordinary baseline has no accepted raw source')
    const context = await nativeResult(
      measureCapturedModelContext(
        capture,
        surface,
        ordinaryNative,
        ordinaryOverrides,
        meter,
        signal,
      ),
    )
    const history = await this.sourceWindow.measureHistory(capture, signal)
    await binding.ordered.captureCurrent(() =>
      binding.store.acceptPrecheck({
        context,
        history: { dependsOnActivityId: context.dependsOnActivityId, reading: history },
        blocks: [],
      }),
    )
    this.sourceWindow.trimOriginals(capture, history)
  }

  private assertCurrent(): void {
    this.binding.assertCurrent()
  }
  private fail(cause: unknown): void {
    this.reportFailure(cause) // One actual occurrence owns its original failure; no copied status cache.
    void this.binding
      .drain(cause)
      .then(undefined, (failure) => this.agent.ctx.logger.error(failure))
  }
}
