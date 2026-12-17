import { testSession } from '../test-session.js'
import { mkdtemp, rm, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createStartupTestContext } from '../startup-context.js'
import { materializeStorageRoot } from '../../src/storage/core/paths.js'
import { rawCut } from '../../src/storage/primitives.js'

const { collectOfflineReconstructionSource } = await import(new URL('../../dist/storage/reconstruction/offline-reconstruction-collector.js', import.meta.url).href) as typeof import('../../src/storage/reconstruction/offline-reconstruction-collector.js')

describe('independent offline persistence identity evidence', () => {
  it.each([{ mode: 'missing-root', reject: false }, { mode: 'missing-guard', reject: false }, { mode: 'missing-root', reject: true }] as const)
    ('checks successful old $mode stat identity while preserving its original rejection=$reject', async ({ mode, reject }) => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-offline-service-change-'))
    const host = await createStartupTestContext(false, { persistenceRoot: join(directory, 'original-persistence') })
    const delivered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let actual: Promise<unknown> | undefined
    try {
      const id = SessionId('independent-offline-service-change'), session = testSession(id), original = host.ctx.sessionPersistence
      const writer = await original.create(session.header)
      try { await writer.flush() } finally { await writer.close() }
      const stat = original.stat.bind(original), firstIdentity = original.identity, A = new Error('controlled public stat failure after actual stat')
      // Run the real public JSONL stat first. Only delivery of its result is held across
      // the real Loader replacement, leaving the caller's root scope active throughout.
      vi.spyOn(original, 'stat').mockImplementation(async (...args) => {
        const result = await stat(...args); delivered.resolve(); await release.promise
        if (reject) throw A // Public Promise error boundary, not an actual OS EACCES claim.
        return result
      })
      const storageRoot = join(directory, 'management')
      if (mode === 'missing-guard') await materializeStorageRoot(storageRoot)
      actual = collectOfflineReconstructionSource(host.ctx, { storageRoot, sessionId: id, meterSignature: 'independent-meter' },
        { mode: 'same-session', rawEnd: rawCut(0), initialRoutes: null })
      void actual.catch(() => undefined)
      await Promise.race([delivered.promise, actual.then(() => { throw new Error('Real stat gate was bypassed') })])
      const entry = [...host.ctx.loader.entries()].find(value => value.options.id === 'persistence')
      if (entry === undefined) throw new Error('Real persistence Loader entry is absent')
      await entry.update({ config: { root: join(directory, 'replacement-persistence'), compression: 'none' } })
      await host.ctx.loader.await()
      expect(host.ctx.get('sessionPersistence')?.identity).not.toBe(firstIdentity)
      expect(host.ctx.agents.list()).toEqual([])
      release.resolve()
      if (reject) await expect(actual).rejects.toBe(A)
      else await expect(actual).rejects.toThrow('persistence instance changed')
      if (mode === 'missing-root') await expect(lstat(storageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await readdir(storageRoot)).toEqual([])
    } finally {
      release.resolve(); await actual?.catch(() => undefined)
      vi.restoreAllMocks(); await host.dispose(); await rm(directory, { recursive: true, force: true })
    }
  })
})
