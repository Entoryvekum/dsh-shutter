/** One actual file/inspection owner, handed over synchronously before awaiting its work.
 * result may reject before cleanup exits. close seals admission and joins every issued IO;
 * repeated closes return closed. Only real resource release proofs may produce released.
 * These are transient obligations, never a durable target/construction completion fact. */
export interface FileResource<T> {
  readonly result: Promise<T>
  readonly closed: Promise<StoreClosure>
  close(): Promise<StoreClosure>
}

/** Released requires a real DatabaseSync.close acknowledgement plus worker exit, or proof no DB was acquired. */
export interface StoreClosure {
  readonly release: 'released' | 'unproven'
  readonly errors: readonly unknown[]
}
