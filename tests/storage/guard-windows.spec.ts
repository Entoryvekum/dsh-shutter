import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// These controlled FFI results test the calling protocol, not the Windows kernel on this Linux host.
const ffi = vi.hoisted(() => ({ load: vi.fn(), func: vi.fn(), create: vi.fn(), wait: vi.fn(), release: vi.fn(), close: vi.fn(), error: vi.fn() }))
vi.mock('koffi', () => ({ default: { load: ffi.load } }))
let serial = 0
function path() { return `C:\\Canonical\\root\\guard-${++serial}.create.lock` }
beforeEach(() => {
  vi.resetModules(); vi.resetAllMocks()
  ffi.create.mockReturnValue(91); ffi.wait.mockReturnValue(0); ffi.release.mockReturnValue(1); ffi.close.mockReturnValue(1); ffi.error.mockReturnValue(5)
  ffi.load.mockReturnValue({ func: ffi.func })
  const functions: Record<string, unknown> = { CreateMutexW: ffi.create, WaitForSingleObject: ffi.wait,
    ReleaseMutex: ffi.release, CloseHandle: ffi.close, GetLastError: ffi.error }
  ffi.func.mockImplementation((_callingConvention, name: string) => functions[name])
})

describe('Windows target guard narrow FFI contract (controlled kernel substitute)', () => {
  it('imports lazily and invokes only synchronous same-thread mutex functions with a global, stable name', async () => {
    const { tryAcquireWindowsMutex } = await import('../../src/storage/core/target-guard-windows.js')
    expect(ffi.load).not.toHaveBeenCalled()
    const target = path(), release = await tryAcquireWindowsMutex(target)
    const name = 'Global\\dsh-shutter-target-guard-' + createHash('sha256').update(target.toLowerCase()).digest('hex')
    expect(ffi.load).toHaveBeenCalledWith('kernel32.dll')
    expect(ffi.create).toHaveBeenCalledWith(null, 0, name)
    expect(ffi.wait).toHaveBeenCalledWith(91, 0)
    expect(ffi.func.mock.calls).toEqual([
      ['__stdcall', 'CreateMutexW', 'intptr', ['void*', 'int', 'str16']],
      ['__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']],
      ['__stdcall', 'ReleaseMutex', 'int', ['intptr']],
      ['__stdcall', 'CloseHandle', 'int', ['intptr']],
      ['__stdcall', 'GetLastError', 'uint', []],
    ])
    release()
    expect(ffi.release).toHaveBeenCalledWith(91); expect(ffi.close).toHaveBeenCalledWith(91)
    expect(ffi.release.mock.invocationCallOrder[0]).toBeLessThan(ffi.close.mock.invocationCallOrder[0]!)
  })

  it('rejects same-thread recursive acquisition across module reloads and case-equivalent canonical paths', async () => {
    const first = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    const release = await first.tryAcquireWindowsMutex(target)
    vi.resetModules()
    const second = await import('../../src/storage/core/target-guard-windows.js')
    await expect(second.tryAcquireWindowsMutex(target.toLowerCase())).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
    expect(ffi.create).toHaveBeenCalledTimes(1)
    release()
    const next = await second.tryAcquireWindowsMutex(target.toLowerCase()); next()
    expect(ffi.create.mock.calls[0]![2]).toBe(ffi.create.mock.calls[1]![2])
  })

  it('reserves its same-realm claim synchronously before asynchronous FFI loading can yield', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    const pending = module.tryAcquireWindowsMutex(target)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
    const release = await pending; release()
    expect(ffi.create).toHaveBeenCalledTimes(1)
  })

  it('uses distinct kernel names for distinct session paths', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js')
    const first = await module.tryAcquireWindowsMutex(path()), second = await module.tryAcquireWindowsMutex(path())
    expect(ffi.create.mock.calls[0]![2]).not.toBe(ffi.create.mock.calls[1]![2])
    first(); second()
  })

  it('maps only a zero-wait timeout to busy and closes its unsuccessful handle', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    ffi.wait.mockReturnValue(258)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
    expect(ffi.close).toHaveBeenCalledTimes(1); expect(ffi.release).not.toHaveBeenCalled()
    ffi.wait.mockReturnValue(0)
    const next = await module.tryAcquireWindowsMutex(target); next()
  })

  it('accepts WAIT_ABANDONED as acquired ownership and still requires ordinary release', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js')
    ffi.wait.mockReturnValue(0x80)
    const release = await module.tryAcquireWindowsMutex(path())
    expect(ffi.close).not.toHaveBeenCalled(); expect(ffi.release).not.toHaveBeenCalled()
    release()
    expect(ffi.release).toHaveBeenCalledTimes(1); expect(ffi.close).toHaveBeenCalledTimes(1)
  })

  it('propagates a real CreateMutex or WAIT_FAILED error instead of manufacturing contention', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    ffi.create.mockReturnValueOnce(0)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ syscall: 'CreateMutexW', win32Code: 5 })
    expect(ffi.close).not.toHaveBeenCalled()
    ffi.wait.mockReturnValueOnce(0xffffffff)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ syscall: 'WaitForSingleObject', win32Code: 5 })
    expect(ffi.close).toHaveBeenCalledTimes(1)
    const release = await module.tryAcquireWindowsMutex(target); release()
  })

  it('records each release failure before subsequent API calls can overwrite GetLastError, and retains an unproven claim', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    const release = await module.tryAcquireWindowsMutex(target)
    ffi.release.mockReturnValue(0); ffi.close.mockReturnValue(0); ffi.error.mockReturnValueOnce(288).mockReturnValueOnce(6)
    let failure: unknown
    try { release() } catch (cause: unknown) { failure = cause }
    expect(failure).toBeInstanceOf(AggregateError)
    expect(failure).toMatchObject({ release: 'unproven', errors: [
      { syscall: 'ReleaseMutex', win32Code: 288 }, { syscall: 'CloseHandle', win32Code: 6 },
    ] })
    expect(ffi.close).toHaveBeenCalledTimes(1)
    expect(ffi.error).toHaveBeenCalledTimes(2)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
    expect(ffi.create).toHaveBeenCalledTimes(1)
  })

  it('retains failed acquisition cleanup responsibility rather than forgetting a possibly live handle', async () => {
    const module = await import('../../src/storage/core/target-guard-windows.js'), target = path()
    ffi.wait.mockReturnValue(258); ffi.close.mockReturnValue(0)
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ errors: [
      { code: 'ERR_SHUTTER_TARGET_BUSY' }, { syscall: 'CloseHandle', win32Code: 5 },
    ] })
    await expect(module.tryAcquireWindowsMutex(target)).rejects.toMatchObject({ code: 'ERR_SHUTTER_TARGET_BUSY' })
    expect(ffi.create).toHaveBeenCalledTimes(1)
  })
})
