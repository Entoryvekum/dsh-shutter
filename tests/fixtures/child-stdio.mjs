import { closeSync } from 'node:fs'

/** Close one inherited pipe before creating its JS stdio stream. This is a single
 * child-owned fault injection, not an idempotent close or a child-exit proof. */
export async function closeInheritedPipe(fd) {
  if (fd !== 0 && fd !== 1) throw new TypeError('A fixture can close only stdin or stdout')
  if (process.platform !== 'win32') {
    closeSync(fd)
    return
  }

  // libuv intentionally ignores fs.close on Windows stdio descriptors. Close the
  // original OS handle instead, before Node can create a duplicated stream handle.
  // Use the existing dependency only in these isolated fault-injection children.
  const { default: koffi } = await import('koffi')
  const kernel = koffi.load('kernel32.dll')
  const get = kernel.func('__stdcall', 'GetStdHandle', 'intptr', ['uint'])
  const close = kernel.func('__stdcall', 'CloseHandle', 'int', ['intptr'])
  const error = kernel.func('__stdcall', 'GetLastError', 'uint', [])
  const handle = get(0xfffffff6 - fd) // STD_INPUT_HANDLE (-10), STD_OUTPUT_HANDLE (-11).
  if (handle === 0 || handle === 0n || handle === -1 || handle === -1n)
    throw new Error(`GetStdHandle(${fd}) failed: ${error()}`)
  if (close(handle) === 0) throw new Error(`CloseHandle(stdio ${fd}) failed: ${error()}`)
}
