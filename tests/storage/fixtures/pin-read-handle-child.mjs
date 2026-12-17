import { nativeArtifacts } from '../../fixtures/native-artifacts.mjs'
import assert from 'node:assert/strict'
import { open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { installStorageOwner, claimStorageBinding, findStorageOwner } from '../../../dist/storage/core/owner.js'
import { SessionStore } from '../../../dist/storage/session-store.js'
import { tryAcquireTargetGuard } from '../../../dist/storage/core/target-guard.js'
import { getStorageFaultRetention } from '../../../dist/storage/core/fault-retention.js'
import { ForegroundSourceSink } from '../../../dist/source/foreground-source-owner.js'
import { SessionSourceIntake } from '../../../dist/source/session-source-intake.js'
import { SessionArchiveReader } from '../../../dist/retrieval/context-retrieval.js'
import { SearchIndex } from '../../../dist/retrieval/search-index.js'
import { collectOnlineReconstructionSource } from '../../../dist/storage/reconstruction/reconstruction-collector.js'
import { readOriginalForkSeed } from '../../../dist/storage/reconstruction/fork-seed-source.js'
import { rawCut, rawSeq } from '../../../dist/storage/primitives.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createBlockStart, createBlockEnd, readBlockTag } from '../../../dist/source/block-tag.js'
import { ContextMeter } from '../../../dist/measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../../../dist/measurement/fixed-original-history.js'
import { assembleFixedOriginalHistoryInput } from '../../../dist/source/session-source-assembly.js'

const input = JSON.parse(process.argv[2]), gcCommand = Promise.withResolvers(), finish = Promise.withResolvers()
process.on('message', message => { if (message.kind === 'gc') gcCommand.resolve(); if (message.kind === 'finish') finish.resolve() })
const badClose = input.mode.endsWith('close-error'), badRead = input.mode.includes('read-error')
const undefinedClose = input.mode === 'seed-offline-undefined-close-error'

async function host(name) {
  const entries = [
    ['llm', 'dsh-llm'], ['sessions', 'dsh-session-store'], ['session-data', 'dsh-session-data-persisted'], ['projection', 'dsh-session-projection'], ['prompt', 'dsh-system-prompt', { personaPrefix: '' }],
    ['tools', 'dsh-tools'], ['executor', 'dsh-tool-registry-native'], ['agents', 'dsh-agent'], ['storage', 'dsh-storage'],
    ['json', 'dsh-storage-json', { root: join(input.logs, name + '-kv') }], ['domain', 'dsh-storage-domain', { backend: 'json' }],
    ['persistence', 'dsh-session-persistence-jsonl', { root: join(input.logs, name + '-sessions'), compression: 'none' }],
    ['query', 'dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' }], ['loop', 'dsh-agent-loop'],
  ].map(([id, name, config]) => ({ id, name: import.meta.resolve('@deepseek-ai/' + name), ...(config === undefined ? {} : { config }) }))
  const path = join(input.logs, name + '-host.json')
  await writeFile(path, JSON.stringify(entries, null, 2))
  return (await import('@deepseek-ai/dsh-app-boot')).boot('pin-public-read-formal-test', path)
}

/** The actual public JSONL read is augmented by an actual read-owned FD/flock solely in
 * this formal subprocess. Its close failure is a controlled public resource boundary,
 * not a claim that official JSONL normally holds that extra FD or that an OS close failed. */
async function retire() {
  const ctx = await host('first'), handle = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId) })
  await ctx.sessions.flush(handle.agent.session)
  const initial = await ctx.sessionPersistence.open(handle.agent.id, 'read')
  let prefix
  try { prefix = await initial.read(0) } finally { await initial.close() }
  const guard = await tryAcquireTargetGuard(input.paths, false)
  assert.ok(guard)
  const identity = { agent: handle.agent, canonicalRoot: input.paths.canonicalRoot, persistenceIdentity: ctx.sessionPersistence.identity }
  const owner = installStorageOwner({ ...identity, guard })
  const binding = claimStorageBinding(owner, held => SessionStore.initialize({ guard: held, meterSignature: 'pin-meter' }, {
    rawEvents: prefix.events, routes: [{ provider: 'p', model: 'm', price: { fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.1, missPrice: 0.2, outputPrice: 0.3 }] } }],
  }))
  await binding.prepareResources()
  const A = new Error('Actual public read failed after its real IO'), B = undefinedClose ? undefined : new Error('Actual resource-bearing public read close failed')
  const notification = new Error('Actual source failure notification threw independently')
  const sourceFailures = [], sink = new ForegroundSourceSink(handle.agent, binding, cause => sourceFailures.push(cause))
  const intake = new SessionSourceIntake({ agent: handle.agent, binding, sink, persistence: ctx.sessionPersistence,
    entry: { rawEnd: handle.agent.session.seq, read: prefix, tail: [] },
    loadSummary: async () => { throw new Error('No summary is selected in this actual read fixture') },
    replacement: async () => { throw new Error('No replacement is admitted by this read fixture') },
    onFailure: cause => { sourceFailures.push(cause); if (input.mode.includes('-notify-')) throw notification } })
  const archive = input.mode.startsWith('archive-')
  if (archive) {
    // Real sealed raw setup, before the read-owned FD is installed. No summary/decision
    // counterpart or fabricated RawRef is needed to fetch an actual original archive range.
    const tag = createBlockStart(1, Buffer.alloc(32, 1).toString('base64url'))
    handle.agent.session.append('user/message', tag, { surfaceOp: 'append' })
    handle.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'actual archive original for pinned public read '.repeat(20) }] }), { surfaceOp: 'append' })
    const end = handle.agent.session.append('user/message', createBlockEnd(readBlockTag(tag)), { surfaceOp: 'append' })
    assert.equal(await ctx.sessions.flush(handle.agent.session), true)
    const source = await intake.capture({ provider: 'p', model: 'm' }, [])
    const meter = new ContextMeter(nativeArtifacts.meter)
    try {
      const operation = measureFixedOriginalHistory(assembleFixedOriginalHistoryInput(source), meter)
      const history = await operation; await operation.actual
      await binding.ordered.captureCurrent(() => binding.store.sealBlock({ blockNumber: 1, endEvent: end, history }))
    } finally { await meter.dispose() }
  }
  if (input.mode.startsWith('seed-')) {
    // A public fork cut includes an actual message. Use the real first management tag,
    // accepted through this same intake, before installing the read-owned FD fault.
    handle.agent.session.append('user/message', createBlockStart(1, Buffer.alloc(32, 2).toString('base64url')), { surfaceOp: 'append' })
    assert.equal(await ctx.sessions.flush(handle.agent.session), true)
  }
  const index = new SearchIndex(nativeArtifacts.search)
  ctx.effect(() => () => index.dispose())
  binding.publishRuntime(new SessionArchiveReader({ binding, intake, index }))
  assert.equal(binding.readable, true)
  const sourceIntake = input.mode.startsWith('ssi-')
  const originalSeed = input.mode.startsWith('seed-'), offlineSeed = input.mode.startsWith('seed-offline-')
  const sourceCut = handle.agent.session.seq
  const seedSource = originalSeed ? { canonicalRoot: input.paths.canonicalRoot, sessionId: handle.agent.id, rawEnd: rawCut(sourceCut),
    refs: await binding.ordered.captureCurrent(() => binding.store.readRawRefs({ fromSeq: rawSeq(0), toSeq: rawCut(sourceCut) })) } : undefined
  const firstManaged = sourceIntake ? (await binding.store.captureContext({ rawEnd: sourceCut, blockNumbers: [] })).firstManagedRawBoundary : undefined
  const counts = () => {
    const read = new DatabaseSync(input.paths.databasePath, { readOnly: true })
    try { return read.prepare('SELECT (SELECT COUNT(*) FROM activities) activities,(SELECT COUNT(*) FROM local_measurements) measurements').get() }
    finally { read.close() }
  }
  const initialCounts = counts()
  if (offlineSeed) {
    // End the real parent before the independent existing-only source guard is acquired.
    // No live Agent/Session or parent SQL business state is borrowed by the seed reader.
    assert.deepEqual(await binding.drain(), { release: 'released', errors: [] })
    await handle.dispose(); assert.deepEqual(await owner.closed, { release: 'released', errors: [] })
    assert.equal(ctx.agents.get(handle.agent.id), undefined); assert.equal(ctx.sessions.get(handle.agent.id), undefined)
  }
  let readCalls = 0, closeCalls = 0, dataClosed = false
  const openOriginal = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
  ctx.sessionPersistence.open = async (...parameters) => {
    const reader = await openOriginal(...parameters), originalRead = reader.read.bind(reader), originalClose = reader.close.bind(reader)
    const descriptor = await open(input.dataPath, 'r')
    await tryLockExclusive(descriptor.fd)
    let closing
    reader.read = async (...args) => {
      readCalls++; assert.equal(await descriptor.readFile('utf8'), 'real public read resource')
      const body = await originalRead(...args)
      if (input.mode.endsWith('sync-close-error')) await originalClose() // Only the inner delegate exits; our real read-owned FD remains.
      if (badRead) throw A
      return body
    }
    reader.close = () => {
      if (input.mode.endsWith('sync-close-error')) { closeCalls++; throw B }
      if (input.mode === 'reentrant-close-ok') void handle.dispose().catch(() => undefined)
      return closing ??= (async () => {
        closeCalls++; await originalClose()
        if (badClose) throw B
        await descriptor.close(); dataClosed = true
      })()
    }
    return reader
  }
  const pin = input.mode.startsWith('online-') || sourceIntake || archive || originalSeed ? undefined : binding.borrowInitializationSource()
  const sourceActual = originalSeed
    ? readOriginalForkSeed(ctx, offlineSeed ? null : binding, seedSource, new AbortController().signal)
    : archive
    ? intake.withArchiveSelection({ kind: 'fetch', number: 1, detail: 'raw' }, async ({ selection, rawPrefix }) => {
      assert.equal(selection.kind, 'fetch'); assert.equal(selection.block.blockNumber, 1)
      assert.equal(rawPrefix.length, sourceCut)
    }, new AbortController().signal)
    : sourceIntake
    ? input.mode.startsWith('ssi-application-')
      ? intake.readCallInputMaterial(firstManaged)
      : intake.capture({ provider: 'p', model: 'm' }, [])
    : pin === undefined
    ? collectOnlineReconstructionSource(binding, { mode: 'same-session', rawEnd: handle.agent.session.seq, initialRoutes: null })
    : pin.run(() => binding.ordered.captureCurrent(async () => {
    const reader = await ctx.sessionPersistence.open(handle.agent.id, 'read')
    let work
    try { return await reader.read(0) }
    catch (cause) { work = { cause }; throw cause }
    finally {
      const close = pin.closeReadHandle(reader)
      assert.equal(pin.closeReadHandle(reader), close)
      try { await close } catch (cause) {
        if (work !== undefined) throw new AggregateError([work.cause, cause], 'Public read and close failed', { cause: work.cause })
        throw cause
      }
    }
  }))
  let successorSdkCalls = 0
  // This is a real next SDK action, reachable only if the seed Promise actually fulfills.
  // An unproven close must reject even when the original rejection value is undefined.
  const actual = undefinedClose ? sourceActual.then(async value => {
    successorSdkCalls++
    const successor = await ctx.agents.create({ sessionId: SessionId(input.paths.sessionId + '-unexpected-successor') })
    await successor.dispose()
    return value
  }) : sourceActual
  let rejection, rejected = false
  try { await actual } catch (cause) { rejection = cause; rejected = true }
  finally { await pin?.release() }
  if (undefinedClose) { assert.equal(rejected, true); assert.equal(rejection, undefined); assert.equal(successorSdkCalls, 0) }
  if (badRead && badClose) { assert.equal(rejection.cause, A); assert.deepEqual(rejection.errors, [A, B]) }
  else if (badRead) assert.equal(rejection, A)
  else if (badClose) assert.equal(rejection, B)
  else assert.equal(rejection, undefined)
  assert.deepEqual(counts(), initialCounts) // A source-only first capture never creates a zero reading/activity.
  if (badClose) { assert.equal(binding.readable, false); assert.equal(owner.readRuntime(), undefined) }
  const drained = await binding.drain()
  assert.equal(drained.release, badClose && !offlineSeed ? 'unproven' : 'released')
  if (badClose && !offlineSeed) {
    assert.ok(drained.errors.includes(B))
    assert.throws(() => claimStorageBinding(owner, held => SessionStore.open({ guard: held, meterSignature: 'pin-meter' })), /occupied/)
  } else if ((sourceIntake || archive) && badRead) {
    assert.ok(drained.errors.includes(A)) // SSI source corruption stays diagnostic, not an unproven resource.
  } else assert.deepEqual(drained.errors, []) // Completed ordinary read failure is not retained history.
  if (input.mode.includes('-notify-')) {
    const includes = errors => errors.some(error => error === notification || error instanceof AggregateError && includes(error.errors))
    assert.ok(includes(drained.errors)) // N stays visible without replacing original A/B or changing resource proof.
  }
  assert.deepEqual(await binding.store.closed, { release: 'released', errors: [] })
  assert.deepEqual(sourceFailures, (sourceIntake || archive) && rejection !== undefined ? [rejection] : [])
  await handle.dispose()
  const final = await owner.closed
  assert.equal(final.release, badClose && !offlineSeed ? 'unproven' : 'released')
  assert.equal(findStorageOwner(identity), undefined)
  await ctx.fiber.dispose()
  const diagnostic = getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot })
  assert.equal(diagnostic.some(row => row.source === 'binding-drain'), badClose && !offlineSeed)
  assert.equal(diagnostic.some(row => row.source === 'owner-finalization'), badClose && !offlineSeed)
  if (offlineSeed) assert.equal(diagnostic.some(row => row.source === 'file-operation'), badClose)
  assert.equal(readCalls, 1); assert.equal(closeCalls, 1)
  process.send({ kind: 'retired', bindingRelease: drained.release, sqlRelease: 'released', ownerRelease: final.release,
    dshDisposal: 'returned', readCalls, closeCalls, dataClosed, originalErrors: true, diagnostic, initiallyPublished: true,
    withdrawn: !binding.readable, sourceReadOnly: true, sourceFailureCount: sourceFailures.length,
    ...(undefinedClose ? { rejectedUndefined: rejected && rejection === undefined, successorSdkCalls } : {}) })
}

try {
  await retire() // No local handle/FD/Owner/Binding/Error root escapes this function.
  await gcCommand.promise
  for (let index = 0; index < 8; index++) { globalThis.gc(); await setImmediate() }
  const ctx = await host('second')
  try {
    assert.deepEqual(ctx.agents.list(), [])
    const second = await import(pathToFileURL(join(input.secondModule, 'dist/storage/core/fault-retention.js')).href)
    assert.notEqual(second.getStorageFaultRetention, getStorageFaultRetention)
    process.send({ kind: 'collected', gcRounds: 8, secondHostEmpty: true,
      diagnostic: second.getStorageFaultRetention().read({ canonicalRoot: input.paths.canonicalRoot }) })
  } finally { await ctx.fiber.dispose() }
  await finish.promise
} catch (cause) {
  process.exitCode = 1; process.send({ kind: 'failed', message: cause instanceof Error ? cause.stack : String(cause) })
} finally {
  // No retry, explicit guard/data-fd release, clear, keepalive or forced process exit.
  process.disconnect()
}
