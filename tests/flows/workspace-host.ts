import { expect } from 'vitest'
import { lifecycleFixture } from '../lifecycle-fixture.js'

export const route = { provider: 'startup-test', model: 'fixed' }

export async function webHost() {
  const host = await lifecycleFixture('web-session', true, { uiTransport: true })
  try {
    // Only the HTTP counterpart is absent. Fork and upload services are official Loader entries.
    host.ctx.provide('connection', {
      rpc: { intercept: () => () => {} },
      fetch: { register: () => () => {} },
    })
    const entries = [
      'agent-default-model',
      'workspace',
      'fs-local',
      'attachment-local',
      'commands',
      'client-file-upload',
      'api-session-controller',
    ].map((id) => ({
      id,
      name: import.meta.resolve('@deepseek-ai/dsh-' + id),
      ...(id === 'agent-default-model'
        ? { config: route }
        : id === 'attachment-local'
          ? { config: { dshHome: host.directory } }
          : {}),
    }))
    await host.ctx.loader.root.update([...host.ctx.loader.root.data, ...entries])
    await host.ctx.loader.await()
    expect(host.ctx.get('sessionController')).toBeDefined()
    return host
  } catch (cause) {
    await host.dispose()
    throw cause
  }
}
