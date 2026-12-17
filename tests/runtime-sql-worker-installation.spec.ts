import { fixtureDirectory } from './fixture-directory.js'
import { fork } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { SessionPaths } from '../src/storage/core/store-types.js'
import { waitForExecution } from '../src/runtime/execution.js'
import { ownConstructionChild } from './storage/fixtures/construction-process-ownership.js'

const { tryAcquireTargetGuard } = await import(new URL('../dist/storage/core/target-guard.js', import.meta.url).href) as
  typeof import('../src/storage/core/target-guard.js')

it('preserves observer A and real close-send B without treating termination as native release', async () => {
  const logs = join(fixtureDirectory, 'observer-close-failure')
  await mkdir(logs, { recursive: true })
  const directory = await mkdtemp(join(logs, 'child-'))
  const child = fork(fileURLToPath(new URL('./fixtures/runtime-sql-install-failure-child.mjs', import.meta.url)), [join(directory, 'storage')], {
    execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const wire = ownConstructionChild(child, createWriteStream(join(directory, 'stdout.log')),
    createWriteStream(join(directory, 'stderr.log')))
  let primary: { cause: unknown } | undefined
  try {
    const retained: { kind: string; paths: SessionPaths; originalA: boolean; aggregateA: boolean; aggregateB: boolean;
      acknowledged: boolean; workerExit: number; unproven: boolean } =
      await waitForExecution(wire.next(), AbortSignal.timeout(20_000))
    expect(retained).toMatchObject({ kind: 'retained', originalA: true, aggregateA: true, aggregateB: true,
      acknowledged: false, workerExit: expect.any(Number), unproven: true })
    await expect(tryAcquireTargetGuard(retained.paths, true)).rejects.toMatchObject({ name: 'TargetGuardBusyError' })
    const closed = await wire.close() // Existing harness sends finish, joins exit/close and both EOFs.
    expect(closed.actual).toEqual({ code: 0, signal: null })
    expect(closed.exit).toEqual({ code: 0, signal: null })
    expect(closed.errors).toEqual([])
    const successor = await tryAcquireTargetGuard(retained.paths, true)
    if (successor === undefined) throw new Error('Actual child exit lost the stable fixture guard')
    await successor.release()
  } catch (cause: unknown) { primary = { cause }; throw cause } finally {
    // Only a failed readiness/cleanup can force the harness to retire. Forced shutdown
    // remains a failed test and is never counted as natural child/SQL resource release.
    let forced = false
    const watchdog = setTimeout(() => { forced = true; child.kill('SIGKILL') }, 10_000)
    watchdog.unref()
    try {
      const closed = await wire.close()
      await writeFile(join(directory, 'actual.json'), JSON.stringify({ node: process.version,
        messages: wire.messages, closed, forced }, null, 2))
      if (forced || closed.actual.code !== 0 || closed.errors.length !== 0) {
        throw new AggregateError([...(primary === undefined ? [] : [primary.cause]), ...closed.errors],
          'Isolated observer-fault child did not finish naturally', { cause: primary?.cause })
      }
    } finally { clearTimeout(watchdog) }
  }
})
