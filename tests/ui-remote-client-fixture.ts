import { Context } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { apply as installRemote } from '@deepseek-ai/dsh-api-gateway/client'
import { uiContribution } from '../src/ui/protocol.js'
import { ownerPeer } from './gateway-fixture.js'

/** Actual Remote codecs and Gateway; only the in-process transport is supplied here.
 * This client owns its registration scope; the caller retains the host and its real IO. */
export async function createUIRemoteClient(host: Context): Promise<Context> {
  const client = new Context()
  new TypertRegistry(client)
  client.provide('connection', {
    interactions: 'answer', isLoopback: true,
    generation: { getSnapshot: () => ({ host: { home: '/ui-remote' } }), subscribe: () => () => {} },
    registerGenerationSource: () => () => {}, start: () => ({ stop() {} }),
    rpc: {
      call: async (_path: string, endpoint: string, payload: { args: Record<string, unknown> }, signal: AbortSignal) => {
        const method = endpoint.split('/')[1]!
        try { return { ok: true, value: await host.typertGateway.invoke({ namespace: 'shutterUI', method, args: payload.args, signal, peer: ownerPeer(host) }) } }
        catch (cause: unknown) { return { ok: false, error: host.typertGateway.wireStream.failure(cause) } }
      },
      open: async function* (_path: string, endpoint: string, payload: { args: Record<string, unknown> }, signal: AbortSignal) {
        const method = endpoint.split('/')[1]!
        yield* await host.typertGateway.stream({ namespace: 'shutterUI', method, args: payload.args, signal, peer: ownerPeer(host) })
      },
    },
  })
  try {
    installRemote(client)
    await client.remote.$mount(uiContribution)
    return client
  } catch (cause: unknown) {
    try { await client.fiber.dispose() }
    catch (cleanup) { throw new AggregateError([cause, cleanup], 'UI client registration and cleanup failed', { cause }) }
    throw cause
  }
}
