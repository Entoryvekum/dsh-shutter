import { describe, expect, it } from 'vitest'
import { createProject, type QualityInput } from '../scripts/quality/project.mjs'
import {
  checkProductionReachability,
  reachabilityCandidates,
} from '../scripts/quality/reachability.mjs'

const root = '/reachability-fixtures'
const source = (path: string, text: string): QualityInput => ({ path, text, area: 'source' })
const test = (path: string, text: string): QualityInput => ({ path, text, area: 'test' })
const project = (files: readonly QualityInput[]) => createProject(files, root)

describe('production reachability audit', () => {
  it('follows package, browser-client, re-export, dynamic import, require, and Worker entries', () => {
    const found = reachabilityCandidates(
      project([
        source(
          'src/index.ts',
          `
        export { server } from './server.js'
        export const load = () => import('./lazy.js')
        export const worker = () => new Worker(new URL('./worker.js', import.meta.url))
        export const required = require('./required.cjs')
      `,
        ),
        source('src/ui/client.ts', "export const mount = () => import('./panel.js')"),
        source('src/server.ts', 'export const server = true'),
        source('src/lazy.ts', 'const lazy = true; void lazy'),
        source('src/worker.ts', 'const worker = true; void worker'),
        source('src/required.cts', 'const required = true; void required'),
        source('src/ui/panel.ts', 'const panel = true; void panel'),
      ]),
      root,
    )

    expect(found).toEqual([])
  })

  it('reports executable disconnected modules but ignores declaration-only modules', () => {
    const found = reachabilityCandidates(
      project([
        source('src/index.ts', 'export const ready = true'),
        source('src/types.ts', 'export interface Shape { readonly value: string }'),
        source('src/stranded.ts', 'export const stranded = true'),
      ]),
      root,
    )

    expect(found.map((item) => item.id)).toEqual(['module:src/stranded.ts'])
  })

  it('reports source exports with no production consumer even when tests import them', () => {
    const found = reachabilityCandidates(
      project([
        source('src/index.ts', "import { used } from './helpers.js'; used()"),
        source('src/helpers.ts', 'export function used() {}\nexport function testOnly() {}'),
        test('tests/helpers.spec.ts', "import { testOnly } from '../src/helpers.js'; testOnly()"),
      ]),
      root,
    )

    expect(found.map((item) => item.id)).toEqual(['export:src/helpers.ts#testOnly'])
  })

  it('pairs declared Shutter events only when production has both a publisher and subscriber', () => {
    const found = reachabilityCandidates(
      project([
        source(
          'src/events.d.ts',
          `
        declare module '@deepseek-ai/cordis' {
          interface Events {
            'shutter/paired': () => void
            'shutter/orphaned': () => void
          }
        }
      `,
        ),
        source(
          'src/index.ts',
          `
        declare const ctx: { emit(name: string): void; on(name: string, listener: () => void): void }
        ctx.emit('shutter/paired')
        ctx.on('shutter/paired', () => {})
        ctx.emit('shutter/orphaned')
      `,
        ),
      ]),
      root,
    )

    expect(found.filter((item) => item.id.includes('shutter/paired'))).toEqual([])
    expect(
      found.some((item) => item.id === 'event:shutter/orphaned:unpaired-production-event'),
    ).toBe(true)
    expect(found.some((item) => item.id.startsWith('event:shutter/orphaned:unpaired-use:'))).toBe(
      true,
    )
  })

  it('requires exact reviewed fingerprints and reports stale baseline entries', () => {
    const files = [
      source('src/index.ts', 'export const ready = true'),
      source('src/stranded.ts', 'export const stranded = true'),
    ]
    const candidates = reachabilityCandidates(project(files), root)
    const candidate = candidates.find((item) => item.id === 'module:src/stranded.ts')!
    const baseline = [
      { id: candidate.id, fingerprint: candidate.fingerprint, file: 'src/stranded.ts' },
    ]

    expect(checkProductionReachability(project(files), baseline, root)).toEqual([])
    expect(
      checkProductionReachability(
        project([files[0]!, source('src/stranded.ts', 'export const changed = true')]),
        baseline,
        root,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'production-reachability',
          message: expect.stringContaining('reviewed baseline fingerprint changed'),
        }),
      ]),
    )
    expect(checkProductionReachability(project([files[0]!]), baseline, root)).toEqual([
      expect.objectContaining({
        rule: 'production-reachability-baseline',
        dependency: 'module:src/stranded.ts',
      }),
    ])
  })
})
