export const name = 'pre-agent-metadata'

export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    agent.session.append('agent-preset/selected', { agentPreset: 'standard' })
  })
}
