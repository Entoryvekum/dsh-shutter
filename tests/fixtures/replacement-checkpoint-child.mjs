// Run the exact Loader configuration that produced the authorized session.
// The parent kills this process after independently persisted JSONL is readable.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { readShutterReplacement } from '../../dist/source/replacement-carrier.js'

const { configuration, storageRoot, sourceId, target, route, directory } = JSON.parse(
  process.argv[2],
)
const release = Promise.withResolvers()
process.on('message', () => release.resolve())
process.on('disconnect', () => release.resolve())

async function checkpoint(ctx, session) {
  let event
  const reader = await ctx.sessionPersistence.open(session.id, 'read')
  try {
    const { events } = await reader.read(0)
    event = events.at(-1)
    if (!event || readShutterReplacement(event)?.marker.number !== target) return
    assert.equal(events.length, session.seq)
    assert.equal(event.seq + 1, events.length)
  } finally {
    await reader.close()
  }
  process.send({ kind: 'durable', event })
  await release.promise
}

async function run() {
  const ctx = await boot('shutter-checkpoint', configuration, undefined, (ctx) => {
    ctx.set('dshHomePath', (...parts) =>
      parts[0] === 'shutter'
        ? join(storageRoot, ...parts.slice(1))
        : join(directory, 'home', ...parts),
    )
  })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let handle
  try {
    class UnexpectedModel extends LlmAdapter {
      async resolveModel(provider, model) {
        return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
      }
      async *stream() {
        throw new Error('An outstanding replacement must precede any model call')
      }
    }
    ctx.llm.registerAdapter([route.provider], new UnexpectedModel())
    handle = await ctx.agents.resume({ resumeSessionId: SessionId(sourceId), agentOptions: route })
    const { agent } = handle
    // Hold only the return of the real checkpoint. No simulated persistence,
    // receipt command, production hook or intercepted database write.
    ctx.sessions.flush = async (session) => {
      const result = await flush(session)
      if (session === agent.session && result) await checkpoint(ctx, session)
      return result
    }
    agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'resume authorized replacements' }],
      }),
    )
    await agent.whenIdle()
    throw new Error('Request ended without reaching the required durable replacement')
  } finally {
    ctx.sessions.flush = flush
    await handle?.dispose()
    await ctx.fiber.dispose()
  }
}

try {
  await run()
} catch (cause) {
  if (process.connected) process.send({ kind: 'failed', message: cause.stack })
  throw cause
}
