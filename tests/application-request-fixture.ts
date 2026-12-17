import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { applicationDriverFixture } from './application-driver-fixture.js'

/** Test-owned real request scope. Work runs after SDK step/start; cancellation only
 * prevents an unrelated model response after the application's assertions finish. */
export async function duringApplicationRequest<T>(
  f: Pick<Awaited<ReturnType<typeof applicationDriverFixture>>, 'ctx' | 'handle'>,
  work: (position: { turn: number; step: number }) => Promise<T>,
): Promise<T> {
  const result = Promise.withResolvers<T>()
  void result.promise.catch(() => undefined)
  let entered = false
  const stop = f.ctx.on('agent/request', async ({ agent, turn, step }, next) => {
    if (agent !== f.handle.agent || entered) return next()
    entered = true
    try { result.resolve(await work({ turn, step })) }
    catch (cause) { result.reject(cause) }
    finally { agent.cancel({ kind: 'user' }) }
    return next()
  })
  try {
    f.handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'real application request' }] }))
    await f.handle.agent.whenIdle()
    if (!entered) throw new Error('The actual application request did not reach agent/request')
    return await result.promise
  } finally { await stop() }
}
