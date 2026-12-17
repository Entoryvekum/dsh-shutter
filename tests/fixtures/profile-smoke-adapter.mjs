import { writeFile } from 'node:fs/promises'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'profile-smoke-adapter'
export const inject = ['llm']

/** Test-profile adapter only: initialize validates a real registered route without
 * HTTP or a model call. Any accidental generation is recorded and fails loudly. */
export async function apply(ctx, config) {
  let streamCalls = 0
  const evidence = () => writeFile(config.evidencePath, JSON.stringify({ streamCalls,
    llm: import.meta.resolve('@deepseek-ai/dsh-llm') }))
  class Adapter extends LlmAdapter {
    async *stream() {
      streamCalls++; await evidence()
      throw new Error('The CLI loading profile must not generate a model response')
    }
  }
  // Only this real profile occurrence registers the adapter; no durable business
  // fact, Session or call identity is allocated by the loading test.
  ctx.llm.registerAdapter(['shutter-profile-smoke'], new Adapter())
  await evidence()
  ctx.provide('profileSmokeAdapter', true)
}
