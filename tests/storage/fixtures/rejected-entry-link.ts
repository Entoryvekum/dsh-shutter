import { symlink } from 'node:fs/promises'

/** Real hostile entry for lstat-first rejection, not a mock or a valid database alias.
 * NTFS junctions need no file-symlink privilege and preserve missing/file/directory targets.
 * Creation is exclusive (EEXIST on repetition); the caller owns fixture removal. */
export function linkRejectedEntry(target: string, path: string): Promise<void> {
  return symlink(target, path, process.platform === 'win32' ? 'junction' : 'file')
}
