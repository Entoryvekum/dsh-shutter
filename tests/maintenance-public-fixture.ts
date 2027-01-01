import { fixtureDirectory } from './fixture-directory.js'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { RuntimePrices } from '../src/runtime/runtime-prices.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'
import { rawCut, rawSeq } from '../src/storage/primitives.js'
import type { RetentionLevel } from '../src/storage/primitives.js'
import { readStorageRoot, sessionPaths } from '../src/storage/core/paths.js'
import { readShutterReplacement } from '../src/source/replacement-carrier.js'
import { createStartupTestContext } from './startup-context.js'
import { maintenanceKind } from './maintenance-context.js'
import { requestedBlocks } from './preparation-hints.js'
import { summaryRecords } from './preparation-record-fixture.js'
import { RuntimeSqlWorkerFixture } from './runtime-sql-worker-fixture.js'

export const maintenanceInput = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
export type PublicMaintenanceCall = 'foreground' | 'preparation' | 'decision'

/** Real public Agent/Startup/SDK/SQL/Native source only. The provider is scripted, and every
 * seal/summary/decision/application is owned by the production Runtime, never a fixture writer. */
export async function maintenancePublicFixture(
  options: {
    ptc?: boolean
    imageOffload?: boolean
    summaryLevel?: RetentionLevel
    fixedCost?: number
    reducedSummary?: string
    minimalSummary?: string
    seedRepetitions?: number
    root?: string
    sessionId?: string
    uiTransport?: boolean
    reasoningEffortMapping?: import('../src/call/reasoning-effort.js').EffortMapping
    rolloverPrices?: RuntimePrices
    rolloverTolerance?: { upper: number }
    resume?: boolean
    setup?: (
      host: Awaited<ReturnType<typeof createStartupTestContext>>,
      sql: RuntimeSqlWorkerFixture,
    ) => void
  } = {},
) {
  const root = options.root ?? (await mkdtemp(join(fixtureDirectory, 'session-')))
  const tiers = [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 }]
  const config = {
    ptc: options.ptc ?? false,
    ...(options.rolloverTolerance ? { rolloverTolerance: options.rolloverTolerance } : {}),
    ...(options.imageOffload
      ? { beforeAgentLoop: import.meta.resolve('@deepseek-ai/dsh-compaction-image-offload') }
      : {}),
    storageRoot: join(root, 'storage'),
    persistenceRoot: join(root, 'sessions'),
    uiTransport: options.uiTransport ?? false,
    ...(options.reasoningEffortMapping === undefined
      ? {}
      : { reasoningEffortMapping: options.reasoningEffortMapping }),
    rolloverPrices: options.rolloverPrices ?? {
      models: {
        fixed: { fixedCost: options.fixedCost ?? 1_000_000, tiers },
        cheap: { fixedCost: 1, tiers },
        costly: { fixedCost: 1_000_000, tiers },
      },
    },
  }
  // The file owns the default root across host restarts. Each reopen
  // gets its own controlled configuration record; no environment/credentials are dumped.
  await mkdir(root, { recursive: true })
  const occurrence = await mkdtemp(join(root, 'runtime-'))
  await writeFile(
    join(occurrence, 'config.json'),
    JSON.stringify(
      {
        node: process.version,
        executable: process.execPath,
        sessionId: options.sessionId ?? 'maintenance-public',
        resume: options.resume ?? false,
        summaryLevel: options.summaryLevel ?? 0,
        reducedSummary: options.reducedSummary ?? 'Prepared public Runtime summary.',
        minimalSummary: options.minimalSummary ?? 'Public memory.',
        seedRepetitions: options.seedRepetitions ?? 1600,
        config,
      },
      null,
      2,
    ) + '\n',
  )
  const sql = new RuntimeSqlWorkerFixture(join(await realpath(root), 'storage'), [
    options.sessionId ?? 'maintenance-public',
  ])
  let host: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
  let closing: Promise<void> | undefined
  // Begin actual owner closing before releasing any held command, then join all real IO.
  const closeHost = () =>
    (closing ??= (async () => {
      const actual = host?.dispose()
      sql.release()
      const failures = [
        ...(await Promise.allSettled([actual])),
        ...(await Promise.allSettled([sql.close()])),
      ]
      const causes = [
        ...new Set(
          failures.flatMap((value) => (value.status === 'rejected' ? [value.reason] : [])),
        ),
      ]
      if (causes.length === 1) throw causes[0]
      if (causes.length !== 0)
        throw new AggregateError(causes, 'Public host and actual worker cleanup failed', {
          cause: causes[0],
        })
    })())
  try {
    host = await createStartupTestContext(true, config)
    const liveHost = host
    options.setup?.(liveHost, sql)
    const trace: PublicMaintenanceCall[] = [],
      original = liveHost.adapter.stream.bind(liveHost.adapter)
    let hook:
      | ((
          request: GenerateOptions,
          kind: PublicMaintenanceCall,
        ) => Promise<void | AsyncIterable<StreamChunk>>)
      | undefined
    const stream = vi
      .spyOn(liveHost.adapter, 'stream')
      .mockImplementation(async function* (request) {
        const kind = maintenanceKind(request) ?? 'foreground'
        trace.push(kind)
        // The existing provider hook may supply its real adapter iterator, including actual
        // cancellation/return/late usage. It never replaces Runtime or SDK ownership proofs.
        const response = await hook?.(request, kind)
        if (response !== undefined) {
          yield* response
          return
        }
        if (kind !== 'preparation') {
          yield* original(request)
          return
        }
        liveHost.adapter.maintenanceRequests.push(request)
        const records = requestedBlocks(request).flatMap((target) =>
          summaryRecords(
            target.id,
            target.hash,
            options.reducedSummary === undefined ? 'Prepared public Runtime summary.' : target.id + ' ' + options.reducedSummary,
            options.minimalSummary ?? 'Public memory.',
            options.summaryLevel ?? 0,
            target.source_units,
          ),
        )
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: JSON.stringify({ records }) },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
    const id = SessionId(options.sessionId ?? 'maintenance-public'),
      agentOptions = { provider: 'startup-test', model: 'fixed' }
    const handle = options.resume
      ? await liveHost.ctx.agents.resume({ resumeSessionId: id, agentOptions })
      : await liveHost.ctx.agents.create({ sessionId: id, agentOptions })
    const agent = handle.agent
    const generate = async (text = 'next actual request') => {
      agent.followup(maintenanceInput(text))
      await agent.whenIdle()
    }
    const selection = () => ({
      rawRange: { fromSeq: rawSeq(0), toSeq: rawCut(agent.session.seq) },
      afterStartActivityId: null,
      limit: 100,
      openTaskStartActivityIds: [],
    })
    return {
      ...liveHost,
      agent,
      handle,
      root,
      config,
      trace,
      generate,
      stop: closeHost,
      sql,
      setHook(value: typeof hook) {
        hook = value
      },
      selectModel(model: 'fixed' | 'cheap' | 'costly' | 'unknown') {
        agent.model.select({ provider: 'startup-test', model })
      },
      overview: () => liveHost.ctx.shutter.readOverview(agent.id),
      blocks: async () =>
        (await liveHost.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 100 })).blocks,
      summaries: async () =>
        (await liveHost.ctx.shutter.readSummaryTasks(agent.id, selection())).items,
      decisions: async () =>
        (await liveHost.ctx.shutter.readDecisionTasks(agent.id, selection())).items,
      replacements: () =>
        agent.session
          .snapshotEvents()
          .filter((event) => readShutterReplacement(event) !== undefined),
      async seed(count = 1) {
        for (let index = 0; index < count; index++) {
          await generate(`UNIQUE RAW BLOCK ${index + 1} `.repeat(options.seedRepetitions ?? 1600))
          await generate('successor input keeps the preceding block unprotected')
        }
        await generate('leave the latest input in the actual open block')
      },
      async dispose() {
        // Only this real host owns teardown. Adapter state is transient and released after its actual drain.
        try {
          await closeHost()
        } finally {
          stream.mockRestore()
        }
      },
    }
  } catch (cause: unknown) {
    const [cleanup] = await Promise.allSettled([closeHost()])
    if (cleanup.status === 'rejected' && cleanup.reason !== cause)
      throw new AggregateError(
        [cause, cleanup.reason],
        'Public maintenance fixture setup and actual host close failed',
        { cause },
      )
    throw cause
  }
}

/** Test-only exact target reservation; the sole native hook forwards once unchanged.
 * close joins only deferred forwarding; fixture disposal separately joins the actual host/IO. */
export function pauseMaintenanceCommit(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
  kind: Parameters<RuntimeSqlWorkerFixture['pause']>[0],
) {
  return fixture.sql.pause(kind)
}

/** Pure assertion connection: SQLite itself rejects writes. A bounded busy wait permits
 * an already running short real transaction to exit; it does not retry failed assertions. */
export async function maintenanceReadDatabase(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
  sessionId = fixture.agent.id,
) {
  return maintenanceDatabase(fixture, sessionId, true)
}

/** Explicit SQL fault injector for this fixture's already managed target. The caller owns
 * its finite connection/trigger and removes the injected schema before any cold health check. */
export async function maintenanceFaultDatabase(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
  sessionId = fixture.agent.id,
) {
  return maintenanceDatabase(fixture, sessionId, false)
}

/** Opening and configuring a finite test connection changes no accepted business fact.
 * Fault DDL ownership/idempotency remains the injector caller's responsibility. */
async function maintenanceDatabase(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
  sessionId: string,
  readOnly: boolean,
) {
  const root = await readStorageRoot(fixture.config.storageRoot)
  if (root === undefined)
    throw new Error('The actual managed fixture lost its already materialized storage root')
  const database = new DatabaseSync(sessionPaths(root, sessionId).databasePath, {
    enableForeignKeyConstraints: true,
    readBigInts: true,
    readOnly,
  })
  try {
    // Real short SQLite writers may overlap this independent diagnostic connection.
    // Five seconds bounds lock contention below the suite's 40-second test deadline.
    database.exec('PRAGMA busy_timeout=5000')
    return database
  } catch (cause: unknown) {
    database.close()
    throw cause
  }
}

/** Exercise recovery through a genuine request, then cancel at the public request boundary
 * after Shutter returns. This keeps catch-up assertions independent of a new foreground model
 * response; it supplies no fake step, completion or private Runtime hook. */
export function beginRecoveryRequest(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
) {
  let first = true
  const committed = fixture.ctx.on('shutter/runtime-read-change', (notice) => {
    if (
      notice.kind === 'committed' &&
      notice.sessionId === fixture.agent.id &&
      notice.change.kind === 'maintenance-instruction'
    )
      fixture.agent.cancel({ kind: 'user' })
  })
  const release = fixture.ctx.on(
    'agent/request',
    async ({ agent }, next) => {
      if (agent !== fixture.agent || !first) return next()
      first = false
      const config = await next()
      agent.cancel({ kind: 'user' })
      return config
    },
    { prepend: true },
  )
  fixture.agent.followup(maintenanceInput('Real request processes the explicit maintenance intent'))
  return fixture.agent.whenIdle().finally(() => {
    committed()
    release()
  })
}

/** One formal invocation plus its actual request cleanup, without a paid foreground call. */
export async function retryAtNextRequest(
  fixture: Awaited<ReturnType<typeof maintenancePublicFixture>>,
) {
  const result = fixture.ctx.shutter.retryMaintenance(fixture.agent.id)
  const request = beginRecoveryRequest(fixture)
  const results = await Promise.allSettled([result, request])
  const causes = [
    ...new Set(results.flatMap((value) => (value.status === 'rejected' ? [value.reason] : []))),
  ]
  if (causes.length === 1) throw causes[0]
  if (causes.length !== 0)
    throw new AggregateError(causes, 'Recovery and its real request failed', { cause: causes[0] })
  if (results[0].status !== 'fulfilled') throw new Error('Expected a settled recovery result')
  return results[0].value
}
