import { fixtureDirectory } from './fixture-directory.js'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RuntimePrices } from '../src/runtime/runtime-prices.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { createStartupTestContext } from './startup-context.js'
import { maintenanceKind } from './maintenance-context.js'
import { readPreparationHints } from './preparation-hints.js'
import { summaryRecords } from './preparation-record-fixture.js'
import { readCommittedView } from './runtime-read-change-fixture.js'
import { decisionJsonChunks } from './decision-json-fixture.js'

export const forkRoute = { provider: 'fork-public', model: 'fixed' }
export const forkInput = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
interface Target { readonly id: number; readonly hash: string; readonly representation: 'raw' | 'reduced' | 'minimal' }

/** A real lower provider. Only its output is controlled; Runtime owns task selection,
 * Native witnesses, durable d/m/a, receipts, accounting and all actual IO lifetimes. */
export class ForkSessionAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
  }
  readonly requests: GenerateOptions[] = []
  readonly maintenanceRequests: GenerateOptions[] = []
  hook: ((request: GenerateOptions) => Promise<readonly StreamChunk[] | undefined>) | undefined
  choose: (target: Target) => { representation: 'raw' | 'reduced' | 'minimal' | 'hidden'; retentionLevel: 1 | 2 | 3 | 4 } = target => ({
    representation: ({ raw: 'reduced', reduced: 'minimal', minimal: 'hidden' } as const)[target.representation], retentionLevel: target.representation === 'reduced' ? 3 : 2,
  })
  private decisions = 0
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const kind = maintenanceKind(request)
    if (kind === undefined) this.requests.push(request)
    else this.maintenanceRequests.push(request)
    const scripted = await this.hook?.(request)
    if (scripted !== undefined) { yield* scripted; return }
    if (kind === 'preparation') {
      const instruction = request.messages.findLast(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('The following JSON array lists the target blocks')))
      if (instruction === undefined) throw new Error('Real fork Summary lost its actual block hints')
      const hints = readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join('\n'))
      const records = hints.flatMap(target => summaryRecords(target.id, target.hash, `Actual prepared fork detail ${target.id}`,
        `Actual prepared fork memory ${target.id}`, 0, target.source_units))
      yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } }
    } else if (kind === 'decision') {
      const instruction = request.messages.findLast(message => message.role === 'user'
        && message.content.some(part => part.type === 'text' && part.text.includes('Targets (locate each block by its number and hash):\n')))
      if (instruction === undefined) throw new Error('Real fork Decision lost its actual target list')
      const text = instruction.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      const targets = JSON.parse(text.split('Targets (locate each block by its number and hash):\n')[1]!) as readonly Target[]
      this.decisions++
      yield* decisionJsonChunks(targets.map(target => {
        const choice = this.choose(target)
        return { id: target.id, hash: target.hash, representation: choice.representation,
          ...(choice.representation === 'hidden' ? {} : { rating: { retentionLevel: choice.retentionLevel } }) }
      }), { inputTokens: 7, outputTokens: 3 })
    } else yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Actual public fork foreground reply' } }
    if (kind !== 'decision') {
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

/** Test-only host with explicit real SDK handles/scopes. Event arrays are observations,
 * never production state, a source fallback, or a replacement for public durable reads. */
export async function forkSessionFixture(name: string, options: { root?: string; sessionId?: string; resume?: boolean;
  rolloverPrices?: RuntimePrices; persistenceRoot?: string;
  setup?: (host: Awaited<ReturnType<typeof createStartupTestContext>>) => void } = {}) {
  const root = options.root ?? await mkdtemp(join(fixtureDirectory, name + '-')), directory = await mkdtemp(join(root, 'host-'))
  const config = { storageRoot: join(root, 'storage'), persistenceRoot: options.persistenceRoot ?? join(root, 'sessions'), ui: false,
    rolloverPrices: options.rolloverPrices ?? { models: { fixed: { fixedCost: 1_000_000,
      tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 }] } } } }
  await writeFile(join(directory, 'config.json'), JSON.stringify({ node: process.version, execPath: process.execPath, options: {
    sessionId: options.sessionId ?? name, resume: options.resume ?? false }, config }, null, 2))
  const f = await createStartupTestContext(true, config), events = new Map<Session, SessionEvent[]>(), adapter = new ForkSessionAdapter()
  const scopes: ReturnType<typeof createScope>[] = []
  let parent: Awaited<ReturnType<typeof f.ctx.agents.create>> | undefined
  let closing: Promise<void> | undefined
  const stop = f.ctx.on('session/event', (session, event) => {
    let values = events.get(session)
    if (values === undefined) { values = []; events.set(session, values) }
    values.push(event)
  })
  try {
    f.ctx.llm.registerAdapter([forkRoute.provider], adapter); options.setup?.(f)
    const caller = f.ctx.plugin({ inject: ['agents', 'sessionPersistence'], apply() {} }); await caller.await()
    const id = SessionId(options.sessionId ?? name)
    parent = options.resume ? await f.ctx.agents.resume({ resumeSessionId: id, agentOptions: forkRoute })
      : await f.ctx.agents.create({ sessionId: id, agentOptions: forkRoute })
    const agent = parent.agent, sourceEvents = (current: Agent) => events.get(current.session) ?? []
    const generate = async (text: string, current = agent) => {
      current.followup(forkInput(text)); await current.whenIdle(); return f.ctx.shutter.readOverview(current.id)
    }
    return { ...f, parent, agent, adapter, root, directory, config, caller, sourceEvents, generate,
      /** Exercise permanent pending only at a genuine active request. The outer public
       * hook cancels after Shutter prepares it and before any new foreground model send. */
      async applyPendingAtRequest(current: Agent) {
        let entered = false
        const requests = adapter.requests.length
        const stopRequest = f.ctx.on('agent/request', async ({ agent: actual }, next) => {
          if (actual !== current || entered) return next()
          entered = true
          const request = await next()
          current.cancel({ kind: 'user' })
          return request
        }, { prepend: true })
        try {
          current.followup(forkInput('A genuine request adopts only the remaining permanent authorization'))
          await current.whenIdle()
          if (!entered) throw new Error('The real pending request did not enter its public boundary')
          if (adapter.requests.length !== requests) throw new Error('Pending-only recovery sent an unexpected foreground call')
          const cut = current.session.seq
          await readCommittedView(f.ctx, current.id, () => f.ctx.shutter.readOverview(current.id),
            view => view.acceptedRawEnd >= cut)
        } finally { stopRequest() }
      },
      scope() { const value = createScope(caller.ctx, {}); scopes.push(value); return value },
      blocks: async (current = agent) => (await f.ctx.shutter.readBlocks(current.id, { afterNumber: null, limit: 100 })).blocks,
      replacements: (current = agent) => sourceEvents(current).filter(event => readShutterReplacement(event) !== undefined),
      async prefix(current = agent) {
        return current.runMaintenance(async () => {
          if (!await f.ctx.sessions.flush(current.session)) throw new Error('Public fork assertion has no actual DSH checkpoint')
          const handle = await f.ctx.sessionPersistence.open(current.id, 'read')
          let failure: { cause: unknown } | undefined
          try { return (await handle.read(0)).events }
          catch (cause) { failure = { cause }; throw cause }
          finally {
            try { await handle.close() } catch (cause) {
              if (failure !== undefined) throw new AggregateError([failure.cause, cause], 'Fork assertion read and close failed', { cause: failure.cause })
              throw cause
            }
          }
        })
      },
      async database(current: Agent | string = agent) {
        const canonicalRoot = await readStorageRoot(config.storageRoot)
        if (canonicalRoot === undefined) throw new Error('Real public fork target has no managed storage root')
        const database = new DatabaseSync(sessionPaths(canonicalRoot, typeof current === 'string' ? current : current.id).databasePath, { readOnly: true })
        // Callers assert real completion before stable low-level SQL comparisons. Do not
        // retain an external read transaction across the independently running writer.
        database.exec('PRAGMA busy_timeout=5000')
        return database
      },
      async seed(count = 2) {
        for (let index = 0; index < count; index++) {
          await generate(`UNIQUE FORK ORIGINAL BLOCK ${index + 1} `.repeat(1_200))
          await generate('actual successor input for the completed source block')
        }
        await generate('actual current input outside the prepared source blocks')
      },
      dispose(): Promise<void> {
        // Exactly this fixture's one actual exit is reused, including a failed exit. A
        // later test finally must not retry a resource close or lose its original error.
        return closing ??= (async () => {
        const errors: unknown[] = []
        for (const scope of scopes) { try { await scope.dispose() } catch (cause) { errors.push(cause) } }
        try { await parent!.dispose() } catch (cause) { errors.push(cause) }
        try { await f.dispose() } catch (cause) { errors.push(cause) }
        try { await stop() } catch (cause) { errors.push(cause) }
        try { await writeFile(join(directory, 'events.json'), JSON.stringify([...events].map(([session, values]) => ({ id: session.id, events: values })), null, 2)) }
        catch (cause) { errors.push(cause) }
        if (errors.length === 1) throw errors[0]
        if (errors.length !== 0) throw new AggregateError(errors, 'Public fork host resource cleanup failed', { cause: errors[0] })
        })()
      },
    }
  } catch (cause) {
    const cleanup = await Promise.allSettled([...(parent === undefined ? [] : [parent.dispose()]), f.dispose(), stop()])
    const errors = cleanup.flatMap(result => result.status === 'rejected' && result.reason !== cause ? [result.reason as unknown] : [])
    if (errors.length !== 0) throw new AggregateError([cause, ...errors], 'Public fork fixture setup and cleanup failed', { cause })
    throw cause
  }
}
