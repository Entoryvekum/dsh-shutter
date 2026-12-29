import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { maintenanceTask } from './maintenance-context.js'
import { readPreparationHints } from './preparation-hints.js'
import { summaryRecords } from './preparation-record-fixture.js'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RolloverTolerance } from '../src/maintenance/preparation-schedule.js'
import type { RuntimePrices } from '../src/runtime/runtime-prices.js'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ActivityId } from '../src/storage/primitives.js'
import { readCommittedView } from './runtime-read-change-fixture.js'
import '../src/runtime/startup.js'

/** Fixed successful stream for exercising the real agent driver without HTTP. */
export class StartupTestAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
  }
  readonly requests: GenerateOptions[] = []
  readonly maintenanceRequests: GenerateOptions[] = []

  /** Record one admitted request and emit a legal response, respecting cancellation. */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    if (options.purpose === 'compaction') {
      this.maintenanceRequests.push(options)
      const { kind, instruction } = maintenanceTask(options)!
      if (kind === 'preparation') {
        const records = readPreparationHints(instruction).flatMap(({ id, hash, source_units }) =>
          summaryRecords(
            id,
            hash,
            'Prepared detailed test summary.',
            'Prepared test memory.',
            1,
            source_units,
          ),
        )
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: JSON.stringify({ records }) },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const decisions = JSON.parse(
        instruction.split('Targets (locate each block by its number and hash):\n')[1]!,
      ).map(
        (target: { id: number; hash: string; representation: 'raw' | 'reduced' | 'minimal' }) => {
          const representation = { raw: 'reduced', reduced: 'minimal', minimal: 'hidden' }[
            target.representation
          ]
          return {
            id: target.id,
            hash: target.hash,
            representation,
            ...(representation === 'hidden' ? {} : { rating: { retentionLevel: representation === 'minimal' ? 3 : 2 } }),
          }
        },
      )
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: JSON.stringify({ decisions }) },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    options.signal?.throwIfAborted()
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Boot real DSH kernel services and the built Shutter through the public Loader.
 * @param withShutter - false permits installation into an already running host.
 * @returns the context, request/event probe and cleanup capability.
 * @throws on boot failure; temporary configuration is cleaned up.
 */
export async function createStartupTestContext(
  withShutter = true,
  options: {
    ptc?: boolean
    storageRoot?: string
    persistenceRoot?: string | false
    reasoningEffortMapping?: import('../src/call/reasoning-effort.js').EffortMapping
    rolloverPrices?: RuntimePrices
    rolloverTolerance?: RolloverTolerance
    ui?: boolean
    uiTransport?: boolean
    preAgentMetadata?: boolean
    hmr?: boolean
    beforeAgentLoop?: string
    loopRequiresShutter?: boolean
  } = {},
) {
  const beforeAgentLoop =
    options.beforeAgentLoop === undefined ? undefined : new URL(options.beforeAgentLoop)
  if (beforeAgentLoop !== undefined && beforeAgentLoop.protocol !== 'file:')
    throw new TypeError('The startup observer requires a file URL, not a filesystem path')
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'shutter-startup-')))
  const configuration = join(directory, 'cordis.yml')
  const storageRoot = options.storageRoot ?? join(directory, 'blocks')
  const entries = [
    ...(options.hmr
      ? [
          { id: 'timer', name: import.meta.resolve('@deepseek-ai/cordis-plugin-timer') },
          {
            id: 'hmr',
            name: import.meta.resolve('@deepseek-ai/dsh-hmr'),
            config: { root: [], debounce: 20, ignored: [] },
          },
        ]
      : []),
    ...(options.uiTransport
      ? [
          { id: 'remote-access', name: import.meta.resolve('@deepseek-ai/dsh-api-remote-access') },
          { id: 'typert', name: import.meta.resolve('@deepseek-ai/dsh-typert-registry') },
          { id: 'gateway', name: import.meta.resolve('@deepseek-ai/dsh-api-gateway') },
        ]
      : []),
    { id: 'llm', name: import.meta.resolve('@deepseek-ai/dsh-llm') },
    { id: 'session', name: import.meta.resolve('@deepseek-ai/dsh-session-store') },
    { id: 'session-data', name: import.meta.resolve('@deepseek-ai/dsh-session-data-persisted') },
    { id: 'projection', name: import.meta.resolve('@deepseek-ai/dsh-session-projection') },
    {
      id: 'prompt',
      name: import.meta.resolve('@deepseek-ai/dsh-system-prompt'),
      config: { personaPrefix: '' },
    },
    { id: 'tools', name: import.meta.resolve('@deepseek-ai/dsh-tools') },
    ...(options.ptc
      ? [
          { id: 'local-fs', name: import.meta.resolve('@deepseek-ai/dsh-fs-local') },
          {
            id: 'working-directory',
            name: import.meta.resolve('@deepseek-ai/dsh-working-directory'),
            config: { defaultDirectory: directory },
          },
          { id: 'subprocess', name: import.meta.resolve('@deepseek-ai/dsh-subprocess-local') },
          { id: 'sandbox', name: import.meta.resolve('@deepseek-ai/dsh-sandbox-local') },
          {
            id: 'sandbox-policy',
            name: import.meta.resolve('@deepseek-ai/dsh-sandbox-policy'),
            config: { workspaceRoot: directory },
          },
          { id: 'ptc-runtime', name: import.meta.resolve('@deepseek-ai/dsh-ptc-runtime-node') },
          {
            id: 'tool-registry-ptc',
            name: import.meta.resolve('@deepseek-ai/dsh-tool-registry-ptc'),
          },
        ]
      : [
          {
            id: 'tool-registry-native',
            name: import.meta.resolve('@deepseek-ai/dsh-tool-registry-native'),
          },
        ]),
    { id: 'agent', name: import.meta.resolve('@deepseek-ai/dsh-agent') },
    { id: 'storage', name: import.meta.resolve('@deepseek-ai/dsh-storage') },
    {
      id: 'storage-json',
      name: import.meta.resolve('@deepseek-ai/dsh-storage-json'),
      config: { root: storageRoot },
    },
    {
      id: 'storage-domain',
      name: import.meta.resolve('@deepseek-ai/dsh-storage-domain'),
      config: { backend: 'json' },
    },
    ...(options.persistenceRoot === false
      ? []
      : [
          {
            id: 'persistence',
            name: import.meta.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
            config: {
              root: options.persistenceRoot ?? join(directory, 'sessions'),
              compression: 'none',
            },
          },
        ]),
    {
      id: 'query',
      name: import.meta.resolve('@deepseek-ai/dsh-session-query-sqlite'),
      config: { path: ':memory:', openAt: 'never' },
    },
    ...(options.preAgentMetadata
      ? [
          {
            id: 'pre-agent-metadata',
            name: new URL('./fixtures/pre-agent-metadata.mjs', import.meta.url).href,
          },
        ]
      : []),
    ...(withShutter
      ? [
          {
            id: 'shutter',
            name: new URL('../dist/index.js', import.meta.url).href,
            config: {
              ...(options.ui === undefined ? {} : { ui: options.ui }),
              ...(options.rolloverTolerance === undefined
                ? {}
                : { rolloverTolerance: options.rolloverTolerance }),
              ...(options.reasoningEffortMapping === undefined
                ? {}
                : { reasoningEffortMapping: options.reasoningEffortMapping }),
              rolloverPrices: options.rolloverPrices ?? {
                models: {
                  fixed: {
                    fixedCost: 3,
                    tiers: [
                      {
                        tierOrdinal: 0,
                        lowerBoundTokens: 0,
                        hitPrice: 0.5,
                        missPrice: 1,
                        outputPrice: 2,
                      },
                    ],
                  },
                },
              },
              search: nativeArtifacts.search,
              meter: nativeArtifacts.meter,
            },
          },
        ]
      : []),
    ...(beforeAgentLoop === undefined
      ? []
      : [{ id: 'before-agent-loop', name: beforeAgentLoop.href }]),
    {
      id: 'agent-loop',
      name: import.meta.resolve('@deepseek-ai/dsh-agent-loop'),
      ...(options.loopRequiresShutter
        ? { inject: ['shutter', ...(options.beforeAgentLoop === undefined ? [] : ['dshV3Probe'])] }
        : {}),
    },
  ]
  try {
    await writeFile(configuration, JSON.stringify(entries))
    const { boot } = (await import(
      import.meta.resolve('@deepseek-ai/dsh-app-boot')
    )) as typeof import('@deepseek-ai/dsh-app-boot')
    // The real host prepare boundary owns this fixture's isolated data namespace.
    // Production configuration contains no storage path or test-only entry point.
    const ctx = await boot('shutter-startup-test', configuration, undefined, (ctx) => {
      ctx.set('dshHomePath', (...parts: string[]) => {
        if (parts[0] === 'shutter') return join(storageRoot, ...parts.slice(1))
        return join(directory, 'home', ...parts)
      })
    })
    const adapter = new StartupTestAdapter()
    ctx.llm.registerAdapter(['startup-test'], adapter)
    const events: SessionEvent[] = []
    ctx.on('session/event', (_session, event) => {
      events.push(event)
    })
    // Test observations are transient addresses, keyed by the actual Session occurrence.
    // A cold reopen or deleted/recreated id cannot inherit another Session's addresses.
    const foregrounds = new WeakMap<Session, Set<ActivityId>>()
    ctx.on('shutter/runtime-read-change', (notice) => {
      if (notice.kind !== 'committed' || notice.change.kind !== 'foreground-request-start') return
      const session = ctx.agents.get(SessionId(notice.sessionId))?.session
      // Detached Agent work cannot become a new assertion target; settle rejects stale Agents.
      if (session === undefined) return
      let starts = foregrounds.get(session)
      if (starts === undefined) {
        starts = new Set()
        foregrounds.set(session, starts)
      }
      starts.add(notice.change.activityId)
    })
    return {
      ctx,
      adapter,
      events,
      storageRoot,
      loaderConfiguration: configuration,
      /** Explicit assertion for every real foreground start observed in this Session by
       * this host, up to this invocation (including every tool/continuation step).
       * SDK idle and ordinary reads retain their contracts; pending-work tests must opt out.
       * Cold historical starts are recovered by the product, not invented by this observer.
       * The 10-second fixture budget matches actual SQL/native gate waits elsewhere in
       * these host tests and leaves cleanup time within Vitest's 40-second deadline. */
      async settleForeground(agent: Agent, signal = AbortSignal.timeout(10_000)) {
        if (ctx.agents.get(agent.id) !== agent)
          throw new Error('Foreground settlement requires the current public Agent')
        const starts = foregrounds.get(agent.session)
        if (starts === undefined)
          throw new Error('No real foreground start was observed for this Session')
        // Snapshot at entry: later requests never expand this invocation's obligations.
        // This set is a read worklist, not a completion fact. Only public SQL details prove
        // each end and both calculators; completed calls need no repeat IPC on later commits.
        const pending = new Set(starts)
        const cut = Number(agent.session.seq)
        const result = await readCommittedView(
          ctx,
          agent.id,
          async () => {
            for (const startActivityId of pending) {
              signal.throwIfAborted()
              const detail = await ctx.shutter.readCallDetails(
                agent.id, { kind: 'call', startActivityId }, signal,
              )
              const call = detail.calls[0]
              if (call === undefined || call.startActivityId !== startActivityId || call.purpose !== 'foreground')
                throw new Error('The public read lost the observed foreground call')
              if (ctx.agents.get(agent.id) !== agent)
                throw new Error('Foreground settlement lost the current public Agent')
              if (call.end !== null && call.pendingCalculations.length === 0) {
                pending.delete(startActivityId)
                // Accepted end/entry facts are immutable for this actual Session. Forget
                // only verified addresses, keeping later invocations proportional to new work.
                starts.delete(startActivityId)
              }
            }
            const overview = await ctx.shutter.readOverview(agent.id, signal)
            if (ctx.agents.get(agent.id) !== agent)
              throw new Error('Foreground settlement lost the current public Agent')
            return overview
          },
          (overview) => pending.size === 0 && overview.acceptedRawEnd >= cut,
          signal,
        )
        return result
      },
      async dispose(): Promise<void> {
        try {
          await ctx.fiber.dispose()
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    }
  } catch (error: unknown) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
