import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { MeterContext } from '../src/measurement/context-meter.js'

// Seeded test inputs only. The same seed reproduces the entire route and text sequence.
export function generator(seed: number) {
  let state = seed
  return (bound: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * bound)
  }
}

// Read the outgoing request directly. These scenarios run the default model controls.
// No reconstruction, call-reference lookup or stored measurement is involved.
export function sentContext(request: GenerateOptions): MeterContext {
  if (request.reasoningEffort !== undefined)
    throw new Error('Expected default model controls in reference history')
  return structuredClone({
    messages: request.messages,
    tools: request.tools ?? [],
    ...(request.system === undefined ? {} : { system: request.system }),
    ...(request.toolHistory === undefined ? {} : { toolHistory: request.toolHistory }),
  })
}

// An outer DSH middleware can serve a genuine response without starting a
// Shutter call. Usage is observable but no price was adopted for this input.
export async function* unpricedResponse(): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'middleware response' } }
  yield { type: 'usage', usage: { inputTokens: 123, outputTokens: 3 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
