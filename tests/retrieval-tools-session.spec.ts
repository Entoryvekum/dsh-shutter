import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { executeTool } from './tool-fixture.js'
import { createStartupTestContext } from './startup-context.js'

describe('retrieval tools through the real DSH agent and result log', () => {
  it('appends a complete fetch result and compact provenance without modifying old history', async () => {
    const f = await createStartupTestContext()
    try {
      const originalStream = f.adapter.stream.bind(f.adapter)
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        if (request.purpose !== 'compaction' && f.adapter.requests.length === 1) {
          f.adapter.requests.push(request)
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('fetch-history'),
            name: 'fetch_block', arguments: '{"number":1,"detail":"raw"}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield* originalStream(request)
      })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('retrieval-tool-log'),
        agentOptions: { provider: 'startup-test', model: 'fixed' } })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'historical exact evidence '.repeat(1500) }] }))
      await agent.whenIdle()
      const before = agent.session.snapshotEvents(), serialized = JSON.stringify(before)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the earlier evidence.' }] }))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(JSON.stringify(events.slice(0, before.length))).toBe(serialized)
      const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === 'fetch-history')!
      if (result.type !== 'tool/result') throw new Error('Missing real fetch result')
      expect(result.data.message.isError).toBe(false)
      const body = result.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      const fetched = JSON.parse(body)
      expect(fetched.source).toMatchObject({ sessionId: agent.session.id, kind: 'block', number: 1 })
      expect(fetched.messages[0].content).toEqual([{ type: 'text', text: 'historical exact evidence '.repeat(1500) }])
      expect(fetched.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant'])
      expect(result.data.meta).toEqual({ source: fetched.source })
      expect(f.adapter.requests.at(-1)!.messages.some(message => message.role === 'tool'
        && message.content.some(block => block.type === 'text' && block.text.includes('historical exact evidence')))).toBe(true)
      const names = f.ctx.tools.getAll(agent).map(tool => tool.name)
      expect(names).toEqual(expect.arrayContaining(['fetch_block', 'search_block']))
      expect(names).not.toContain('fetch_message'); expect(names).not.toContain('search_mode'); expect(names).not.toContain('submit_search_result')
    } finally { await f.dispose() }
  })

  it('returns selector errors through the normal tool error path and allows correction', async () => {
    const f = await createStartupTestContext()
    try {
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('retrieval-selector-error'),
        agentOptions: { provider: 'startup-test', model: 'fixed' } })
      for (const text of ['original evidence '.repeat(2500), 'close the first range']) {
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
        await agent.whenIdle()
      }
      const before = JSON.stringify(agent.session.snapshotEvents()), calls = f.adapter.requests.length
      const exec = { agent, callId: ToolCallId('invalid-selector'), name: 'fetch_block', signal: new AbortController().signal }
      expect((await executeTool(f.ctx, { ...exec, arguments: { number: 0, detail: 'raw' } })).isError).toBe(true)
      const page = await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })
      const [sealed, open] = page.blocks
      expect(sealed!.sealActivityId).not.toBeNull()
      expect(open!.sealActivityId).toBeNull()
      const byHash = async (hash: string) =>
        executeTool(f.ctx, {
          ...exec,
          callId: ToolCallId(hash.slice(0, 8)),
          arguments: { hash: hash.slice(0, 8), detail: 'raw' },
        })
      expect((await byHash(open!.hash)).isError).toBe(true)
      expect((await byHash(sealed!.hash)).isError).toBe(false)
      const corrected = await executeTool(f.ctx, { ...exec, callId: ToolCallId('corrected-selector'), arguments: { number: 1, detail: 'raw' } })
      expect(corrected.isError).toBe(false)
      expect(corrected.content.some(block => block.type === 'text' && block.text.includes('original evidence'))).toBe(true)
      expect(JSON.stringify(agent.session.snapshotEvents())).toBe(before)
      expect(f.adapter.requests).toHaveLength(calls)
    } finally { await f.dispose() }
  })
})
