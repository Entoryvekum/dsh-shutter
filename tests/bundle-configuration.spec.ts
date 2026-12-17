import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { interpolate } from '@deepseek-ai/cordis-plugin-loader'
import { validateRuntimePrices } from '../src/runtime/runtime-prices.js'
import { readStorageRoot } from '../src/storage/core/paths.js'
import { lifecycleFixture } from './lifecycle-fixture.js'

/** The official YAML reader and Loader evaluator consume the repository's actual
 * shipped patch. The controlled host resolver supplies the default data namespace;
 * no current-host environment, installed dependency or production config is modified. */
describe('shipped bundle configuration', () => {
  it('loads the shipped patch through the official configuration boundary and activates the real plugin with unchanged original tier prices', async () => {
    const f = await lifecycleFixture('shipped-bundle', false)
    try {
      const patchPath = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
      const patches = loadOptionalPatches('shutter-bundle-test', patchPath)
      if (patches === undefined) throw new Error('The shipped bundle patch is missing')
      expect(patches).toHaveLength(1); expect(patches[0]!.insert).toHaveLength(1)
      const entry = patches[0]!.insert![0]!
      expect(entry).toMatchObject({ id: 'shutter', name: 'dsh-shutter' })
      expect(entry.config).not.toHaveProperty('storageRoot')
      const home = vi.fn((...parts: string[]) => join(f.directory, 'explicit-host-home', ...parts))
      f.ctx.set('dshHomePath', home)
      const configuration = interpolate(f.ctx, entry.config)
      expect(home).not.toHaveBeenCalled()
      expect(validateRuntimePrices(configuration.rolloverPrices)).toEqual({ models: { 'deepseek-flash': {
        fixedCost: 0, tiers: [{ tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 0.02, missPrice: 1, outputPrice: 4 }],
      } } })
      await mkdir(f.directory, { recursive: true })
      await writeFile(join(f.directory, 'shipped-configuration.json'), JSON.stringify(configuration, null, 2))
      const open = vi.spyOn(f.ctx.sessionPersistence, 'open')
      const module = await import(new URL('../dist/index.js', import.meta.url).href) as typeof import('../src/index.js')
      await f.ctx.plugin(module, configuration)
      expect(home).toHaveBeenCalledExactlyOnceWith('shutter')
      expect(f.ctx.get('shutter')).toBeDefined()
      expect(f.ctx.shutterUI.snapshot().publishedSessionIds).toEqual([])
      expect(open).not.toHaveBeenCalled(); expect(f.ctx.agents.list()).toEqual([])
      expect(f.adapter.requests).toEqual([])
      expect(await readStorageRoot(join(f.directory, 'explicit-host-home', 'shutter'))).toBeUndefined()
    } finally { vi.restoreAllMocks(); await f.dispose() }
  })
})
