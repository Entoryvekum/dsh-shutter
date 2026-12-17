import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    regressionRoot: string
    retainArtifacts: boolean
  }
}

/** The coordinator owns only its unique directory. It outlives all workers, including a
 * failed collection or a worker lost before afterAll. Explicit experiments keep their run. */
export async function setup(project: TestProject) {
  const retain = process.env.SHUTTER_KEEP_TEST_ARTIFACTS === '1'
  const parent = retain ? fileURLToPath(new URL('../data/log/', import.meta.url)) : tmpdir()
  if (retain) await mkdir(parent, { recursive: true })
  // Workers receive canonical database paths. TEMP may contain a Windows 8.3
  // alias or a symlink, so give every observer the same spelling from the start.
  const root = await mkdtemp(join(await realpath(parent), 'shutter-run-'))
  project.provide('regressionRoot', root)
  project.provide('retainArtifacts', retain)
  if (retain) console.info('Shutter test artifacts', root)
  return async () => {
    if (!retain) await rm(root, { recursive: true, force: true })
  }
}
