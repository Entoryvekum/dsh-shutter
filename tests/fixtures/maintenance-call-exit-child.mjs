import { createServer } from 'vite'
import { LlmError } from '@deepseek-ai/dsh-llm'

// The formal fixture uses the existing Vite TS loader; actual SDK/Native/SQL and guard stay real.
const server = await createServer({ configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, appType: 'custom' })
const release = Promise.withResolvers()
process.on('message', message => { if (message?.kind === 'exit') release.resolve() })
let fixture, disposed = false
try {
  const mode = process.argv[2]
  if (mode === 'never-ready') {
    process.send({ kind: 'live-unready' })
    await release.promise
  } else if (mode === 'early-failed') {
    throw new Error('Injected acquisition failed before maintenance readiness')
  } else {
    const { maintenanceCallFixture } = await server.ssrLoadModule('/tests/maintenance-call-fixture.ts')
    fixture = await maintenanceCallFixture(process.argv[3])
    const model = new LlmError('actual public model failed', 'RATE_LIMIT', { status: 429 })
    const publicFailure = new Error('actual public iterator failed')
    const later = new Error('actual local settlement failed after the public stream')
    const actor = new AbortController()
    const stop = fixture.ctx.on('llm/stream', () => (async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'actual reasoning before failure' } }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: 'actual visible output before failure' } }
      yield { type: 'usage', usage: { inputTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 11 } }
      if (mode === 'public-next-error') throw publicFailure
      if (mode === 'cancelled') { actor.abort(new Error('actual task cancellation')); return }
      throw model
    })())
    if (mode === 'provider-commit') fixture.onCommitted(change => { if (change.kind === 'provider-measurement') throw later })
    if (mode === 'local-native') fixture.meter.countOutput = () => {
      const result = Promise.reject(later)
      void result.catch(() => {})
      return Object.defineProperty(result, 'actual', { value: Promise.resolve() })
    }
    const outcome = await fixture.scope((sender, controls) => sender.send({ route: { provider: 'startup-test', model: 'fixed' }, price: fixture.price,
      controls, baseCallStartActivityId: null, parts: [{ local: 'actual public maintenance input' }] }, actor.signal))
      .then(value => ({ value }), cause => ({ cause }))
    const reasons = new Set()
    function visit(cause) {
      if (reasons.has(cause)) return
      reasons.add(cause)
      if (cause instanceof AggregateError) for (const error of cause.errors) visit(error)
      if (cause instanceof Error && cause.cause !== undefined) visit(cause.cause)
    }
    if ('cause' in outcome) visit(outcome.cause)
    else if (outcome.value.outcome.kind !== 'complete') {
      visit(outcome.value.outcome.cause)
      for (const cause of outcome.value.outcome.secondary) visit(cause)
    }
    const facts = fixture.sql(db => ({ end: db.prepare('SELECT endKind,endPullObserved FROM maintenance_calls').get(),
      provider: db.prepare('SELECT uncachedInput,cacheRead,cacheWrite,output FROM provider_measurements').get(),
      prefix: db.prepare('SELECT COUNT(*) n FROM provider_prefixes').get().n,
      pending: db.prepare('SELECT calculator FROM pending_call_calculations ORDER BY calculator').all() }))
    const closure = await fixture.binding.drain()
    const { claimStorageBinding } = await import(new URL('../../dist/storage/core/owner.js', import.meta.url).href)
    const { SessionStore } = await import(new URL('../../dist/storage/session-store.js', import.meta.url).href)
    const next = claimStorageBinding(fixture.owner, guard => SessionStore.open({ guard, meterSignature: 'maintenance-actual' }))
    await next.prepareResources()
    const nextClosure = await next.drain()
    stop()
    await fixture.dispose(); disposed = true
    process.send({ kind: 'settled', paths: fixture.paths, mode, rejected: 'cause' in outcome,
      modelIdentity: reasons.has(model), publicIdentity: reasons.has(publicFailure), laterIdentity: reasons.has(later),
      returnedOutcome: 'value' in outcome ? outcome.value.outcome.kind : null,
      closure: { release: closure.release, errors: closure.errors.map(error => ({ name: error?.name, message: error?.message })) },
      nextRelease: nextClosure.release, ownerRelease: (await fixture.owner.closed).release, facts })
    await release.promise // Parent verifies guard takeover while this process is still alive.
  }
} catch (cause) {
  process.exitCode = 1
  process.send?.({ kind: 'failed', name: cause?.name, message: cause?.message, stack: cause?.stack })
} finally {
  try { if (fixture !== undefined && !disposed) await fixture.dispose() }
  finally { await server.close(); process.disconnect?.() }
}
