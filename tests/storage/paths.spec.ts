import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSessionId, materializeStorageRoot, readStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function directory() { const path = await mkdtemp(join(tmpdir(), 'shutter-paths-')); directories.push(path); return path }

describe('canonical storage paths', () => {
  it('rejects relative, NUL and malformed-Unicode roots before any filesystem effect', async () => {
    const parent = await directory()
    for (const path of ['', '.', 'relative/root', join(parent, '\ud800'), join(parent, 'bad\0root')]) {
      await expect(readStorageRoot(path)).rejects.toThrow(TypeError)
      await expect(materializeStorageRoot(path)).rejects.toThrow(TypeError)
    }
    expect(await readdir(parent)).toEqual([])
  })

  it('does not create anything for a missing read, and resolves aliases to one physical root', async () => {
    const parent = await directory(), absent = join(parent, 'absent')
    expect(await readStorageRoot(absent)).toBeUndefined()
    expect(await readdir(parent)).toEqual([])
    const root = await materializeStorageRoot(absent)
    const alias = join(parent, 'alias')
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await readStorageRoot(alias)).toBe(root)
    expect(await readdir(root)).toEqual([])
    const file = join(parent, 'file'); await writeFile(file, '')
    await expect(readStorageRoot(file)).rejects.toThrow('not a directory')
  })

  it('keeps identities and every business/journal role disjoint without Windows device names', async () => {
    const root = await materializeStorageRoot(await directory())
    const names = ['a', 'a-recovery', 'A', 'é', 'é', 'CON', 'nul', '..', '/', '汉😀']
    const all = names.flatMap(id => {
      const paths = sessionPaths(root, id)
      expect(Buffer.from(paths.encodedSessionId, 'hex').toString('utf8')).toBe(id)
      expect(paths.encodedSessionId).toMatch(/^[0-9a-f]+$/)
      const roles = [paths.databasePath, paths.recoveryPath, paths.guardPath]
      return roles.flatMap(path => [path, path + '-journal', path + '-wal', path + '-shm'])
    })
    expect(new Set(all.map(path => path.toLowerCase())).size).toBe(all.length)
    expect(await readdir(root)).toEqual([])
  })

  it('rejects empty and unpaired-surrogate identities rather than replacing them', () => {
    for (const id of ['', '\ud800', '\udc00', 'x\ud800y']) expect(() => encodeSessionId(id)).toThrow(TypeError)
    expect(encodeSessionId('😀')).toBe('f09f9880')
  })
})
