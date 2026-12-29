import type { Agent } from '@deepseek-ai/dsh-agent'
import { providerQuantities } from '../call/provider-usage.js'
import { reconstructCallInputs } from '../call/call-input-reconstruction.js'
import type { CallInputMaterial } from '../call/call-input-reconstruction.js'
import { measureCallOutput } from '../measurement/call-output-readings.js'
import type { ContextMeter } from '../measurement/context-meter.js'
import { readActualForegroundResponse } from '../call/foreground-response.js'
import type { ActualForegroundResponse } from '../call/foreground-response.js'
import {
  MaintenanceResponseAssembler,
  readMaintenanceResponse,
} from '../maintenance/maintenance-response.js'
import { nativeRequestControls } from '../call/request-controls.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { ActualCallInputReading } from '../measurement/actual-call-input-reading.js'
import type { CallDetail } from '../storage/reads/call-detail-reads.js'
import { canonicalJsonHash } from '../storage/core/canonical-json.js'
import type { Binding } from '../storage/core/owner.js'
import { rawCut } from '../storage/primitives.js'
import type { ActivityBasis, ActivityId, RawCut } from '../storage/primitives.js'
import type { SessionStore } from '../storage/session-store.js'
import { prepareEvent } from '../storage/core/source-events.js'
import type {
  CallInputSource,
  CallEnd,
  CallReferenceCapture,
  FinishForegroundCall,
} from '../storage/accounting/call-types.js'
import type { RouteIdentity } from '../storage/accounting/economic-model.js'
import { nativeResult } from './native-result.js'

interface PendingCalculation {
  readonly call: CallDetail
  readonly calculators: readonly ('local' | 'provider')[]
}

/** Accept actual issued call bills and restore only explicit pending calculator obligations.
 * SQL remains the sole end/entry authority. No response, input graph or completed bill is cached. */
export class RuntimeCallAccounting {
  constructor(
    private readonly agent: Agent,
    private readonly binding: Binding<SessionStore>,
    private readonly meter: ContextMeter,
    private readonly intake: SessionSourceIntake,
  ) {}

  /** No relevant predecessor means no public source read. These existing input references
   * are selected at the caller's Ordered position and retain their original price/basis. */
  async rebuildReferences(references: CallReferenceCapture, firstManaged: RawCut) {
    const roots = [
      ...new Set([
        ...(references.cache.kind === 'call' ? [references.cache.callStartActivityId] : []),
        ...(references.hot.kind === 'call' ? [references.hot.callStartActivityId] : []),
      ]),
    ]
    if (roots.length === 0) return new Map()
    const source = await this.intake.readCallInputMaterial(firstManaged)
    return this.rebuildInputs(references.inputs, roots, source, references.basisActivityId)
  }

  /** Addressed immutable payload/replay reads supplement this caller's fixed source only. */
  async rebuildInputs(
    inputs: readonly CallInputSource[],
    roots: readonly ActivityId[],
    source: CallInputMaterial,
    basisActivityId: ActivityBasis,
  ) {
    const ids = [
      ...new Set(
        inputs.flatMap((input) =>
          input.purpose === 'foreground'
            ? input.inputOverridePayloadId === null
              ? []
              : [input.inputOverridePayloadId]
            : input.parts.flatMap((part) => ('payloadId' in part ? [part.payloadId] : [])),
        ),
      ),
    ]
    const ends = [
      ...new Set(
        inputs.flatMap((input) =>
          input.purpose === 'foreground'
            ? []
            : input.parts.flatMap((part) =>
                'replayEndActivityId' in part ? [part.replayEndActivityId] : [],
              ),
        ),
      ),
    ]
    const payloads =
      ids.length === 0 ? [] : await this.binding.store.readPayloads({ payloadIds: ids })
    const replays =
      ends.length === 0
        ? []
        : await this.binding.store.readMaintenanceReplays({ endActivityIds: ends })
    return reconstructCallInputs({ inputs, basisActivityId }, roots, source, payloads, replays)
  }

  /** The end writer atomically records obligations. These entries complete only this call,
   * with independent provider evidence and local actual exit even during Binding shutdown. */
  async settle(
    input: FinishForegroundCall,
    end: CallEnd,
    reading: ActualCallInputReading | undefined,
    route: RouteIdentity,
  ) {
    const { binding } = this
    binding.ordered.assertOutsideExecution()
    if (input.pullObserved === false) return
    if (reading === undefined) {
      throw new Error('Actual foreground end lost its accepted input reading')
    }
    const raw = input.end.kind === 'committed' ? prepareEvent(input.end.event).event : null
    const payload = input.end.kind === 'committed' ? input.end.endPayload : input.end.terminal
    const actual = readActualForegroundResponse(raw, payload)
    await binding.ordered.captureCurrent(() =>
      binding.store.acceptProviderCallEntry({
        dependsOnActivityId: end.endActivityId,
        quantities: providerQuantities(actual.usage),
      }),
    )
    const local = await nativeResult(this.foregroundOutput(actual, route, input.pullObserved))
    await binding.ordered.captureCurrent(() =>
      binding.store.acceptLocalCallEntry({
        dependsOnActivityId: end.endActivityId,
        inputTokens: reading.inputTokens,
        ...local,
        cacheRead: reading.cacheInput.sharedPrefixTokens,
        cacheWrite:
          reading.cacheInput.sharedPrefixTokens === null
            ? null
            : reading.inputTokens - reading.cacheInput.sharedPrefixTokens,
      }),
    )
  }

  /** Only existing ended-call pending PKs are resumed; this never re-executes a model or
   * adopts a newer route price. The Binding actual owns every read and Native exit. */
  completePendingCalls(at: (cut: RawCut) => CallInputMaterial): Promise<void> {
    this.binding.assertCurrent()
    return this.binding.run(async (signal) => {
      const material = at(rawCut(this.agent.session.seq))
      let cursor: ActivityId | null = null
      for (;;) {
        signal.throwIfAborted()
        const page = await this.binding.ordered.captureCurrent(() =>
          this.binding.store.readPendingCallCalculations({
            afterStartActivityId: cursor,
            limit: 128,
          }),
        )
        const selected = await this.selectPending(page.items)
        const roots = selected.flatMap(({ call, calculators }) =>
          calculators.includes('local') && call.local === null ? [call.startActivityId] : [],
        )
        const graph =
          roots.length === 0
            ? []
            : await this.binding.ordered.captureCurrent(() =>
                this.binding.store.readCallInputSources({
                  startActivityIds: roots,
                  basisActivityId: page.basisActivityId,
                }),
              )
        const rebuilt =
          roots.length === 0
            ? new Map()
            : await this.rebuildInputs(graph, roots, material, page.basisActivityId)
        for (const item of selected) {
          await this.completePendingCall(item, material, rebuilt, signal)
        }
        if (!page.hasMore) return
        if (page.nextCursor === null || (cursor !== null && page.nextCursor <= cursor)) {
          throw new Error('Pending calculator page did not advance its real PK')
        }
        cursor = page.nextCursor
      }
    })
  }

  private async selectPending(
    items: Awaited<ReturnType<SessionStore['readPendingCallCalculations']>>['items'],
  ): Promise<readonly PendingCalculation[]> {
    const selected: PendingCalculation[] = []
    for (const item of items) {
      const details = await this.binding.ordered.captureCurrent(() =>
        this.binding.store.readCallDetails({ kind: 'call', startActivityId: item.startActivityId }),
      )
      const call = details.calls[0]
      if (
        details.calls.length !== 1 ||
        call === undefined ||
        call.startActivityId !== item.startActivityId ||
        call.end?.activityId !== item.end.activityId ||
        call.purpose !== item.purpose ||
        call.basisActivityId !== item.inputBasisActivityId
      ) {
        throw new Error('Pending calculator lost its real addressed call/end')
      }
      selected.push({ call, calculators: item.calculators })
    }
    return selected
  }

  /** Each original end/entry writer proves acceptance once; failed local IO leaves its real
   * pending obligation for recovery, with no inferred zero or replacement provider usage. */
  private async completePendingCall(
    { call, calculators }: PendingCalculation,
    material: CallInputMaterial,
    rebuilt: Awaited<ReturnType<RuntimeCallAccounting['rebuildInputs']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const end = call.end
    if (end === null) throw new Error('Pending calculator has no actual end')
    const actual = this.pendingForeground(call, material)
    const response =
      call.purpose === 'foreground'
        ? null
        : call.response === null
          ? undefined
          : readMaintenanceResponse(call.response)
    if (response === undefined) {
      throw new Error('Pending maintenance calculator lost its accepted four-column response')
    }
    const usage = actual !== null ? actual.usage : response!.streamOutcome.usage
    if (calculators.includes('provider') && call.provider === null) {
      await this.binding.ordered.captureCurrent(() =>
        this.binding.store.acceptProviderCallEntry({
          dependsOnActivityId: end.activityId,
          quantities: providerQuantities(usage),
        }),
      )
    }
    if (calculators.includes('local') && call.local === null) {
      signal.throwIfAborted()
      const input = rebuilt.get(call.startActivityId)
      if (input === undefined) {
        throw new Error('Pending local calculator lost its exact selected input reconstruction')
      }
      const inputTokens = await nativeResult(
        this.meter.countRequest(
          {
            messages: input.messages,
            ...nativeRequestControls(input.controls),
          },
          signal,
        ),
      )
      const output = await nativeResult(
        actual === null
          ? measureCallOutput(call.response!, this.meter, signal)
          : this.foregroundOutput(
              actual,
              {
                provider: call.route.provider,
                model: call.route.model,
              },
              end.pullObserved,
              signal,
            ),
      )
      await this.binding.ordered.captureCurrent(() =>
        this.binding.store.acceptLocalCallEntry({
          dependsOnActivityId: end.activityId,
          inputTokens,
          ...output,
          cacheRead: call.cacheInput.sharedPrefixTokens,
          cacheWrite:
            call.cacheInput.sharedPrefixTokens === null
              ? null
              : inputTokens - call.cacheInput.sharedPrefixTokens,
        }),
      )
    }
  }

  /** Pure lookup against the exact durable output RawRef; terminal NULL never borrows usage. */
  private pendingForeground(call: CallDetail, material: CallInputMaterial) {
    if (call.purpose !== 'foreground') return null
    const ref = call.end!.raw
    let event = null
    if (ref !== null) {
      const source = material.rawPrefix[ref.seq]
      if (
        source === undefined ||
        source.type !== ref.eventType ||
        canonicalJsonHash(source).hash !== ref.eventHash
      ) {
        throw new Error('Pending output differs from its complete durable raw source')
      }
      event = source
    }
    return readActualForegroundResponse(event, call.terminal?.value ?? null)
  }

  private foregroundOutput(
    actual: ActualForegroundResponse,
    route: RouteIdentity,
    pullObserved: boolean | null,
    signal?: AbortSignal,
  ) {
    const assembler = new MaintenanceResponseAssembler(route)
    for (const chunk of actual.chunks) assembler.push({ time: 0, chunk })
    const response = assembler.finish({ kind: 'complete' }, pullObserved).response
    // Issued Source.actual owns this billing exit, rather than a cancelled actor waiter.
    return measureCallOutput(response, this.meter, signal)
  }
}
