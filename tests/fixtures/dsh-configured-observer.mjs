import { LlmAdapter, createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'

export const name = 'dsh-configured-observer'
export const inject = ['agents', 'llm', 'shutter']

function describeError(error) {
  return { message: String(error?.message ?? error),
    ...(error?.cause === undefined ? {} : { cause: describeError(error.cause) }),
    ...(error instanceof AggregateError ? { errors: error.errors.map(describeError) } : {}) }
}

/** Real Loader ordering probe; only observable lifecycle and request hooks. */
export function apply(ctx) {
  const created = Promise.withResolvers(), requested = Promise.withResolvers()
  const probe = { agents: [], requests: [], failures: [], events: [], created: created.promise, requested: requested.promise,
    agentsBeforeLoop:[...ctx.agents.list()],loopBeforeLoop:ctx.get('agentLoop'), shutterBeforeLoop: ctx.get('shutter') }
  ctx.provide('dshV3Probe', probe)
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
    }
    async *stream(request) {
      probe.requests.push({ request, shutter: ctx.get('shutter') })
      requested.resolve(request)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'configured ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['configured-test'], new Adapter())
  ctx.on('agent/error', failure => { probe.failures.push(describeError(failure.error)) })
  ctx.on('session/event', (_session, event) => { probe.events.push(event) })
  ctx.on('agent/created', ({ agent, source }) => {
    probe.agents.push({ agent, source, session:agent.session, shutter: ctx.get('shutter') })
    created.resolve(agent)
    if (agent.id.startsWith('configured-')) agent.followup(createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'configured pending input' }],
    }))
  })
  ctx.on('llm/stream', (request, next) => {
    if (isAgentLoopRequest(request) && request.sessionId.startsWith('configured-')) {
      probe.requests.push({ boundary: true, request, shutter: ctx.get('shutter') })
    }
    return next()
  })
}
