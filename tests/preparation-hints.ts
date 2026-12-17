import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PreparationSource } from '../src/maintenance/preparation-source.js'

/** Pure test reader of the current model-visible JSON hint list. */
export function readPreparationHints(instruction: string): {
  id: number
  hash: string
  start_excerpt: string
  end_excerpt: string
  source_units: PreparationSource['hint'][]
}[] {
  return JSON.parse(
    instruction
      .split('The following JSON array lists the target blocks in processing order:\n\n')[1]!
      .split('\n')[0]!
      .replace(/^`|`$/g, ''),
  )
}

export function requestedBlocks(request: GenerateOptions) {
  const text = request.messages
    .filter((message) => message.role === 'user')
    .flatMap((message) =>
      message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
    )
    .findLast((part) => part.includes('The following JSON array lists the target blocks'))
  if (text === undefined) throw new Error('The actual summary request lost its target index')
  return readPreparationHints(text)
}
