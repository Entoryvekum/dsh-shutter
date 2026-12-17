import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, inject } from 'vitest'

// Each isolated test file can reopen databases after a host exits. Never register a
// caller-supplied root for removal. Drop only this file's own tree after all teardowns.
export const fixtureDirectory = mkdtempSync(join(inject('regressionRoot'), 'suite-'))
afterAll(async () => {
  if (!inject('retainArtifacts')) await rm(fixtureDirectory, { recursive: true, force: true })
})
