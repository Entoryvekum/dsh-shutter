import type { ActivityId } from '../storage/primitives.js'
import { rawSeq } from '../storage/primitives.js'
import type { RawRefRange } from '../storage/core/source-types.js'
import type { LoadedTaskRange, LoadedTaskSelection } from '../storage/reads/loaded-task-range.js'
import type { SummaryTaskReference } from '../storage/reads/summary-task-reads.js'
import type { DecisionTaskReference } from '../storage/reads/decision-task-reads.js'
import { isDecisionTaskOpen, isSummaryTaskOpen } from './completion.js'

type TaskReference = SummaryTaskReference | DecisionTaskReference

/** The immutable source and the presentation position serve different consumers. */
function belongs(task: TaskReference, range: RawRefRange) {
  const anchor =
    'displayAnchor' in task
      ? task.displayAnchor
      : (task.compression?.completion?.receipt ?? task.anchor)
  return anchor.seq >= range.fromSeq && anchor.seq < range.toSeq
}
interface TaskPage<T> extends LoadedTaskRange {
  readonly items: readonly T[]
  readonly refreshed: readonly T[]
  readonly nextCursor: ActivityId | null
  readonly hasMore: boolean
}
type PageReader<T> = (input: LoadedTaskSelection) => Promise<TaskPage<T>>
interface DomainWindow<T> {
  readonly items: Map<ActivityId, T>
  cursor: ActivityId | null
}
export const equalRawRange = (left: RawRefRange | null, right: RawRefRange | null) =>
  left === null
    ? right === null
    : right !== null && left.fromSeq === right.fromSeq && left.toSeq === right.toSeq

/** Operation-local task selection only. A range never owns a backend subscription or overview.
 * Replies mutate only this window; a superseded window cannot publish into its successor. */
export class SessionTaskWindow {
  readonly summaries: DomainWindow<SummaryTaskReference>
  readonly decisions: DomainWindow<DecisionTaskReference>
  private extension: RawRefRange | null
  private complete = false

  constructor(
    readonly rawRange: RawRefRange | null,
    previous?: SessionTaskWindow,
  ) {
    const prior = previous?.rawRange
    const extendsCompleted =
      previous?.complete === true &&
      prior !== null &&
      prior !== undefined &&
      rawRange !== null &&
      prior.fromSeq === rawRange.fromSeq &&
      prior.toSeq <= rawRange.toSeq
    this.extension =
      extendsCompleted && prior.toSeq < rawRange.toSeq
        ? { fromSeq: rawSeq(prior.toSeq), toSeq: rawRange.toSeq }
        : null
    this.summaries = this.domain(previous?.summaries, extendsCompleted)
    this.decisions = this.domain(previous?.decisions, extendsCompleted)
  }

  /** Pure selection of still-visible identities. Only a fully queried prior range lends its
   * start cursor; newly exposed anchors are separately queried even below that cursor. */
  private domain<T extends TaskReference>(
    prior: DomainWindow<T> | undefined,
    reuseCursor: boolean,
  ): DomainWindow<T> {
    const range = this.rawRange
    return {
      items: new Map(
        [...(prior?.items ?? [])].filter(([, task]) => range !== null && belongs(task, range)),
      ),
      cursor: reuseCursor ? prior!.cursor : null,
    }
  }

  /** Accepted page replies are the transient cursor evidence. The caller still owns actual
   * RPCs when this selection is superseded; no business completion is inferred here. */
  async refresh(
    readers: {
      readonly summary: PageReader<SummaryTaskReference>
      readonly decision: PageReader<DecisionTaskReference>
    },
    current: () => boolean,
  ): Promise<boolean> {
    if (!(await this.readDomain(this.summaries, readers.summary, isSummaryTaskOpen, current)))
      return false
    if (!(await this.readDomain(this.decisions, readers.decision, isDecisionTaskOpen, current)))
      return false
    this.complete = true
    this.extension = null // Both actual domain replies covered the newly exposed anchors.
    return true
  }

  private async readDomain<T extends TaskReference>(
    domain: DomainWindow<T>,
    read: PageReader<T>,
    open: (task: T) => boolean,
    current: () => boolean,
  ): Promise<boolean> {
    if (this.rawRange === null) return current()
    if (
      this.extension !== null &&
      (await this.pages(domain, read, this.extension, null, [], current)) === null
    )
      return false
    const ids = [...domain.items.values()].filter(open).map((task) => task.startActivityId)
    for (let offset = 0; offset === 0 || offset < ids.length; offset += 1000) {
      const result = await this.pages(
        domain,
        read,
        this.rawRange,
        domain.cursor,
        ids.slice(offset, offset + 1000),
        current,
      )
      if (result === null) return false
      domain.cursor = result.cursor
    }
    return true
  }

  private async pages<T extends TaskReference>(
    domain: DomainWindow<T>,
    read: PageReader<T>,
    range: RawRefRange,
    after: ActivityId | null,
    open: readonly ActivityId[],
    current: () => boolean,
  ): Promise<{ readonly cursor: ActivityId | null } | null> {
    let cursor = after
    for (;;) {
      if (!current()) return null
      const page = await read({
        rawRange: range,
        afterStartActivityId: cursor,
        limit: 1000,
        openTaskStartActivityIds: open,
      })
      if (!current()) return null
      if (
        !equalRawRange(range, page.requestedRawRange) ||
        page.rawRange.fromSeq !== Math.min(range.fromSeq, page.acceptedRawEnd) ||
        page.rawRange.toSeq !== Math.min(range.toSeq, page.acceptedRawEnd)
      )
        throw new Error('Task page differs from its fixed loaded-window SQL intersection')
      for (const task of [...page.items, ...page.refreshed]) {
        // An open task can finish beyond this window before its refresh arrives.
        if (this.rawRange && belongs(task, this.rawRange))
          domain.items.set(task.startActivityId, task)
        else domain.items.delete(task.startActivityId)
      }
      if (
        page.hasMore &&
        (page.nextCursor === null || (cursor !== null && page.nextCursor <= cursor))
      )
        throw new Error('Task page cursor did not advance')
      cursor = page.nextCursor
      if (!page.hasMore) return { cursor }
    }
  }
}
