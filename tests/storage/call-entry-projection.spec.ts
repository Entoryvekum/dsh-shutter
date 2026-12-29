import { backup, DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import { acceptLocalCallEntry, acceptProviderCallEntry, projectCallEntry } from '../../src/storage/accounting/call-entries.js'
import { readCallAccountingSource } from '../../src/storage/accounting/call-accounting-source.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { acceptRaw } from '../../src/storage/core/raw.js'
import { activityId } from '../../src/storage/primitives.js'
import type { ActivityId } from '../../src/storage/primitives.js'
import { accountingFixture } from './accounting-fixture.js'

const tables = ['activities', 'sqlite_sequence', 'local_measurements', 'provider_measurements', 'local_prefixes', 'provider_prefixes',
  'pending_call_calculations', 'call_accounting_counts', 'quality_usage_totals'] as const
function state(db: DatabaseSync) { return tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()) }

/** Clone the actual pre-entry database, then install only the immutable accepted entry and its
 * original activity ID. Existing fixture ends isolate accounting from the separate Finish/IO
 * protocol; the target here is a real file database with FK checks continuously enabled. */
async function fixture(mode: 'linked' | 'unassociated' | 'late-period' = 'linked') {
  const f = accountingFixture()
  const source = mode === 'unassociated' ? (() => {
    const header = f.session.append('request/header', { reason: 'initial', header: { config: { provider: 'p', model: 'm' } } }); f.ordinary(header)
    const stream = new AssistantStreamAccumulator(); stream.push({ time: 1, chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 7 } } })
    const event = f.session.append('assistant/attempt', { turn: 1, step: 1, stream: [...stream.snapshot()] })
    return readCallAccountingSource(f.db, acceptRaw(f.db, { kind: 'unassociated-settlement', event, requestHeader: header }).acceptance.raw.activityId)
  })() : f.finish(f.fore())
  if (mode === 'late-period') { f.installAfter(); f.fore(f.rule(0.5)) }
  const directory = await mkdtemp(join(tmpdir(), 'shutter-entry-project-')), file = join(directory, 'target.sqlite')
  await backup(f.db, file)
  const target = new DatabaseSync(file, { readBigInts: true, enableForeignKeyConstraints: true })
  function install(id: ActivityId, override: { readonly tierOrdinal: null } | null = null) {
    const actual = f.db.prepare('SELECT kind,resultOfActivityId FROM activities WHERE activityId=?').get(id)!
    target.prepare('INSERT INTO activities VALUES (?,?,?)').run(id, actual.kind!, actual.resultOfActivityId!)
    const table = actual.kind === 'local-measurement' ? 'local_measurements' : 'provider_measurements'
    const row: Record<string, SQLOutputValue> = { ...f.db.prepare(`SELECT * FROM ${table} WHERE activityId=?`).get(id)!, ...override }
    // table_info excludes generated columns. Recompute them from the copied source.
    const keys = target.prepare(`PRAGMA table_info(${table})`).all().map(column => String(column.name))
    target.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(key => row[key]!))
  }
  return { ...f, source, target, install, async close() { f.db.close(); target.close(); await rm(directory, { recursive: true, force: true }) } }
}

describe('same-source call entry derived projection', () => {
  it.each(['local', 'local-partial', 'provider', 'provider-partial', 'provider-zero'] as const)('projects %s facts with unchanged IDs and the same independent prefix/completeness/quality effects', async mode => {
    const f = await fixture()
    try {
      const input = { dependsOnActivityId: f.source.endActivityId, inputTokens: 100, cacheRead: 0, cacheWrite: 100,
        reasoningTokens: mode === 'local-partial' ? null : 2, visibleOutputTokens: 3 }
      const quantities = mode === 'provider-partial' ? null : { uncachedInput: mode === 'provider-zero' ? 0 : 50, cacheRead: 0, cacheWrite: 0, output: mode === 'provider-zero' ? 0 : 7 }
      const accept = () => mode.startsWith('local') ? acceptLocalCallEntry(f.db, input)
        : acceptProviderCallEntry(f.db, { dependsOnActivityId: f.source.endActivityId, quantities })
      const accepted = accept().acceptance.measurementActivityId
      expect(() => projectCallEntry(f.target, accepted, f.source)).toThrow('actual source transaction')
      transaction(f.target, true, () => {
        f.install(accepted)
        const before = f.target.prepare('SELECT seq FROM sqlite_sequence WHERE name=\'activities\'').get()!.seq
        projectCallEntry(f.target, accepted, readCallAccountingSource(f.target, f.source.endActivityId))
        expect(f.target.prepare('SELECT seq FROM sqlite_sequence WHERE name=\'activities\'').get()!.seq).toBe(before)
      })
      expect(state(f.target)).toEqual(state(f.db))
      const saved = state(f.target)
      expect(() => transaction(f.target, true, () => projectCallEntry(f.target, accepted, readCallAccountingSource(f.target, f.source.endActivityId)))).toThrow()
      expect(state(f.target)).toEqual(saved)
      expect(accept().changed).toBe(false)
      expect(state(f.target)).toEqual(state(f.db))
      expect(f.target.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { await f.close() }
  })

  it('rejects an inconsistent end identity without settling either calculator and rolls its installation back', async () => {
    const f = await fixture()
    try {
      const accepted = acceptProviderCallEntry(f.db, { dependsOnActivityId: f.source.endActivityId, quantities: null }).acceptance.measurementActivityId
      const before = state(f.target)
      expect(() => transaction(f.target, true, () => { f.install(accepted); projectCallEntry(f.target, accepted, { ...f.source, endActivityId: activityId(accepted) }) })).toThrow('measurement identity')
      expect(state(f.target)).toEqual(before)
      expect(() => transaction(f.target, true, () => projectCallEntry(f.target, accepted, f.source))).toThrow('measurement identity')
      expect(state(f.target)).toEqual(before)
    } finally { await f.close() }
  })

  it('rolls a failing prefix and all parent installation back before retrying with the same retained ID', async () => {
    const f = await fixture()
    try {
      const accepted = acceptLocalCallEntry(f.db, { dependsOnActivityId: f.source.endActivityId, inputTokens: 100,
        cacheRead: 0, cacheWrite: 100, reasoningTokens: 2, visibleOutputTokens: 3 }).acceptance.measurementActivityId
      const before = state(f.target), prepare = f.target.prepare.bind(f.target), failure = new Error('projected prefix IO boundary failed')
      const spy = vi.spyOn(f.target, 'prepare').mockImplementation(sql => {
        const statement = prepare(sql)
        if (sql.startsWith('INSERT INTO local_prefixes')) vi.spyOn(statement, 'run').mockImplementation(() => { throw failure })
        return statement
      })
      expect(() => transaction(f.target, true, () => { f.install(accepted); projectCallEntry(f.target, accepted, readCallAccountingSource(f.target, f.source.endActivityId)) })).toThrow(failure)
      spy.mockRestore(); expect(state(f.target)).toEqual(before)
      transaction(f.target, true, () => { f.install(accepted); projectCallEntry(f.target, accepted, readCallAccountingSource(f.target, f.source.endActivityId)) })
      expect(state(f.target)).toEqual(state(f.db))
    } finally { vi.restoreAllMocks(); await f.close() }
  })

  it('rejects a retained entry whose promised absolute quantities/price no longer match its own source', async () => {
    const f = await fixture()
    try {
      const accepted = acceptProviderCallEntry(f.db, { dependsOnActivityId: f.source.endActivityId,
        quantities: { uncachedInput: 50, cacheRead: 0, cacheWrite: 0, output: 7 } }).acceptance.measurementActivityId
      const before = state(f.target)
      expect(() => transaction(f.target, true, () => {
        // Install damage at the target boundary; normal immutable-row UPDATE is forbidden.
        f.install(accepted, { tierOrdinal: null })
        projectCallEntry(f.target, accepted, readCallAccountingSource(f.target, f.source.endActivityId))
      })).toThrow('whole-input tier')
      expect(state(f.target)).toEqual(before)
    } finally { await f.close() }
  })

  it.each(['unassociated', 'late-period'] as const)('preserves %s provider original-price and quality-period semantics when projecting retained facts', async mode => {
    const f = await fixture(mode)
    try {
      const quality = f.db.prepare('SELECT * FROM quality_usage_totals ORDER BY routeId,priceActivityId,tierOrdinal').all()
      const id = acceptProviderCallEntry(f.db, { dependsOnActivityId: f.source.endActivityId,
        quantities: { uncachedInput: 50, cacheRead: 0, cacheWrite: 0, output: 7 } }).acceptance.measurementActivityId
      transaction(f.target, true, () => {
        // The source backup already includes the unassociated settlement's provider fact.
        if (mode === 'late-period') f.install(id)
        projectCallEntry(f.target, id, readCallAccountingSource(f.target, f.source.endActivityId))
      })
      expect(state(f.target)).toEqual(state(f.db))
      expect(f.db.prepare('SELECT * FROM quality_usage_totals ORDER BY routeId,priceActivityId,tierOrdinal').all()).toEqual(quality)
      if (mode === 'unassociated') {
        expect(f.target.prepare('SELECT priceActivityId,tierOrdinal FROM provider_measurements WHERE activityId=?').get(id)).toEqual({ priceActivityId: null, tierOrdinal: null })
        expect(f.target.prepare('SELECT 1 FROM provider_prefixes').get()).toBeUndefined()
        expect(f.target.prepare('SELECT 1 FROM pending_call_calculations').get()).toBeUndefined()
      } else expect(f.target.prepare('SELECT priceActivityId FROM provider_measurements WHERE activityId=?').get(id)!.priceActivityId).toBe(BigInt(f.source.originalPrice!.activityId))
    } finally { await f.close() }
  })
})
