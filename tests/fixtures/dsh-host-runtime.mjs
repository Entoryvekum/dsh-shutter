import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { verifyJsonlSystemReplacementColdRead } from './dsh-format-cold-contract.mjs'

const root = resolve(process.argv[2]),
  mode = process.argv[3],
  dataRoot = join(root, 'runtime-' + process.versions.node)
const fromRoot = createRequire(join(root, 'package.json'))
const load = (name) => import(pathToFileURL(fromRoot.resolve(name)).href)
const paths = {}
for (const name of ['dsh-agent', 'dsh-agent-loop', 'dsh-session', 'dsh-llm', 'dsh-app-boot']) {
  const key = `@deepseek-ai/${name}`,
    path = await realpath(fromRoot.resolve(key))
  assert.ok(path.startsWith(`${root}${sep}node_modules${sep}`))
  paths[key] = path
}
assert.equal(mode, 'host')
// The same fresh installed graph is exercised sequentially by both Node majors;
// each real Loader owns its own JSONL/SQL namespace and diagnostic files.
await mkdir(dataRoot)
const plugin = await load('dsh-shutter')
// Exercise current ownership/source imports as well as the public package barrel.
// Every internal import must work against the original published dependency graph.
const pluginRoot = dirname(fromRoot.resolve('dsh-shutter/package.json')),
  internalImports = {}
for (const relative of ['dist/storage/core/owner.js', 'dist/source/foreground-source-owner.js']) {
  const file = join(pluginRoot, relative)
  await import(pathToFileURL(file).href)
  internalImports[relative] = file
}
assert.equal(typeof plugin.ContextMeter.prototype.inspect, 'function')
const entries = [
  ['llm', 'dsh-llm'],
  ['sessions', 'dsh-session-store'],
  ['session-data', 'dsh-session-data-persisted'],
  ['projection', 'dsh-session-projection'],
  ['prompt', 'dsh-system-prompt', { personaPrefix: '' }],
  ['tools', 'dsh-tools'],
  ['tool-executor', 'dsh-tool-registry-native'],
  ['agents', 'dsh-agent'],
  [
    'persistence',
    'dsh-session-persistence-jsonl',
    { root: join(dataRoot, 'sessions'), compression: 'none' },
  ],
  ['loop', 'dsh-agent-loop'],
].map(([id, name, config]) => ({
  id,
  name: fromRoot.resolve(`@deepseek-ai/${name}`),
  ...(config === undefined ? {} : { config }),
}))
const configuration = join(dataRoot, 'host.json')
await writeFile(configuration, JSON.stringify(entries))
const { boot } = await load('@deepseek-ai/dsh-app-boot')
const ctx = await boot('shutter-formal-host-contract', configuration, undefined, (ctx) => {
  ctx.set('dshHomePath', (...parts) => join(dataRoot, ...parts))
})
const storageRoot = join(dataRoot, 'shutter')
let failed = false,
  primary
try {
  const config = {
    ui: false,
    rolloverPrices: {
      models: {
        fixed: {
          fixedCost: 3,
          tiers: [
            { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.5, missPrice: 1, outputPrice: 2 },
          ],
        },
      },
    },
  }
  await plugin.apply(ctx, config)
  assert.ok(ctx.get('shutter'))
  const { defaultArtifactPaths } = await import(
    pathToFileURL(join(pluginRoot, 'dist/artifacts.js')).href
  )
  const installedArtifacts = defaultArtifactPaths(),
    nativeArtifacts = {}
  for (const [kind, name] of [
    ['meter', 'shutter-context-meter'],
    ['search', 'shutter-search'],
  ]) {
    const relative =
      'native/context-meter/target/release/' + name + (process.platform === 'win32' ? '.exe' : '')
    const executablePath = installedArtifacts[kind].executablePath
    assert.equal(executablePath, join(pluginRoot, relative))
    nativeArtifacts[relative] = createHash('sha256')
      .update(await readFile(executablePath))
      .digest('hex')
  }
  const agentModule = await load('@deepseek-ai/dsh-agent')
  assert.ok(ctx.agents instanceof agentModule.AgentRegistry)
  const llm = await load('@deepseek-ai/dsh-llm'),
    session = await load('@deepseek-ai/dsh-session')
  let calls = 0,
    handle,
    restored
  const requests = [],
    inspections = [],
    operations = []
  // Observe the actual Loader-owned Native operation without replacing its waiter,
  // actual, controls or result. This is transient formal evidence, not a test port.
  const meter = Reflect.get(ctx.shutter, 'meter'),
    inspect = meter.inspect
  meter.inspect = function (...args) {
    const operation = Reflect.apply(inspect, this, args),
      record = { input: structuredClone(args[0]) }
    inspections.push(record)
    operations.push(operation)
    void operation.then(
      (result) => {
        record.result = result
      },
      () => {},
    )
    return operation
  }
  class Adapter extends llm.LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } }
    }
    async *stream(request) {
      calls++
      assert.ok(ctx.shutter)
      assert.equal(request.messages.length > 0, true)
      requests.push(structuredClone(request))
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'host result' } }
      yield {
        type: 'usage',
        usage: {
          inputTokens: 7,
          outputTokens: 2,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['host-test'], new Adapter())
  const id = session.SessionId('formal-external-host')
  let before,
    detail,
    cold,
    callStart,
    native,
    publicFailed = false,
    publicCause
  // One controlled real call owns this explicit assertion prerequisite. Ordinary
  // readers and SDK idle remain independent of raw/end/calculator completion.
  let changed = Promise.withResolvers()
  const stopReadChanges = ctx.on('shutter/runtime-read-change', (notice) => {
    if (notice.kind !== 'committed' || notice.sessionId !== id) return
    if (notice.change.kind === 'foreground-request-start') {
      assert.equal(callStart, undefined, 'The controlled host sent a second foreground start')
      callStart = notice.change.activityId
    }
    const previous = changed
    changed = Promise.withResolvers()
    previous.resolve()
  })
  try {
    handle = await ctx.agents.create({
      sessionId: id,
      agentOptions: { provider: 'host-test', model: 'fixed' },
    })
    assert.ok(
      handle.agent.session instanceof (await load('@deepseek-ai/dsh-session-store')).Session,
    )
    handle.agent.followup(
      llm.createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'host input' }],
      }),
    )
    await handle.agent.whenIdle()
    assert.equal(calls, 1)
    assert.ok(Number.isSafeInteger(callStart), 'The host has no real committed foreground start')
    const receivedCut = handle.agent.session.seq
    for (;;) {
      // Subscribe before reading; only a real commit permits another successful read.
      // Reader errors propagate, and known/unknown bills are asserted after completion.
      const next = changed.promise
      const current = await ctx.shutter.readCallDetails(id, {
        kind: 'call',
        startActivityId: callStart,
      })
      assert.equal(current.calls.length, 1)
      assert.equal(current.calls[0].startActivityId, callStart)
      before = await ctx.shutter.readOverview(id)
      if (
        current.calls[0].end !== null &&
        current.calls[0].pendingCalculations.length === 0 &&
        before.acceptedRawEnd >= receivedCut
      )
        break
      await next
    }
    assert.equal(before.counts.find((value) => value.purpose === 'foreground').calls, 1)
    assert.equal(before.counts.find((value) => value.purpose === 'foreground').openCalls, 0)
    assert.equal(before.local.purposes.foreground.status, 'known')
    assert.deepEqual(before.provider.purposes.foreground, {
      status: 'known',
      amount: 11,
      knownSubtotal: 11,
    })
    assert.equal(before.prices[0].fixedCost, 3)
    await handle.dispose()
    assert.equal(ctx.agents.get(id), undefined)
    const database = new DatabaseSync(
      join(storageRoot, 's' + Buffer.from(id).toString('hex') + '.sqlite'),
      { readOnly: true },
    )
    try {
      assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
      const starts = database
        .prepare('SELECT startActivityId,endKind FROM foreground_requests')
        .all()
      assert.equal(starts.length, 1)
      assert.equal(starts[0].endKind, 'committed')
      callStart = starts[0].startActivityId
      assert.equal(database.prepare('SELECT COUNT(*) n FROM pending_call_calculations').get().n, 0)
    } finally {
      database.close()
    }
    // These public offline reads acquire their own finite guards sequentially.
    cold = await ctx.shutter.readOverview(id)
    assert.deepEqual(cold, before)
    const selected = await ctx.shutter.readCallDetails(id, {
      kind: 'call',
      startActivityId: callStart,
    })
    assert.equal(selected.task, null)
    assert.equal(selected.calls.length, 1)
    detail = selected.calls[0]
    assert.equal(detail.end.kind, 'committed')
    assert.equal(detail.end.pullObserved, true)
    assert.equal(detail.local.inputTokens > 0, true)
    assert.equal(detail.local.inputTokens === 7, false)
    assert.deepEqual(detail.provider.quantities, {
      uncachedInput: 7,
      cacheRead: 0,
      cacheWrite: 0,
      output: 2,
    })
    assert.deepEqual(detail.pendingCalculations, [])
    await Promise.all(operations.map((operation) => operation.actual))
    native = inspections.find((record) => record.input.inputs.some((input) => input.id === 'I'))
    assert.ok(native?.result)
    assert.equal(
      native.result.inputs.find((input) => input.id === 'I').inputTokens,
      detail.local.inputTokens,
    )
    assert.deepEqual(
      native.input.inputs.find((input) => input.id === 'I').context.messages,
      requests[0].messages,
    )
    restored = await ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: { provider: 'host-test', model: 'fixed' },
    })
    const reopened = await ctx.shutter.readOverview(id)
    assert.deepEqual(reopened.local, before.local)
    assert.deepEqual(reopened.provider, before.provider)
    assert.equal(reopened.enrollmentActivityId, before.enrollmentActivityId)
    assert.deepEqual(reopened.counts, before.counts)
    assert.equal(calls, 1)
    await restored.dispose()
    assert.equal(ctx.agents.get(id), undefined)
    await writeFile(join(dataRoot, 'host-public-reopened.json'), JSON.stringify(reopened, null, 2))
  } catch (cause) {
    publicFailed = true
    publicCause = cause
  } finally {
    stopReadChanges()
    meter.inspect = inspect
    const cleanup = await Promise.allSettled([
      restored?.dispose(),
      handle?.dispose(),
      ...operations.map((operation) => operation.actual),
    ])
    const errors = cleanup
      .filter((value) => value.status === 'rejected')
      .map((value) => value.reason)
    try {
      await writeFile(
        join(dataRoot, 'host-public-evidence.json'),
        JSON.stringify(
          {
            before,
            cold,
            detail,
            nativeInspections: inspections,
            requests,
            failed: publicFailed,
            primary: publicFailed
              ? {
                  name: publicCause?.name,
                  message: publicCause?.message,
                  stack: publicCause?.stack,
                }
              : null,
          },
          null,
          2,
        ),
      )
    } catch (cause) {
      errors.push(cause)
    }
    if (publicFailed) {
      if (errors.length)
        throw new AggregateError(
          [publicCause, ...errors],
          'Public installed host work and cleanup failed',
        )
      throw publicCause
    }
    if (errors.length) throw new AggregateError(errors, 'Public installed host cleanup failed')
  }
  const formatColdReads = await verifyJsonlSystemReplacementColdRead(ctx)

  console.log(
    JSON.stringify({
      mode,
      node: process.version,
      dataRoot,
      paths,
      nativeArtifacts,
      result: 'actual-host-published-called-closed',
      calls,
      formatColdReads,
      publicSql: {
        sessionId: id,
        callStart,
        enrollmentActivityId: before.enrollmentActivityId,
        nativeInputTokens: detail.local.inputTokens,
        providerInputTokens: detail.provider.quantities.uncachedInput,
        offlineRead: true,
        reopened: true,
      },
    }),
  )
} catch (cause) {
  failed = true
  primary = cause
} finally {
  try {
    await ctx.fiber.dispose()
  } catch (cause) {
    if (failed)
      throw new AggregateError([primary, cause], 'Installed host work and actual shutdown failed')
    throw cause
  }
  if (failed) throw primary
}
