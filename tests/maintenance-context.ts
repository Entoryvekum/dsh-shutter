import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const decisionTargets = 'Targets (locate each block by its number and hash):\n'

/** Test-only provider routing follows task instructions, never the shared tool set. */
export function maintenanceKind(request: GenerateOptions) {
  return maintenanceTask(request)?.kind
}

export function maintenanceTask(request: GenerateOptions) {
  if (request.purpose !== 'compaction') return undefined
  const instruction = request.messages
    .findLast(
      (message) =>
        message.role === 'user' &&
        message.content.some(
          (part) =>
            part.type === 'text' &&
            (part.text.includes(decisionTargets) ||
              part.text.includes('For each requested block, prepare')),
        ),
    )
    ?.content.filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  if (instruction === undefined)
    throw new Error('Test provider received no maintenance instructions')
  if (instruction.includes(decisionTargets))
    return { kind: 'decision' as const, instruction }
  if (instruction.includes('For each requested block, prepare'))
    return { kind: 'preparation' as const, instruction }
  throw new Error('Test provider received an unknown maintenance task')
}
