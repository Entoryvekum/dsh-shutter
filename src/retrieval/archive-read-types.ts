import type { ArchiveIdentity, ArchiveMessage } from './archive-content.js'
import type { SearchHit } from './search-index.js'

export type FetchBlockResult = { readonly source: ArchiveIdentity } & (
  | { readonly detail: 'raw'; readonly messages: readonly ArchiveMessage[] }
  | { readonly detail: 'reduced' | 'minimal' | 'distilled'; readonly text: string }
)

export interface SearchBlockResult {
  readonly matches: readonly {
    readonly source: ArchiveIdentity
    readonly minimal: string
    readonly window: SearchHit['window']
  }[]
}

/** Only actual archive operations are published; callers never receive a Binding or corpus. */
export interface ArchiveReader {
  fetchBlock(input: unknown, signal?: AbortSignal): Promise<FetchBlockResult>
  searchBlocks(input: unknown, signal?: AbortSignal): Promise<SearchBlockResult>
}
