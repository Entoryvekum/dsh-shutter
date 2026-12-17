import { AsyncLocalStorage } from 'node:async_hooks'

/** One transient acceptance order. It owns issued work, never a persisted stage or business completion. */
export class OrderedSession {
  private readonly executing = new AsyncLocalStorage<{ active: boolean }>()
  private tail: Promise<void> = Promise.resolve()
  private readonly pending = new Set<Promise<unknown>>()
  private closing: Promise<readonly unknown[]> | undefined

  /**
   * Capture synchronously and reserve before returning. Execute owns only short source/SQL capture
   * or completed fact acceptance, never Native/network/file calculation. Such calculation exits
   * the queue and enqueues acceptance at actual completion; this promise is not an abortable waiter.
   */
  reserve<Input, Output>(
    capture: () => Input,
    execute: (input: Input) => Output | Promise<Output>,
  ): Promise<Output> {
    if (this.executing.getStore()?.active)
      throw new Error('An ordered action cannot depend on a later action in the same queue')
    if (this.closing !== undefined) throw new Error('Ordered session is closing')
    const context = { active: true }
    let input: Input
    try {
      input = this.executing.run(context, capture)
    } catch (cause: unknown) {
      context.active = false
      throw cause
    }
    const execution = this.tail.then(() => this.executing.run(context, () => execute(input)))
    this.pending.add(execution)
    const settled = (): void => {
      context.active = false
      this.pending.delete(execution)
    }
    // Sequencing observes settlement only; the original actual promise and its error remain with the owner.
    this.tail = execution.then(settled, settled)
    return execution
  }

  /** Pure consistent capture at this exact queue position, rather than a barrier followed by a new read. */
  captureCurrent<Output>(read: () => Output | Promise<Output>): Promise<Output> {
    return this.reserve(() => undefined, read)
  }

  /** Pure active-execution check. It neither seals admission nor changes the queue/tail/closing state. */
  assertOutsideExecution(): void {
    if (this.executing.getStore()?.active)
      throw new Error('An ordered action cannot wait for its own queue to close')
  }

  /** Transient ownership: seal admission synchronously and join only the still-outstanding responsibilities. */
  close(): Promise<readonly unknown[]> {
    this.assertOutsideExecution()
    this.closing ??= Promise.allSettled([...this.pending]).then((results) =>
      Object.freeze(
        results.filter((result) => result.status === 'rejected').map((result) => result.reason),
      ),
    )
    return this.closing
  }
}
