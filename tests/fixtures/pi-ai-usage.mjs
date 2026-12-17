import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
// Exercise the provider actually carried by the declared DSH host dependency.
// The plugin does not gain a runtime dependency on pi-ai or a private mapping API.
const host = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const adapterEntry = host.resolve('@deepseek-ai/dsh-llm-pi-ai')
const fromAdapter = createRequire(adapterEntry)
const { resolveRetryPolicy } = await import(
  pathToFileURL(fromAdapter.resolve('@deepseek-ai/dsh-llm')).href
)
const { PiAiAdapter } = await import(pathToFileURL(adapterEntry).href)
const { createProvider } = await import('@earendil-works/pi-ai/models')
const { createAssistantMessageEventStream } =
  await import('@earendil-works/pi-ai/utils/event-stream')

/** A controlled public pi-ai transport feeds the real DSH adapter. No network, source
 * extraction, private method replacement or hand-normalized DSH usage is involved. */
async function piAiUsageResponse(cacheRead, cacheWrite, zero) {
  const model = {
    id: 'fixed',
    name: 'fixed',
    api: 'openai-completions',
    provider: 'c08',
    baseUrl: 'https://unused.invalid',
    input: ['text'],
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const message = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: 1,
    content: [{ type: 'text', text: 'actual mapped response' }],
    stopReason: 'stop',
    usage: {
      input: zero ? 0 : 17,
      output: zero ? 0 : 11,
      cacheRead,
      cacheWrite,
      totalTokens: (zero ? 0 : 28) + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
  const transport = () => {
    const stream = createAssistantMessageEventStream()
    stream.push({
      type: 'text_end',
      contentIndex: 0,
      content: message.content[0].text,
      partial: message,
    })
    stream.push({ type: 'done', reason: 'stop', message })
    return stream
  }
  const provider = createProvider({
    id: 'c08',
    name: 'c08',
    models: [model],
    auth: {
      apiKey: {
        name: 'controlled transport',
        async resolve() {
          return { auth: { apiKey: 'fixture' } }
        },
      },
    },
    api: { stream: transport, streamSimple: transport },
  })
  const profiles = new Map([
    [
      'c08',
      {
        provider: 'c08',
        displayName: 'c08',
        piProvider: provider,
        streamIdleTimeoutMs: 1_000,
        maxRequestImageBytes: 1,
        maxRequestImages: 1,
        imageOffloadCountQuantum: 1,
        requestImagePixelBudget: 1,
        requestImageMaxBytes: 1,
        retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'fixture'),
        modelErrors: new Map(),
        configuredMaxTokens: new Map(),
      },
    ],
  ])
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: async () => 'fixture',
    auth: {
      credentials: {
        read: async () => undefined,
        list: async () => [],
        async modify() {
          throw new Error('The controlled transport does not write credentials')
        },
        async delete() {
          throw new Error('The controlled transport does not delete credentials')
        },
      },
      authContext: { env: async () => undefined, fileExists: async () => false },
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'c08',
    model: 'fixed',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'mapped usage' }] }],
    signal: new AbortController().signal,
  }))
    chunks.push(chunk)
  return chunks
}

const [read, write, zero] = process.argv.slice(2)
process.stdout.write(
  JSON.stringify(await piAiUsageResponse(Number(read), Number(write), zero === 'true')),
)
