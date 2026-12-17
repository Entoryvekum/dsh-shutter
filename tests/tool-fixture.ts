import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'

interface ContentFixtureOptions {
  name: string
  description: string
  parameters: any
  isConcurrencySafe?: (args: any) => boolean
  execute: (args: any, exec: any) => any
}

/** Adapts the old content-returning test fixture to the RC tool contract. */
export function defineContentToolFixture(options: ContentFixtureOptions) {
  const { execute, ...definition } = options
  return defineTool({
    ...definition,
    output: {
      schema: { type: 'json' },
      render: (_args: unknown, value: any) => value,
    },
    async execute(args: unknown, exec: unknown) {
      return await execute(args, exec)
    },
  })
}

/** Executes one test-side call through the RC batch API and unwraps its result. */
export async function executeTool(ctx: Context, input: {
  agent?: Agent
  name: string
  arguments?: unknown
  callId?: string
  signal: AbortSignal
}) {
  const batch = await ctx.tools.execute({
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    calls: [{
      type: 'tool-call',
      id: ToolCallId(input.callId ?? `${input.name}-test-call`),
      name: input.name,
      arguments: JSON.stringify(input.arguments ?? {}),
    }],
    signal: input.signal,
  })
  return batch.results[0]!.result
}
