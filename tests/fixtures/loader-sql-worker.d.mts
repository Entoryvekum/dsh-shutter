import type { Worker as NativeWorker } from 'node:worker_threads'

export let Worker: typeof NativeWorker
export function observeSqlWorkers(
  observer: (worker: NativeWorker, args: Readonly<ConstructorParameters<typeof NativeWorker>>) => void,
): () => void
