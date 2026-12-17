import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { waitForExecution } from '../src/runtime/execution.js'
import { maintenancePublicFixture, maintenanceInput, pauseMaintenanceCommit, maintenanceFaultDatabase } from './maintenance-public-fixture.js'

describe('original actual SQL failure before old queued source rejection', () => {
  it('keeps the first fatal command cause visible when a canceled SDK step already queued its raw end', async () => {
    const f = await maintenancePublicFixture(), command = pauseMaintenanceCommit(f, 'complete-decision')
    const failures: unknown[] = [], trace: { message: string; stack?: string | undefined }[] = []
    let database: Awaited<ReturnType<typeof maintenanceFaultDatabase>> | undefined, installed = false, failure: { cause: unknown } | undefined
    const pending: Promise<unknown>[] = []
    // Public error observations retain diagnostics without interposing Runtime.fail.
    // The original core invariant remains the exact next-entry SQL B assertion below.
    const stopErrors = f.ctx.on('agent/error', ({ agent, error }) => {
      if (agent !== f.agent) return
      failures.push(error)
      trace.push(error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) })
    })
    try {
      await f.seed()
      f.ctx.shutter.requestRollover(f.agent.session)
      f.agent.followup(maintenanceInput('commit the actual command before the queued terminal source is released'))
      await waitForExecution(command.entered, AbortSignal.timeout(10_000))
      database = await maintenanceFaultDatabase(f)
      database.exec("CREATE TRIGGER runtime_first_failure BEFORE INSERT ON decisions BEGIN SELECT RAISE(ABORT,'original decision SQL B');END")
      installed = true
      f.agent.cancel({ kind: 'user' })
      const next = f.generate('ordinary next work must observe the original source failure'); pending.push(next)
      command.release(); await next
      expect(database.prepare('SELECT COUNT(*) n FROM decisions').get()!.n).toBe(0n)
      expect(database.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n).toBe(0n)
      expect(() => f.ctx.shutter.requestRollover(f.agent.session)).toThrow('original decision SQL B')
    } catch (cause: unknown) { failure = { cause }; throw cause
    } finally {
      const cleanup: unknown[] = []
      try { await command.close() } catch (cause: unknown) { cleanup.push(cause) }
      for (const result of await Promise.allSettled(pending)) if (result.status === 'rejected') cleanup.push(result.reason as unknown)
      if (database !== undefined) {
        try { if (installed) database.exec('DROP TRIGGER runtime_first_failure') } catch (cause: unknown) { cleanup.push(cause) }
        try { database.close() } catch (cause: unknown) { cleanup.push(cause) }
      }
      try { await f.dispose() } catch (cause: unknown) { cleanup.push(cause) }
      stopErrors()
      try { await writeFile(join(f.root, 'first-fault-observations.json'), JSON.stringify({ node: process.version, count: failures.length, trace }, null, 2) + '\n') } catch (cause: unknown) { cleanup.push(cause) }
      if (cleanup.length !== 0) {
        const errors = [...new Set([...(failure === undefined ? [] : [failure.cause]), ...cleanup])]
        if (errors.length === 1) throw errors[0]
        throw new AggregateError(errors, 'First-fault observation and actual cleanup failed', { cause: failure === undefined ? errors[0] : failure.cause })
      }
    }
  })
})
