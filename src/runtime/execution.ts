/** Cancel a caller immediately while continuing to observe the owned execution. */
export function waitForExecution<T>(execution: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    execution.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) reject(signal.reason)
        else resolve(value)
      },
      (cause) => {
        signal.removeEventListener('abort', abort)
        reject(signal.aborted ? signal.reason : cause)
      },
    )
  })
}

/** One transient foreground execution owner; cancellation of a waiter never releases another caller's IO. */
export class ForegroundLane {
  private foreground: Promise<void> | undefined
  async acquireForeground(signal: AbortSignal): Promise<() => void> {
    while (this.foreground !== undefined) await waitForExecution(this.foreground, signal)
    signal.throwIfAborted()
    // This lane accounts for execution, not admission. A foreground generation
    // already admitted by agent/request must settle even if a later fault stops
    // maintenance admission; entry hooks own the existing error workaround.
    const lane = Promise.withResolvers<void>()
    this.foreground = lane.promise
    let released = false
    return () => {
      if (released || this.foreground !== lane.promise)
        throw new Error('Foreground lane ownership was lost')
      released = true
      this.foreground = undefined
      lane.resolve()
    }
  }
}

/** Observe issued work until settlement; callers retain each operation's result and error. */
export class ExecutionOwner {
  private readonly pending = new Set<Promise<unknown>>()

  /** Transient ownership only; the observer never changes the caller's promise. */
  track<T>(execution: Promise<T>): Promise<T> {
    this.pending.add(execution)
    void execution.then(
      () => this.pending.delete(execution),
      () => this.pending.delete(execution),
    )
    return execution
  }

  /** Pure settlement barrier. Rejections remain owned by their original callers/failure latches. */
  async drain(): Promise<void> {
    while (this.pending.size !== 0) await Promise.allSettled([...this.pending])
  }
}
