import { access, copyFile, readFile, stat, writeFile } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { lifecyclePrefix } from '../lifecycle-fixture.js'
import { maintenanceInput } from '../maintenance-public-fixture.js'
import { readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'
import { webHost, route } from './workspace-host.js'

it('only cleans confirmed permanent workspace deletions, preserving archives, busy sessions and reused IDs', async () => {
  const f = await webHost()
  try {
    const id = SessionId('managed-deletion')
    const workspace = await f.ctx.workspaceRegistry.create(f.directory)
    async function open() {
      const handle = await f.ctx.agents.create({
        sessionId: id,
        agentOptions: route,
        meta: { cwd: f.directory },
      })
      await workspace.attachSession(id)
      handle.agent.followup(maintenanceInput('Persist this independently.'))
      await handle.agent.whenIdle()
      await f.settleForeground(handle.agent)
      await lifecyclePrefix(f, handle.agent)
      return handle
    }
    const handle = await open()
    const paths = sessionPaths((await readStorageRoot(f.options.storageRoot!))!, id)
    const registry = f.ctx.workspaceRegistry
    const removed: string[] = []
    f.ctx.on('workspace/session-deleted', ({ sessionIds }) => {
      removed.push(...sessionIds)
    })
    try {
      await registry.archiveSession(id, { stopActivity: true })
      expect((await stat(paths.databasePath)).size).toBeGreaterThan(0)
      await registry.unarchiveSession(id)
      await expect(registry.deleteSession(id)).rejects.toMatchObject({
        name: 'SessionAlreadyOwnedError',
      })
      expect(removed).toEqual([])
      expect(await f.ctx.sessionPersistence.stat(id)).toBeDefined()
      handle.agent.followup(maintenanceInput('A failed delete must not stop the next request.'))
      await handle.agent.whenIdle()
      await f.settleForeground(handle.agent)
      expect(f.adapter.requests).toHaveLength(2)
    } finally {
      await handle.dispose()
    }
    await copyFile(paths.databasePath, paths.recoveryPath)
    const files = [paths.databasePath, paths.recoveryPath]
    for (const main of [...files]) {
      for (const suffix of ['-journal', '-wal', '-shm']) {
        await writeFile(main + suffix, 'residue')
        files.push(main + suffix)
      }
    }
    expect(await registry.deleteSession(id)).toEqual([id])
    expect(removed).toEqual([id])
    expect(await f.ctx.sessionPersistence.stat(id)).toBeUndefined()
    await vi.waitFor(
      async () => {
        for (const file of files)
          await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })
      },
      { timeout: 5000 },
    )
    expect((await stat(paths.guardPath)).size).toBe(0)
    await f.ctx.parallel('workspace/session-deleted', { sessionIds: [id] })
    const newHandle = await open()
    await newHandle.dispose()
    const fresh = await readFile(paths.databasePath)
    await f.ctx.parallel('workspace/session-deleted', { sessionIds: [id] })
    expect(await readFile(paths.databasePath)).toEqual(fresh)
    const resumed = await f.ctx.agents.resume({ resumeSessionId: id, agentOptions: route })
    try {
      expect(f.ctx.shutter.readAdmissionStatus(resumed.agent.session)?.kind).toBe('managed')
    } finally {
      await resumed.dispose()
    }
  } finally {
    await f.dispose()
  }
})
