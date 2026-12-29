import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteStream } from '@deepseek-ai/dsh-api-gateway/client'
import type { RawRefRange } from '../storage/core/source-types.js'
import type { CallDetailSelection } from '../storage/reads/call-detail-reads.js'
import type { ShutterStatus, StatusPages } from './host-status.js'
import { waitForExecution } from '../runtime/execution.js'
import { readLoadedRawRange } from './loaded-range.js'
import { UIReadNoticeSchema, CallDetailSelectionSchema } from './read-codecs.js'
import { equalRawRange, SessionTaskWindow } from './session-task-window.js'
import type { UIReadNotice, UISnapshot } from './protocol.js'
import { subscriptionEnded, type UISubscription, type SessionReadSnapshot } from './view.js'

interface ReadSource {
  readonly baseline: UISnapshot
  readonly cancellation: AbortController
  readonly published: boolean
  stream: RemoteStream<UIReadNotice> | undefined
}
interface ReadOccurrence {
  readonly source: ReadSource
  readonly signal: AbortSignal
  tasks: SessionTaskWindow
  refresh: Promise<void> | undefined
  invalidated: boolean
}
const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
function code(cause: unknown): unknown {
  return cause !== null && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
}
/** Pure protocol classification; unknown errors, including corrupt DTOs, stay hard failures. */
function unavailable(cause: unknown): UISubscription | undefined {
  switch (code(cause)) {
    case 'SESSION_READ_NOT_INITIALIZED':
    case 'SESSION_NEEDS_RECOVERY':
    case 'ENOENT':
      return { state: 'unavailable', message: errorMessage(cause) }
    case 'SESSION_SOURCE_NOT_READY':
    case 'ERR_SHUTTER_TARGET_BUSY':
    case 'shutter/ui-not-ready':
      return { state: 'waiting', message: errorMessage(cause) }
    default:
      return undefined
  }
}
function unwrap<T>(value: RemoteResult<T>): T {
  if (!value.ok) throw value.error
  return value.value
}

/** One borrowed SDK Binding. Source subscription, task window and selected reads have
 * distinct lifetimes; none owns SQL, a whole-history cache or a business completion. */
export class SessionReadView {
  private readonly remote: TypertRemoteNamespaceMap['shutterUI']
  private readonly listeners = new Set<() => void>()
  private readonly pending = new Set<Promise<unknown>>()
  private stopWindow: (() => void) | undefined
  private source: ReadSource | undefined
  private reading: ReadOccurrence | undefined
  private rawRange: RawRefRange | null = null
  private unavailableSource:
    { readonly baseline: UISnapshot; readonly range: RawRefRange | null } | undefined
  private failure:
    | { readonly cause: unknown; readonly range: RawRefRange | null; readonly published: boolean }
    | undefined
  private observation: { readonly snapshot: UISnapshot; readonly ready: boolean } | undefined
  private tail: Promise<void> = Promise.resolve()
  private value: SessionReadSnapshot = {
    subscription: { state: 'loading' },
    overview: null,
    rawRange: null,
    summaryTasks: [],
    decisionTasks: [],
    offline: false,
    sourceSignal: undefined,
  }

  constructor(
    private readonly ctx: Context,
    private readonly binding: Pick<SessionBinding, 'sessionId' | 'eventSource'>,
  ) {
    this.remote = ctx.remote.shutterUI
  }
  getSnapshot = (): SessionReadSnapshot => this.value
  get subscribers(): number {
    return this.listeners.size
  }
  /** Mounted subscribers own this view's observation only, never server resources. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.stopWindow === undefined)
      this.stopWindow = this.binding.eventSource.subscribe(() =>
        this.windowChanged(this.binding.eventSource.getSnapshot().change.kind === 'replace'),
      )
    this.windowChanged()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) void this.close()
    }
  }
  /** One actual global baseline, borrowed by all mounted slots. */
  observe(snapshot: UISnapshot, ready: boolean): void {
    if (this.observation?.snapshot === snapshot && this.observation.ready === ready) return
    this.observation = { snapshot, ready }
    this.windowChanged()
  }
  private publish(next: SessionReadSnapshot): void {
    this.value = next
    for (const notify of this.listeners) notify()
  }
  private track<T>(actual: Promise<T>): Promise<T> {
    this.pending.add(actual)
    void actual.then(
      () => this.pending.delete(actual),
      () => this.pending.delete(actual),
    )
    return actual
  }
  private current(read: ReadOccurrence): boolean {
    return (
      this.reading === read &&
      this.source === read.source &&
      !read.signal.aborted &&
      this.ctx.sessions.binding(this.binding.sessionId) === this.binding
    )
  }
  /** A rendered action can outlive its reader or the binding behind the same session ID. */
  ownsSource(signal: AbortSignal): boolean {
    const read = this.reading
    return read !== undefined && read.signal === signal && this.current(read)
  }
  private assertCurrent(read: ReadOccurrence): void {
    if (!this.current(read)) throw new Error('Session read source has ended')
  }
  /** Actual RPCs remain serialized and joined after a UI waiter cancels. Offline scopes
   * cannot overlap merely because a previous caller stopped waiting for its reply. */
  private issue<T>(
    read: ReadOccurrence,
    send: () => Promise<RemoteResult<T>>,
    waiting?: AbortSignal,
  ): Promise<T> {
    const actual = this.tail.then(async () => {
      this.assertCurrent(read)
      waiting?.throwIfAborted()
      const value = unwrap(await send())
      this.assertCurrent(read)
      return value
    })
    this.tail = actual.then(
      () => undefined,
      () => undefined,
    )
    return this.track(actual)
  }
  /** Only actual source loss clears independent data. Range changes select tasks below. */
  private revoke(state: UISubscription): void {
    this.reading = undefined
    this.publish({
      subscription: state,
      overview: null,
      rawRange: this.rawRange,
      summaryTasks: [],
      decisionTasks: [],
      offline: false,
      sourceSignal: undefined,
    })
  }
  private windowChanged(replaced = false): void {
    if (this.listeners.size === 0) return
    if (this.ctx.sessions.binding(this.binding.sessionId) !== this.binding) {
      void this.close()
      return
    }
    try {
      this.rawRange = readLoadedRawRange(this.binding.eventSource.getSnapshot().entries)
    } catch (cause: unknown) {
      this.stopSource()
      this.revoke({ state: 'failed', message: errorMessage(cause) })
      return
    }
    const observation = this.observation
    const blocked = observation?.snapshot.footers.some(
      (footer) =>
        footer.owner === this.binding.sessionId &&
        ['disabled', 'unavailable', 'waiting', 'enrolling'].includes(footer.state),
    )
    if (observation === undefined || !observation.ready || blocked) {
      this.stopSource()
      this.failure = undefined
      this.unavailableSource = undefined
      this.revoke({ state: 'loading' })
      return
    }
    const published = observation.snapshot.publishedSessionIds.includes(this.binding.sessionId)
    if (this.source !== undefined && this.source.published === published) {
      // A same-range SDK replacement can supply new event objects. Rebind
      // the transient chat nodes without restarting the read or its selections.
      if (
        replaced &&
        this.value.subscription.state === 'ready' &&
        equalRawRange(this.value.rawRange, this.rawRange)
      )
        this.publish({ ...this.value })
      else this.selectWindow()
      return
    }
    if (
      this.failure !== undefined &&
      this.failure.published === published &&
      equalRawRange(this.failure.range, this.rawRange)
    )
      return
    if (
      this.unavailableSource?.baseline === observation.snapshot &&
      equalRawRange(this.unavailableSource.range, this.rawRange)
    )
      return
    this.stopSource()
    this.failure = undefined
    this.unavailableSource = undefined
    const source: ReadSource = {
      baseline: observation.snapshot,
      cancellation: new AbortController(),
      published,
      stream: undefined,
    }
    this.source = source
    this.revoke({ state: 'loading' })
    this.track(this.consume(source))
  }
  /** A range owns task membership/cursors, not the source or already selected details. */
  private selectWindow(): void {
    const read = this.reading
    if (read === undefined || equalRawRange(read.tasks.rawRange, this.rawRange)) return
    read.tasks = new SessionTaskWindow(this.rawRange, read.tasks)
    this.publish({
      ...this.value,
      rawRange: this.rawRange,
      summaryTasks: [...read.tasks.summaries.items.values()],
      decisionTasks: [...read.tasks.decisions.items.values()],
    })
    this.requestRefresh(read)
  }
  /** Retire the reference before abort callbacks; an ended source can never be reused. */
  private stopSource(): void {
    const old = this.source
    this.source = undefined
    this.reading = undefined
    if (old === undefined) return
    old.cancellation.abort(new Error('Session reader source changed'))
    if (old.stream !== undefined) this.track(old.stream.dispose())
  }
  private newRead(source: ReadSource, signal: AbortSignal): ReadOccurrence {
    const read = {
      source,
      signal,
      tasks: new SessionTaskWindow(this.rawRange),
      refresh: undefined,
      invalidated: false,
    }
    this.reading = read
    return read
  }
  private async consume(source: ReadSource): Promise<void> {
    try {
      if (!source.published) {
        const read = this.newRead(source, source.cancellation.signal)
        this.requestRefresh(read)
        return
      }
      const stream = this.ctx.remote.$stream<UIReadNotice>({
        name: `shutter.ui.session:${this.binding.sessionId}`,
        open: (signal) =>
          this.remote.watchSession(
            this.binding.sessionId,
            { rawRange: null },
            AbortSignal.any([signal, source.cancellation.signal]),
          ),
        ended: (accepted) => subscriptionEnded('会话订阅', accepted),
        carrierFailed: () => {
          if (this.source === source) this.revoke({ state: 'reconnecting' })
        },
      })
      source.stream = stream
      for await (const item of stream) {
        if (this.source !== source) return
        const notice = UIReadNoticeSchema.parse(item.value)
        const read =
          notice.kind === 'ready'
            ? this.newRead(source, AbortSignal.any([source.cancellation.signal, item.signal]))
            : this.reading
        if (read === undefined)
          throw new Error('Session invalidation preceded its actual ready baseline')
        this.requestRefresh(read)
        if (this.current(read)) item.accept()
      }
    } catch (cause: unknown) {
      if (this.source === source && !source.cancellation.signal.aborted)
        this.readFailed(source, cause)
    } finally {
      if (source.stream !== undefined) await source.stream.dispose()
    }
  }
  /** The actual failure retires its source. Expected unavailability waits for a new real
   * baseline; only source-changed itself proves permission for one immediate fresh lookup. */
  private readFailed(source: ReadSource, cause: unknown): void {
    this.stopSource()
    if (code(cause) === 'shutter/ui-source-changed') {
      this.revoke({ state: 'loading' })
      this.windowChanged()
      return
    }
    const expected = unavailable(cause)
    if (expected !== undefined)
      this.unavailableSource = { baseline: source.baseline, range: this.rawRange }
    else this.failure = { cause, range: this.rawRange, published: source.published }
    this.revoke(expected ?? { state: 'failed', message: errorMessage(cause) })
    if (expected !== undefined) this.windowChanged()
  }
  private requestRefresh(read: ReadOccurrence): void {
    if (read.refresh !== undefined) {
      read.invalidated = true
      return
    }
    const actual = (async () => {
      do {
        read.invalidated = false
        await this.refresh(read)
      } while (read.invalidated && this.current(read))
    })()
    read.refresh = actual
    this.track(
      actual.then(
        () => {
          read.refresh = undefined
        },
        (cause) => {
          read.refresh = undefined
          if (this.current(read)) this.readFailed(read.source, cause)
        },
      ),
    )
  }
  private async refresh(read: ReadOccurrence): Promise<void> {
    const tasks = read.tasks
    const overview = await this.issue(read, () => this.remote.readOverview(this.binding.sessionId))
    const complete = await tasks.refresh(
      {
        summary: (input) =>
          this.issue(read, () => this.remote.readSummaryTasks(this.binding.sessionId, input)),
        decision: (input) =>
          this.issue(read, () => this.remote.readDecisionTasks(this.binding.sessionId, input)),
      },
      () => this.current(read) && read.tasks === tasks,
    )
    if (!complete) return
    this.assertCurrent(read)
    this.publish({
      subscription: { state: 'ready' },
      overview,
      rawRange: tasks.rawRange,
      summaryTasks: [...tasks.summaries.items.values()],
      decisionTasks: [...tasks.decisions.items.values()],
      offline: !read.source.published,
      sourceSignal: read.signal,
    })
  }
  /** User selection borrows the source, not the changing task window. */
  readDetails(selection: CallDetailSelection, signal: AbortSignal) {
    signal.throwIfAborted()
    const read = this.requireRead()
    const input = CallDetailSelectionSchema.parse(selection)
    const actual = this.issue(
      read,
      () => this.remote.readCallDetails(this.binding.sessionId, input),
      signal,
    )
    return waitForExecution(actual, AbortSignal.any([signal, read.signal]))
  }
  readStatus(signal: AbortSignal): Promise<ShutterStatus & StatusPages> {
    signal.throwIfAborted()
    const read = this.requireRead()
    const actual = this.statusSections(read, read.tasks.rawRange, signal)
    return waitForExecution(actual, AbortSignal.any([signal, read.signal]))
  }
  private requireRead(): ReadOccurrence {
    const read = this.reading
    if (read === undefined) throw new Error('Session read source is not ready')
    this.assertCurrent(read)
    return read
  }
  private async statusSections(
    read: ReadOccurrence,
    range: RawRefRange | null,
    signal: AbortSignal,
  ): Promise<ShutterStatus & StatusPages> {
    const overview = await this.issue(
      read,
      () => this.remote.readOverview(this.binding.sessionId),
      signal,
    )
    const blocks = await this.issue(
      read,
      () => this.remote.readBlocks(this.binding.sessionId, { afterNumber: null, limit: 100 }),
      signal,
    )
    const input =
      range === null
        ? null
        : { rawRange: range, afterStartActivityId: null, limit: 100, openTaskStartActivityIds: [] }
    const summaryTasks =
      input === null
        ? null
        : await this.issue(
            read,
            () => this.remote.readSummaryTasks(this.binding.sessionId, input),
            signal,
          )
    const decisionTasks =
      input === null
        ? null
        : await this.issue(
            read,
            () => this.remote.readDecisionTasks(this.binding.sessionId, input),
            signal,
          )
    const pages = { blocks, summaryTasks, decisionTasks }
    return { overview, ...pages, detail: null, ...this.continuation(read, signal, pages) }
  }

  /** Each cursor belongs to the original reader and loaded chat range. Advance
   * only after all requested replies arrive, so a failed page remains retryable. */
  private continuation(
    read: ReadOccurrence,
    signal: AbortSignal,
    page: StatusPages,
  ): Pick<StatusPages, 'more'> {
    const afterNumber = page.blocks?.nextAfterNumber ?? null
    const selection = (tasks: StatusPages['summaryTasks'] | StatusPages['decisionTasks']) => {
      if (!tasks?.hasMore) return null
      if (tasks.nextCursor === null) throw new Error('Task page has no continuation cursor')
      return {
        rawRange: tasks.requestedRawRange,
        afterStartActivityId: tasks.nextCursor,
        limit: 100,
        openTaskStartActivityIds: [],
      }
    }
    const summary = selection(page.summaryTasks)
    const decision = selection(page.decisionTasks)
    if (afterNumber === null && !summary && !decision) return {}
    const id = this.binding.sessionId
    const next = async () => {
      const blocks =
        afterNumber === null
          ? null
          : await this.issue(
              read,
              () => this.remote.readBlocks(id, { afterNumber, limit: 100 }),
              signal,
            )
      const summaryTasks = !summary
        ? null
        : await this.issue(read, () => this.remote.readSummaryTasks(id, summary), signal)
      const decisionTasks = !decision
        ? null
        : await this.issue(read, () => this.remote.readDecisionTasks(id, decision), signal)
      if (
        (blocks?.nextAfterNumber != null && blocks.nextAfterNumber <= afterNumber!) ||
        (summaryTasks?.hasMore && summaryTasks.nextCursor! <= summary!.afterStartActivityId) ||
        (decisionTasks?.hasMore && decisionTasks.nextCursor! <= decision!.afterStartActivityId)
      )
        throw new Error('Status page cursor did not advance')
      const result = { blocks, summaryTasks, decisionTasks }
      return { ...result, ...this.continuation(read, signal, result) }
    }
    return { more: () => waitForExecution(next(), AbortSignal.any([signal, read.signal])) }
  }
  /** Retired UI actuals include their stream finally and issued RPCs, not server close authority. */
  async close(): Promise<void> {
    this.stopWindow?.()
    this.stopWindow = undefined
    this.stopSource()
    this.observation = undefined
    this.unavailableSource = undefined
    this.failure = undefined
    this.rawRange = null
    this.revoke({ state: 'loading' })
    await Promise.allSettled([...this.pending])
  }
}
