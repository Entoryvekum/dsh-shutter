import type { evaluatePrecheckEconomics as actual } from '../../src/storage/maintenance/precheck-economics.js'

export let evaluatePrecheckEconomics: typeof actual
export function installPrecheckObservationBoundary(): {
  observe(observer: (result: ReturnType<typeof actual>) => void): () => void
  close(): void
}
