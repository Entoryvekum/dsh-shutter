import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { once, on } from 'node:events'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { UISnapshotSchema } from '../src/ui/protocol.js'
import { lifecycleFixture } from './lifecycle-fixture.js'
import { ownerPeer } from './gateway-fixture.js'

/** Real kernel/Startup and official Gateway mux over a real loopback WebSocket. The
 * host HTTP upgrade registration and admitted owner Peer are explicit counterparts;
 * authentication and browser rendering are outside this transport regression. */
async function fixture(signal: AbortSignal) {
  const host = await lifecycleFixture('physical-ui-watch', true, { uiTransport: true })
  const server = createServer()
  let socket: WebSocket | undefined
  let messages: ReturnType<typeof on> | undefined
  const close = async () => {
    if (socket !== undefined && socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, 'close')
      socket.close(); await closed
    }
    await messages?.return?.()
    try { await host.dispose() } finally {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening', { signal })
    const ready = Promise.withResolvers<void>()
    host.ctx.provide('webServer', { registerUpgrade(route: {
      path: string; auth: string; handler(request: IncomingMessage, stream: Duplex, head: Buffer, peer: ReturnType<typeof ownerPeer>): void
    }) {
      expect(route.path).toBe('/api/remote.mux')
      expect(route.auth).toBe('required')
      const upgrade = (request: IncomingMessage, stream: Duplex, head: Buffer) =>
        route.handler(request, stream, head, ownerPeer(host.ctx))
      server.on('upgrade', upgrade); ready.resolve()
      return () => server.off('upgrade', upgrade)
    } })
    host.ctx.provide('connection', {
      rpc: { intercept: () => () => {} },
    })
    await ready.promise
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('No real HTTP listen address')
    socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/remote.mux`)
    messages = on(socket, 'message', { signal })
    await once(socket, 'open', { signal })
    socket.send(JSON.stringify({ type: 'open', streamId: 'live-ui', endpoint: 'shutterUI/watch', payload: { args: {} } }))
    return { host, socket, async next() {
      const item = await messages!.next()
      if (item.done) throw new Error('Physical UI message source ended')
      const event = item.value[0] as MessageEvent
      if (typeof event.data !== 'string') throw new Error('Physical UI frame is not text')
      const frame = JSON.parse(event.data)
      expect(frame).toMatchObject({ type: 'item', streamId: 'live-ui' })
      return UISnapshotSchema.parse(frame.value)
    }, close }
  } catch (cause) {
    try { await close() } catch (cleanup) { throw new AggregateError([cause, cleanup], 'Physical UI fixture and cleanup failed', { cause }) }
    throw cause
  }
}

it('keeps the actual WebSocket watch live across new empty sessions, choices and session disposal', async test => {
  const f = await fixture(test.signal)
  try {
    expect((await f.next()).admissions).toEqual([])
    const first = await f.host.ctx.agents.create({ sessionId: SessionId('physical-first'),
      agentOptions: { provider: 'startup-test', model: 'fixed' } })
    expect((await f.next()).admissions).toEqual([{ owner: first.agent.id, enabled: true }])
    f.host.ctx.shutter.setAdmissionEnabled(first.agent.session, false)
    expect((await f.next()).admissions).toEqual([{ owner: first.agent.id, enabled: false }])
    await first.dispose()
    expect((await f.next()).admissions).toEqual([])
    const second = await f.host.ctx.agents.create({ sessionId: SessionId('physical-second'),
      agentOptions: { provider: 'startup-test', model: 'fixed' } })
    expect((await f.next()).admissions).toEqual([{ owner: second.agent.id, enabled: true }])
    expect(f.socket.readyState).toBe(WebSocket.OPEN)
    expect(f.host.adapter.requests).toEqual([])
  } finally { await f.close() }
})
