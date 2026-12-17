import type { ContextMeter as ActualMeter } from '../../src/measurement/context-meter.js'
import type { SearchIndex as ActualSearch } from '../../src/retrieval/search-index.js'

export const NativeContextMeter: typeof ActualMeter
export const NativeSearchIndex: typeof ActualSearch
export let ContextMeter: typeof ActualMeter
export let SearchIndex: typeof ActualSearch
export type NativeOwnerConstruction =
  | { readonly kind: 'meter'; readonly owner: ActualMeter;
      readonly args: Readonly<ConstructorParameters<typeof ActualMeter>> }
  | { readonly kind: 'search'; readonly owner: ActualSearch;
      readonly args: Readonly<ConstructorParameters<typeof ActualSearch>> }
export function observeNativeOwners(observer: (event: NativeOwnerConstruction) => void): () => void
