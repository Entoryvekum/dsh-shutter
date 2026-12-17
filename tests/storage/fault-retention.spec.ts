import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { getStorageFaultRetention } from '../../src/storage/core/fault-retention.js'
import { materializeStorageRoot, sessionPaths } from '../../src/storage/core/paths.js'

async function target(id: string) {
  const directory = await mkdtemp(join(tmpdir(), 'shutter-fault-contract-'))
  return { directory, paths: sessionPaths(await materializeStorageRoot(directory), id) }
}

describe('process fault retention contract', () => {
  it('reuses one frozen anchor across actual source and built module instances', async () => {
    const built = await import(new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href) as typeof import('../../src/storage/core/fault-retention.js')
    const anchor = getStorageFaultRetention()
    expect(built.getStorageFaultRetention()).toBe(anchor)
    expect(Reflect.ownKeys(anchor).sort()).toEqual(['contract', 'read', 'retain'])
    expect(Object.isFrozen(anchor)).toBe(true)
    const descriptor = Object.getOwnPropertyDescriptor(process, Symbol.for('dsh-shutter.storage-fault-retention'))!
    expect(descriptor).toMatchObject({ value: anchor, writable: false, configurable: false, enumerable: false })
  })

  it.each([1, 2, 3])('rejects old diagnostic contract %s at the same locator without touching its callbacks', async revision => {
    const moduleUrl = new URL('../../dist/storage/core/fault-retention.js', import.meta.url).href
    const program = `
      import assert from 'node:assert/strict'
      const key = Symbol.for('dsh-shutter.storage-fault-retention')
      const old = Object.freeze({ contract: Symbol.for('dsh-shutter.storage-fault-retention.contract.${revision}'),
        retain() { throw new Error('old retain must not run') }, read() { throw new Error('old read must not run') } })
      Object.defineProperty(process, key, { value: old, writable: false, configurable: false, enumerable: false })
      const { getStorageFaultRetention } = await import(${JSON.stringify(moduleUrl)})
      assert.throws(getStorageFaultRetention, /contract mismatch/)
      assert.equal(process[key], old)
    `
    await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', program])
  })

  it('keys retention by the exact responsibility and preserves immutable capability-free diagnostics', async () => {
    const f = await target('same-target-distinct-responsibilities')
    try {
      const anchor = getStorageFaultRetention(), identity = {}, release = vi.fn(), resource = { release }
      const cause = new Error('original inner cause'), error = new AggregateError([cause], 'outer cleanup', { cause })
      const getter = vi.fn(() => { throw new Error('diagnostics must not call this') })
      Object.defineProperty(error, 'resources', { get: getter })
      const input = { identity, paths: f.paths, source: 'guard-acquisition' as const, outcome: 'rejected' as const,
        resources: [resource], errors: [error] }
      anchor.retain(input)
      anchor.retain({ ...input, resources: [resource], errors: [error] })
      expect(anchor.read({ canonicalRoot: f.paths.canonicalRoot })).toHaveLength(1)
      anchor.retain({ ...input, identity: {} })
      const diagnostics = anchor.read({ canonicalRoot: f.paths.canonicalRoot })
      expect(diagnostics).toHaveLength(2)
      expect(Object.isFrozen(diagnostics)).toBe(true)
      expect(Object.isFrozen(diagnostics[0])).toBe(true)
      expect(Object.isFrozen(diagnostics[0]!.paths)).toBe(true)
      expect(diagnostics[0]!.errors).toEqual([expect.objectContaining({ kind: 'error', message: 'outer cleanup',
        cause: expect.objectContaining({ kind: 'error', message: 'original inner cause' }),
        errors: [expect.objectContaining({ kind: 'error', message: 'original inner cause' })] })])
      expect(JSON.stringify(diagnostics)).not.toContain('release')
      expect(Reflect.ownKeys(diagnostics[0]!).sort()).toEqual(['errors', 'outcome', 'paths', 'source'])
      expect(getter).not.toHaveBeenCalled()
      expect(release).not.toHaveBeenCalled()
      expect(error.cause).toBe(cause)
      expect(error.errors[0]).toBe(cause)
      expect(() => anchor.retain({ ...input, source: 'guard-release' })).toThrow('Conflicting')
      expect(() => anchor.retain({ ...input, errors: [new Error('replacement cause')] })).toThrow('Conflicting')
    } finally { await rm(f.directory, { recursive: true, force: true }) }
  })

  it('fixes the first diagnostic while keeping caller Errors mutable and exact-ref repeats idempotent', async () => {
    const f = await target('first-diagnostic-is-fixed')
    try {
      const anchor = getStorageFaultRetention(), cause = new Error('first cause'), member = new Error('first aggregate member')
      const error = new AggregateError([member], 'first message', { cause })
      const input = { identity: {}, paths: f.paths, source: 'guard-release' as const, outcome: 'rejected' as const,
        resources: [{}], errors: [error] }
      anchor.retain(input)
      const [first] = anchor.read({ canonicalRoot: f.paths.canonicalRoot })
      error.message = 'edited message'
      cause.message = 'edited cause'
      member.message = 'edited aggregate member'
      error.cause = new Error('replaced cause')
      error.errors.splice(0, 1, new Error('replaced aggregate member'))
      anchor.retain({ ...input, resources: [...input.resources], errors: [error] })
      const [again] = anchor.read({ canonicalRoot: f.paths.canonicalRoot })
      expect(again).toBe(first)
      expect(again!.errors).toEqual([expect.objectContaining({ message: 'first message',
        cause: expect.objectContaining({ message: 'first cause' }),
        errors: [expect.objectContaining({ message: 'first aggregate member' })] })])
      expect(error.message).toBe('edited message')
      expect(error.cause).not.toBe(cause)
      expect(error.errors[0]).not.toBe(member)
      expect(Object.isFrozen(error)).toBe(false)
      expect(Object.isFrozen(cause)).toBe(false)
      expect(Object.isFrozen(member)).toBe(false)
    } finally { await rm(f.directory, { recursive: true, force: true }) }
  })

  it('does not turn arbitrary thrown capabilities or cycles into public resource access', async () => {
    const f = await target('opaque-and-circular')
    try {
      const resource = { close() {}, release() {} }, cycle = new Error('cyclic cause')
      Object.defineProperty(cycle, 'cause', { value: cycle })
      const anchor = getStorageFaultRetention()
      anchor.retain({ identity: {}, paths: f.paths, source: 'owner-finalization', outcome: 'unproven',
        resources: [resource], errors: [resource, cycle, undefined, 'raw external failure'] })
      const [diagnostic] = anchor.read({ canonicalRoot: f.paths.canonicalRoot })
      expect(diagnostic!.errors).toEqual([{ kind: 'opaque' }, expect.objectContaining({ kind: 'error', message: 'cyclic cause',
        cause: { kind: 'circular' } }), { kind: 'value', value: 'undefined' }, { kind: 'value', value: 'raw external failure' }])
      expect(JSON.stringify(diagnostic)).not.toContain('release')
      expect(Object.isFrozen(diagnostic!.errors[1]!.cause)).toBe(true)
    } finally { await rm(f.directory, { recursive: true, force: true }) }
  })

  it('retains a pathless public-read obligation only for its exact agent/backend', () => {
    const anchor = getStorageFaultRetention(), sessionId = 'read-' + randomUUID(), agent = {}, persistenceIdentity = Symbol('backend')
    const B = new Error('public close B'), handle = { close() {} }
    const fault = { identity: handle, source: 'session-read' as const, outcome: 'unproven' as const, sessionId, agent,
      persistenceIdentity, resources: [handle], errors: [B] }
    anchor.retain(fault); anchor.retain(fault)
    const exact = anchor.read({ source: 'session-read', sessionId, agent, persistenceIdentity })
    expect(exact).toEqual([{ sessionId, source: 'session-read', outcome: 'unproven', errors: [expect.objectContaining({ message: 'public close B' })] }])
    expect(Reflect.ownKeys(exact[0]!).sort()).toEqual(['errors', 'outcome', 'sessionId', 'source'])
    expect(anchor.read({ source: 'session-read', sessionId, agent: {}, persistenceIdentity })).toEqual([])
    expect(anchor.read({ source: 'session-read', sessionId, agent, persistenceIdentity: Symbol('other') })).toEqual([])
    B.message = 'caller changed the close error'
    expect(anchor.read({ source: 'session-read', sessionId, agent, persistenceIdentity })).toEqual(exact)
    expect(() => anchor.retain({ ...fault, agent: {} })).toThrow('Conflicting')
  })

  it('rejects released outcomes and inconsistent identities without storing a healthy resource', async () => {
    const f = await target('invalid-fault-input')
    try {
      const anchor = getStorageFaultRetention(), input = { identity: {}, paths: f.paths, source: 'binding-drain' as const,
        outcome: 'unproven' as const, resources: [{}], errors: [] }
      expect(() => anchor.retain({ ...input, outcome: 'released' as never })).toThrow('Invalid')
      expect(() => anchor.retain({ ...input, resources: [] })).toThrow('Invalid')
      expect(() => anchor.retain({ ...input, paths: { ...f.paths, sessionId: 'another-target' } })).toThrow('Inconsistent')
      expect(anchor.read({ canonicalRoot: f.paths.canonicalRoot })).toEqual([])
    } finally { await rm(f.directory, { recursive: true, force: true }) }
  })
})
