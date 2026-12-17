import type { SessionStore as ActualSessionStore } from '../../src/storage/session-store.js'
import type { SessionStoreOptions } from '../../src/storage/core/store-types.js'

export let SessionStore: typeof ActualSessionStore
export function installSessionStoreObservationBoundary(): {
  observe(observer: (event: { readonly store: ActualSessionStore; readonly kind: 'initialize' | 'open';
    readonly options: SessionStoreOptions }) => void): () => void
  close(): void
}
