import { testSession } from './test-session.js'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import { canonicalBlockHeader, createBlockStart, readBlockTag } from '../src/source/block-tag.js'
import { canAwaitFirstInput, probeSessionEventTags } from '../src/runtime/session-admission.js'
import { materializeStorageRoot,sessionPaths } from '../src/storage/core/paths.js'
import { mkdtemp, lstat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStartupTestContext } from './startup-context.js'

const hash = (sessionId: string): string => createHash('sha256').update(canonicalBlockHeader(1, { sessionId })).digest('base64url')
const append = (session: Session, message: UserMessage): SessionEvent => {
  return session.append('user/message', message, { surfaceOp: 'append' })
}

describe('session admission history probe', () => {
  it('bypasses an ordinary session created while Shutter was disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shutter-admission-'))
    const options = { persistenceRoot: join(root, 'sessions'), storageRoot: join(root, 'shutter') }
    let ordinary: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
    let resumed: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
    try {
      ordinary = await createStartupTestContext(false, options)
      const { agent } = await ordinary.ctx.agents.create({ sessionId: SessionId('ordinary-old'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary history' }] }))
      await agent.whenIdle()
      expect(await ordinary.ctx.sessions.flush(agent.session)).toBe(true)
      await ordinary.dispose(); ordinary = undefined
      resumed = await createStartupTestContext(true, options)
      const reopened = (await resumed.ctx.agents.resume({ resumeSessionId: SessionId('ordinary-old'), agentOptions: { provider: 'startup-test', model: 'fixed' } })).agent
      expect(resumed.ctx.shutter.readAdmissionStatus(reopened.session)).toEqual({kind:'ordinary'})
      expect(resumed.ctx.tools.getAll(reopened).some(tool => ['fetch_block', 'search_block'].includes(tool.name))).toBe(false)
      reopened.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue ordinary' }] }))
      await reopened.whenIdle()
      expect(await resumed.ctx.sessions.flush(reopened.session)).toBe(true)
      const handle = await resumed.ctx.sessionPersistence.open(reopened.id, 'read')
      try {
        const read = await handle.read(0)
        expect(read.events.some(event => event.type === 'user/message' && event.data.source.kind.startsWith('shutter-block-'))).toBe(false)
      } finally { await handle.close() }
      await expect(lstat(options.storageRoot)).rejects.toMatchObject({code:'ENOENT'})
    } finally {
      await resumed?.dispose(); await ordinary?.dispose(); await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps an ordinary history bypassed without warning when its route has no price', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shutter-admission-unpriced-'))
    const options = { persistenceRoot: join(root, 'sessions'), storageRoot: join(root, 'shutter') }
    let ordinary: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
    let resumed: Awaited<ReturnType<typeof createStartupTestContext>> | undefined
    try {
      ordinary = await createStartupTestContext(false, options)
      const { agent } = await ordinary.ctx.agents.create({ sessionId: SessionId('ordinary-unpriced'), agentOptions: { provider: 'startup-test', model: 'fixed' } })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary history' }] }))
      await agent.whenIdle(); expect(await ordinary.ctx.sessions.flush(agent.session)).toBe(true); await ordinary.dispose(); ordinary = undefined
      resumed = await createStartupTestContext(true, { ...options, rolloverPrices: { models: { another: { fixedCost:3,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:0.5,missPrice:1,outputPrice:2}] } } } })
      const warnings:unknown[]=[]
      resumed.ctx.on('shutter/price-fallback',notice=>{warnings.push(notice)})
      const reopened = (await resumed.ctx.agents.resume({ resumeSessionId: SessionId('ordinary-unpriced'), agentOptions: { provider: 'startup-test', model: 'fixed' } })).agent
      expect(warnings).toEqual([])
      reopened.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'still ordinary' }] }))
      await reopened.whenIdle()
      expect(warnings).toEqual([])
      expect(resumed.ctx.tools.getAll(reopened).some(tool => ['fetch_block', 'search_block'].includes(tool.name))).toBe(false)
      await expect(lstat(options.storageRoot)).rejects.toMatchObject({code:'ENOENT'})
    } finally {
      await resumed?.dispose(); await ordinary?.dispose(); await rm(root, { recursive: true, force: true })
    }
  })

  it('derives a stable isolated current SQL target from the real session identity', async () => {
    const directory=await mkdtemp(join(tmpdir(),'shutter-admission-path-'))
    try {
      const root=await materializeStorageRoot(directory),a=sessionPaths(root,'A'),b=sessionPaths(root,'B')
      expect(a).toEqual(sessionPaths(root,'A'));expect(a.databasePath).not.toBe(b.databasePath)
      expect(a.sessionId).toBe('A');expect(b.sessionId).toBe('B')
    } finally {await rm(directory,{recursive:true,force:true})}
  })
  it('recognizes independent start1 before the first accepted input', () => {
    const session = testSession(SessionId('tagged'))
    const events = [append(session, createBlockStart(1, hash(session.id))),
      append(session, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))]
    const result = probeSessionEventTags(events)
    expect(result.hasShutterEvidence).toBe(true)
    expect(result.firstTag?.tag).toMatchObject({ kind: 'shutter-block-start', number: 1 })
  })

  it('does not treat an empty user message as input before start1', () => {
    const session = testSession(SessionId('empty-input'))
    const events = [append(session, createUserMessage({ source: { kind: 'user' }, content: [] })),
      append(session, createBlockStart(1, hash(session.id))),
      append(session, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))]
    expect(probeSessionEventTags(events).firstTag?.tag.number).toBe(1)
  })

  it('finds no ownership evidence in empty history or ordinary tag-like text', () => {
    expect(probeSessionEventTags([])).toEqual({ hasShutterEvidence: false })
    const ordinary = testSession(SessionId('ordinary'))
    const event = append(ordinary, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '<shutter_block_start:1|fake|raw>' }] }))
    expect(probeSessionEventTags([event])).toEqual({ hasShutterEvidence: false })
  })

  it('keeps metadata-only history eligible regardless of the attachment frontier', () => {
    const session = testSession(SessionId('metadata-only'))
    const events = [session.append('permission/preset', { preset: 'workspace-write' }),
      session.append('sandbox/mode', { mode: 'workspace-write' }),
      session.append('approval/policy', { policy: 'ask' }),
      session.append('agent-preset/selected', { agentPreset: 'standard' }),
      session.append('model/selection', { provider: 'startup-test', model: 'fixed' })]
    expect(canAwaitFirstInput(events, 0)).toBe(true)
    expect(canAwaitFirstInput(events, session.seq)).toBe(true)
  })

  it('distinguishes pre-existing inbox input from input held by the attachment barrier', () => {
    const session = testSession(SessionId('queued-input'))
    const events = [session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0,
      inserted: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'queued' }] })] })]
    expect(canAwaitFirstInput(events, 0)).toBe(true)
    expect(canAwaitFirstInput(events, session.seq)).toBe(false)
    // Removing input preserves its actual earlier receipt; this is an immutable input-history check.
    events.push(session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' }))
    expect(canAwaitFirstInput(events, session.seq)).toBe(false)
  })

  it.each(['user', 'assistant'] as const)('rejects retroactive admission of accepted %s content', role => {
    const session = testSession(SessionId(`accepted-${role}`))
    const event = role === 'user' ? append(session, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
      : session.append('assistant/message', { turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'hello' }] }) }, { surfaceOp: 'append' })
    expect(canAwaitFirstInput([event], 0)).toBe(false)
    expect(canAwaitFirstInput([event], session.seq)).toBe(false)
  })

  it.each(['assistant-attempt', 'empty-tool-result'])('recognizes prior %s activity even without visible text', kind => {
    const session = testSession(SessionId(kind))
    const event = kind === 'assistant-attempt' ? session.append('assistant/attempt', { turn: 1, step: 1, stream: [] })
      : session.append('tool/result', { turn: 1, step: 1,
        message: createToolResultMessage({ callId: ToolCallId('empty-result'), isError: false, content: [] }),
      }, { surfaceOp: 'append' })
    expect(canAwaitFirstInput([event], session.seq)).toBe(false)
  })

  it.each([
    ['end-first', { kind: 'shutter-block-end', number: 1 }],
    ['number-not-one', { kind: 'shutter-block-start', number: 2 }],
  ] as const)('rejects %s structured history', (_name, tag) => {
    const session = testSession(SessionId(`bad-${_name}`))
    const source = { ...tag, hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', representation: 'raw' as const }
    const message = createUserMessage({ source, content: [{ type: 'text', text: `<shutter_block_${tag.kind.endsWith('end') ? 'end' : 'start'}:${tag.number}|AAAAAAAA|raw>` }] })
    const event = append(session, message)
    expect(() => probeSessionEventTags([event])).toThrow()
  })

  it('rejects start1 placed after the first real user input', () => {
    const session = testSession(SessionId('standalone'))
    const events = [append(session, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'too early' }] })),
      append(session, createBlockStart(1, hash(session.id)))]
    expect(() => probeSessionEventTags(events)).toThrow('after the first direct user input')
  })

  it('exposes the first tag source metadata for hash validation', () => {
    const session = testSession(SessionId('metadata'))
    const message = createBlockStart(1, hash(session.id)), event = append(session, message)
    const tag = readBlockTag(message)
    expect(tag).toEqual({ kind: 'shutter-block-start', number: 1, hash: hash(session.id), representation: 'raw' })
    expect(probeSessionEventTags([event]).firstTag).toEqual({ seq: event.seq, tag })
  })
})
