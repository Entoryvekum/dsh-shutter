import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
interface Hint {
  source: string
  kind: string
  tool?: string
  argument?: string
  start_excerpt?: string
  end_excerpt?: string
}

type CallGroup = {
  kind: 'tool_call'
  tool: string
  arguments: [string, ...string[][]][]
}

/** Pure test reader of the current model-visible JSON hint list. */
export function readPreparationHints(instruction: string): {
  id: number
  hash: string
  start_excerpt: string
  end_excerpt: string
  source_units: Hint[]
}[] {
  return JSON.parse(
    instruction
      .split('The following JSON array lists the target blocks in processing order:\n\n')[1]!
      .split('\n')[0]!
      .replace(/^`|`$/g, ''),
  ).map((target: { source_units: (Hint | CallGroup | [string, ...(string | string[])[]])[] }) => ({
    ...target,
    source_units: target.source_units.flatMap((group) => {
      if (!Array.isArray(group)) {
        if (!('arguments' in group)) return [group]
        return group.arguments.flatMap(([argument, ...pieces]) =>
          pieces.map(([source, start, end]) => ({
            source: source!,
            kind: group.kind,
            tool: group.tool,
            argument,
            start_excerpt: start!,
            end_excerpt: end ?? start!,
          })),
        )
      }
      const [kind, ...parts] = group
      const tool = typeof parts[0] === 'string' ? parts[0] : undefined
      return parts.slice(tool === undefined ? 0 : 1).map((part) => {
        if (typeof part === 'string' || part.length < 2 || part.length > 3)
          throw new Error('Malformed summary index')
        return {
          kind,
          ...(tool === undefined ? {} : { tool }),
          source: part[0]!,
          start_excerpt: part[1]!,
          end_excerpt: part.at(-1)!,
        }
      })
    }),
  }))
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
