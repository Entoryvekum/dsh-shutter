import type { StreamChunk } from '@deepseek-ai/dsh-llm'

export interface DecisionJsonEntry {
  readonly id: number
  readonly hash: string
  readonly representation: 'raw' | 'reduced' | 'minimal' | 'hidden'
  readonly rating?: { readonly retentionLevel: 1 | 2 | 3 | 4 }
}

/** The scripted provider emits the same ordinary JSON body required from a real model. */
export function decisionJsonChunks(
  decisions: readonly DecisionJsonEntry[],
  options: { readonly inputTokens?: number; readonly outputTokens?: number; readonly finish?: 'stop' | 'max-tokens' } = {},
): StreamChunk[] {
  return [
    { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ decisions }) } },
    ...(options.inputTokens === undefined && options.outputTokens === undefined
      ? []
      : [{ type: 'usage' as const, usage: { inputTokens: options.inputTokens ?? 0, outputTokens: options.outputTokens ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }]),
    { type: 'finish', reason: { kind: options.finish ?? 'stop' } },
  ]
}
