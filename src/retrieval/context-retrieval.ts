import type { FetchBlockResult, SearchBlockResult } from './archive-read-types.js'
import { z } from 'zod'
import { archiveIdentity, archiveMessages, archiveSearchDocument } from './archive-content.js'

import type { SearchCorpus, SearchHit, SearchIndex } from './search-index.js'
import type { SessionSourceIntake } from '../source/session-source-intake.js'
import type { Binding, SessionRuntimeReaders } from '../storage/core/owner.js'
import type { SessionStore } from '../storage/session-store.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { prepareBlockPage, prepareBlockSelector } from '../storage/reads/reads.js'
import { prepareArchiveSelection } from '../storage/reads/archive.js'
import { prepareSummaryTaskSelection } from '../storage/reads/summary-task-reads.js'
import { prepareDecisionTaskSelection } from '../storage/reads/decision-task-reads.js'
import { prepareCallDetailSelection } from '../storage/reads/call-detail-reads.js'
import type { Overview } from '../storage/reads/overview.js'
import type { SummaryTaskSelection, SummaryTaskPage } from '../storage/reads/summary-task-reads.js'
import type {
  DecisionTaskSelection,
  DecisionTaskPage,
} from '../storage/reads/decision-task-reads.js'
import type { CallDetailSelection, CallDetails } from '../storage/reads/call-detail-reads.js'
import type {
  BlockPageInput,
  BlockPage,
  BlockSelector,
  CurrentBlock,
} from '../storage/maintenance/block-types.js'
import type { ReadArchiveSelection, ArchiveSelection } from '../storage/reads/archive-types.js'
import { activityId, blockNumber } from '../storage/primitives.js'
import { waitForExecution } from '../runtime/execution.js'

/** External selectors use the original full block identity; SQL owns AND/ambiguity semantics. */
export const TagSelectorSchema = z
  .strictObject({
    number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    hash: z
      .string()
      .regex(/^(?:[A-Za-z0-9_-]{8}|[A-Za-z0-9_-]{43})$/)
      .optional(),
  })
  .refine(
    (value) => value.number !== undefined || value.hash !== undefined,
    'Provide number or hash',
  )
export type TagSelector = z.infer<typeof TagSelectorSchema>
export const FetchBlockSchema = TagSelectorSchema.safeExtend({
  detail: z.enum(['raw', 'reduced', 'minimal', 'distilled']),
})
export const SearchBlockSchema = z.strictObject({
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(50).default(5),
})

/** One exact Binding's archive execution and rebuildable corpus. This owns no business facts,
 * model state, original text cache or second SQL lifecycle. Runtime publication is external. */
export class SessionArchiveReader implements SessionRuntimeReaders {
  readonly #binding: Binding<SessionStore>
  readonly #intake: SessionSourceIntake
  readonly #corpus: SearchCorpus
  readonly #stopping = new AbortController()
  readonly #pending = new Set<Promise<unknown>>()
  #searchTail: Promise<void> = Promise.resolve()
  #closing: Promise<void> | undefined

  constructor(options: {
    readonly binding: Binding<SessionStore>
    readonly intake: SessionSourceIntake
    readonly index: SearchIndex
  }) {
    const { binding, intake, index } = options
    binding.assertCurrent()
    this.#binding = binding
    this.#intake = intake
    this.#corpus = index.borrowCorpus(binding.token)
    // Only this Binding returns its corpus. Plugin-final global index disposal is a different
    // owner and cannot be substituted for a normal session detach/rebind.
    binding.addCleanup(() => this.#close())
  }

  /** Pure product reads share this exact published object and its existing Binding/Pin.
   * They never expand source bodies, query Native or create measurement facts. */
  readOverview(signal?: AbortSignal): Promise<Overview> {
    return this.#readProduct(() => this.#binding.store.readOverview(), signal)
  }
  readBlocks(input: BlockPageInput, signal?: AbortSignal): Promise<BlockPage> {
    const fixed = prepareBlockPage(input)
    return this.#readProduct(() => this.#binding.store.readBlocks(fixed), signal)
  }
  readBlock(input: BlockSelector, signal?: AbortSignal): Promise<CurrentBlock | undefined> {
    const fixed = prepareBlockSelector(input)
    return this.#readProduct(() => this.#binding.store.readBlock(fixed), signal)
  }
  readArchiveSelection(
    input: ReadArchiveSelection,
    signal?: AbortSignal,
  ): Promise<ArchiveSelection> {
    const fixed = prepareArchiveSelection(input)
    return this.#readProduct(() => this.#binding.store.readArchiveSelection(fixed), signal)
  }
  readSummaryTasks(input: SummaryTaskSelection, signal?: AbortSignal): Promise<SummaryTaskPage> {
    const fixed = prepareSummaryTaskSelection(input)
    return this.#readProduct(() => this.#binding.store.readSummaryTasks(fixed), signal)
  }
  readDecisionTasks(input: DecisionTaskSelection, signal?: AbortSignal): Promise<DecisionTaskPage> {
    const fixed = prepareDecisionTaskSelection(input)
    return this.#readProduct(() => this.#binding.store.readDecisionTasks(fixed), signal)
  }
  readCallDetails(input: CallDetailSelection, signal?: AbortSignal): Promise<CallDetails> {
    const fixed = prepareCallDetailSelection(input)
    return this.#readProduct(() => this.#binding.store.readCallDetails(fixed), signal)
  }

  /** Only transient read ownership changes. Capture the queue position synchronously;
   * caller cancellation cannot retire an already issued SQL request or its Pin early. */
  #readProduct<T>(issue: () => Promise<T>, callerSignal?: AbortSignal): Promise<T> {
    this.#binding.assertPublished()
    if (this.#binding.readRuntime() !== this)
      throw new Error('Reader is not this exact published runtime')
    this.#stopping.signal.throwIfAborted()
    callerSignal?.throwIfAborted()
    const pin = this.#binding.borrowSource()
    const actual = pin
      .run(() => this.#binding.ordered.captureCurrent(issue))
      .finally(() => pin.release())
    this.#pending.add(actual)
    const retire = () => {
      this.#pending.delete(actual)
    }
    void actual.then(retire, retire)
    return callerSignal === undefined ? actual : waitForExecution(actual, callerSignal)
  }

  /** Pure ingress fixes the selector before any await; the real execution retains its one Pin. */
  async fetchBlock(input: unknown, callerSignal?: AbortSignal): Promise<FetchBlockResult> {
    canonicalJson(input)
    const args = FetchBlockSchema.parse(input)
    const actual = this.#issue<FetchBlockResult>(
      (signal) =>
        this.#intake.withArchiveSelection(
          {
            kind: 'fetch',
            detail: args.detail,
            ...(args.number === undefined ? {} : { number: blockNumber(args.number) }),
            ...(args.hash === undefined ? {} : { hash: args.hash }),
          },
          async ({ selection, rawPrefix }, readPayloads) => {
            if (selection.kind !== 'fetch')
              throw new Error('Archive fetch returned a different selection kind')
            const block = selection.block
            if (block === null) throw new Error('No matching historical tag in this session')
            const source = archiveIdentity(this.#binding.coordinator.session.id, block, args.detail)
            if (args.detail === 'raw') {
              if (rawPrefix === undefined)
                throw new Error('Archive fetch lost its requested originals')
              return { source, detail: 'raw', messages: archiveMessages(block, rawPrefix) }
            }
            if (block.summary === null)
              throw new Error(
                `Block ${block.blockNumber} has no prepared ${args.detail} representation`,
              )
            const payloadId =
              args.detail === 'distilled'
                ? block.distilledPayloadId
                : args.detail === 'reduced'
                  ? block.summary.reducedPayloadId
                  : block.summary.minimalPayloadId
            if (payloadId === undefined)
              throw new Error(`Block ${block.blockNumber} has no adopted distilled representation`)
            const values = await readPayloads({ payloadIds: [payloadId] })
            const value = values[0]
            if (value?.payloadId !== payloadId || typeof value.value !== 'string')
              throw new Error('Archive fetch lost its fixed summary payload')
            signal.throwIfAborted()
            return { source, detail: args.detail, text: value.value }
          },
          signal,
        ),
      callerSignal,
    )
    // Binding cancellation governs the actual operation; it is not a separate caller wait.
    // A failed public close must not hide an earlier read error behind its abort reason.
    return callerSignal === undefined ? actual : waitForExecution(actual, callerSignal)
  }

  /** Search serialization belongs to this corpus, before its SQL cut. Failed/cancelled callers
   * remain real barriers until their actual predecessor chain and issued IO have exited. */
  async searchBlocks(input: unknown, callerSignal?: AbortSignal): Promise<SearchBlockResult> {
    canonicalJson(input)
    const args = SearchBlockSchema.parse(input)
    const predecessor = this.#searchTail
    const actual = this.#issue<SearchBlockResult>(
      (signal) =>
        this.#intake.withArchiveSelection(
          {
            kind: 'search',
            indexed: this.#corpus.readIndexed().map((identity) => ({
              blockNumber: blockNumber(identity.number),
              hash: identity.hash,
              sealActivityId: activityId(identity.sealActivityId),
            })),
          },
          async ({ selection, rawPrefix }, readPayloads) => {
            if (selection.kind !== 'search')
              throw new Error('Archive search returned a different selection kind')
            const selected = new Map(selection.blocks.map((block) => [block.blockNumber, block]))
            const documents = selection.blocks
              .filter(
                (block) =>
                  !this.#corpus.has({
                    number: block.blockNumber,
                    hash: block.hash,
                    sealActivityId: block.sealActivityId,
                  }),
              )
              .map((block) => {
                if (rawPrefix === undefined || block.sources.kind !== 'raw')
                  throw new Error('Archive search lost its uncached original sources')
                return {
                  ...archiveSearchDocument(block, rawPrefix),
                  hash: block.hash,
                  sealActivityId: block.sealActivityId,
                }
              })
            const operation = this.#corpus.search(documents, args.query, args.limit, signal)
            let outcome: { hits: readonly SearchHit[] } | { cause: unknown }
            try {
              outcome = { hits: await operation }
            } catch (cause: unknown) {
              outcome = { cause }
            }
            const errors = new Set<unknown>('cause' in outcome ? [outcome.cause] : [])
            try {
              await operation.actual
            } catch (cause: unknown) {
              errors.add(cause)
            }
            if (errors.size === 1) throw [...errors][0]
            if (errors.size !== 0)
              throw new AggregateError([...errors], 'Archive search and native exit failed')
            if ('cause' in outcome) throw outcome.cause
            signal.throwIfAborted()
            const references = outcome.hits.map((hit) => {
              const block = selected.get(blockNumber(hit.number))
              if (block === undefined || block.summary === null)
                throw new Error('Search returned a block outside its fixed complete archive')
              return { hit, block, payloadId: block.summary.minimalPayloadId }
            })
            if (references.length === 0) return { matches: [] }
            const values = await readPayloads({
              payloadIds: [...new Set(references.map((reference) => reference.payloadId))],
            })
            const texts = new Map(values.map((value) => [value.payloadId, value.value]))
            signal.throwIfAborted()
            return {
              matches: references.map(({ hit, block, payloadId }) => {
                const minimal = texts.get(payloadId)
                if (typeof minimal !== 'string')
                  throw new Error('Archive search lost its fixed minimal payload')
                return {
                  source: archiveIdentity(this.#binding.coordinator.session.id, block, 'minimal'),
                  minimal,
                  window: hit.window,
                }
              }),
            }
          },
          signal,
        ),
      callerSignal,
      predecessor,
    )
    // This barrier observes actual settlement only. A caller's cancelled waiter is not used.
    this.#searchTail = actual.then(
      () => {},
      () => {},
    )
    return callerSignal === undefined ? actual : waitForExecution(actual, callerSignal)
  }

  /** Register before any consumer/user code or queued wait. Admission merely pairs the same
   * Binding's real execution with its existing source feed; it is not a business completion. */
  #issue<T>(
    execute: (signal: AbortSignal) => Promise<T>,
    callerSignal: AbortSignal | undefined,
    predecessor?: Promise<void>,
  ): Promise<T> {
    this.#binding.assertPublished()
    if (this.#binding.readRuntime() !== this)
      throw new Error('Reader is not this exact published runtime')
    this.#stopping.signal.throwIfAborted()
    callerSignal?.throwIfAborted()
    const signal = AbortSignal.any([
      this.#binding.signal,
      this.#stopping.signal,
      ...(callerSignal === undefined ? [] : [callerSignal]),
    ])
    const admission = Promise.withResolvers<void>()
    const actual = this.#binding.run(async () => {
      await admission.promise
      // Never cancel away this barrier and expose a later cut while its predecessor runs.
      await predecessor
      this.#binding.assertPublished()
      signal.throwIfAborted()
      return execute(signal)
    })
    this.#pending.add(actual)
    const retire = () => {
      this.#pending.delete(actual)
    }
    void actual.then(retire, retire)
    try {
      this.#intake.retainSource(this.#binding, actual)
      admission.resolve()
    } catch (cause: unknown) {
      admission.reject(cause)
    }
    return actual
  }

  /** Close seals only this reader, joins its real operations, then returns its Native corpus.
   * Repetition shares the same actual Promise; no global process/session cache is reset. */
  #close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing
    this.#stopping.abort(new Error('Session archive reader is closing'))
    this.#closing = (async () => {
      const completed = await Promise.allSettled([...this.#pending])
      const errors = new Set<unknown>()
      for (const result of completed) if (result.status === 'rejected') errors.add(result.reason)
      try {
        await this.#corpus.release()
      } catch (cause: unknown) {
        errors.add(cause)
      }
      if (errors.size === 1) throw [...errors][0]
      if (errors.size !== 0)
        throw new AggregateError([...errors], 'Session archive reader close failed')
    })()
    return this.#closing
  }
}
