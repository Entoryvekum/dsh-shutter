import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'

// Resource-boundary fault/gate isolation only; no production IO flag or alternate path exists.
if (isMainThread) {
  const control = { paths: undefined, mode: 'none', entered: Promise.withResolvers(), release: Promise.withResolvers(),
    error: new Error('Injected real file operation failure'), cleanupError: new Error('Injected failed file cleanup'), events: [], mainFd: undefined, mainIdentity: undefined }
  Object.defineProperty(globalThis, '__shutterFormalFiles', { value: control })
  const actualOpen = fsp.open, actualRename = fsp.rename, actualUnlink = fsp.unlink, actualLstat = fsp.lstat
  let mainIdentityReads = 0
  async function gate(event) { control.events.push(event); control.entered.resolve(); await control.release.promise }
  fsp.lstat = async function(path, ...args) {
    if (control.mode === 'observe-errors' && control.paths !== undefined) {
      const paths = [control.paths.databasePath, control.paths.recoveryPath]
        .flatMap(main => [main, `${main}-journal`, `${main}-wal`, `${main}-shm`])
      const index = paths.indexOf(path)
      if (index !== -1) {
        control.events.push(`lstat-failure-${index}`)
        throw index === 0 ? control.error : new Error(`Independent lstat failure ${index}`)
      }
    }
    const value = await actualLstat.call(this, path, ...args)
    if (path === control.paths?.databasePath && control.mode === 'unlink-before-gate') {
      mainIdentityReads++
      // Initial classification and post-inspection observation precede the final owned
      // product identity read. Suspend that actual read result before any unlink is issued.
      if (mainIdentityReads === 3) await gate('unlink-paused-at-final-identity')
    }
    return value
  }
  fsp.open = async function(path, ...args) {
    const handle = await actualOpen.call(this, path, ...args)
    if (path !== control.paths?.databasePath && path !== control.paths?.canonicalRoot) return handle
    const main = path === control.paths.databasePath, sync = handle.sync.bind(handle), close = handle.close.bind(handle)
    if (main) {
      const stat = await handle.stat({ bigint: true })
      control.mainFd = handle.fd; control.mainIdentity = { dev: String(stat.dev), ino: String(stat.ino) }
      // An independent real data-fd lock makes missing GC retention externally observable.
      if (control.mode.endsWith('close-error')) await tryLockExclusive(handle.fd)
    }
    handle.sync = async function() {
      control.events.push(main ? 'main-sync-enter' : 'directory-sync-enter')
      if (main && control.mode === 'sync-gate') await gate('sync-paused')
      if ((main && (control.mode === 'sync-error' || control.mode === 'sync-and-close-error')) || (!main && control.mode.endsWith('directory-error'))) throw control.error
      await sync(); control.events.push(main ? 'main-synced' : 'directory-synced')
    }
    handle.close = async function() {
      control.events.push(main ? 'main-close-enter' : 'directory-close-enter')
      if (main && control.mode.endsWith('close-error')) throw control.mode === 'sync-and-close-error' ? control.cleanupError : control.error
      await close(); control.events.push(main ? 'main-closed' : 'directory-closed')
    }
    return handle
  }
  fsp.rename = async function(from, to) {
    if (from !== control.paths?.databasePath || to !== control.paths?.recoveryPath) return actualRename.call(this, from, to)
    control.events.push('rename-enter')
    if (control.mode === 'rename-error') throw control.error
    await actualRename.call(this, from, to); control.events.push('renamed')
    if (control.mode === 'rename-gate') await gate('rename-paused-after-syscall')
  }
  fsp.unlink = async function(path) {
    if (path !== control.paths?.databasePath) return actualUnlink.call(this, path)
    control.events.push('unlink-enter')
    if (control.mode === 'unlink-error') throw control.error
    await actualUnlink.call(this, path); control.events.push('unlinked')
    if (control.mode === 'unlink-gate') await gate('unlink-paused-after-syscall')
  }
  syncBuiltinESMExports()
}
