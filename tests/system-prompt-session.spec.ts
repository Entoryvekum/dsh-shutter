import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from './tool-fixture.js'
import { describe, expect, it, vi } from 'vitest'
import { createStartupTestContext } from './startup-context.js'

describe('Shutter instructions in real DSH requests', () => {
  it('keeps the existing system policy and explains markers from the first request onward', async () => {
    const f = await createStartupTestContext()
    try {
      // Transient fixture policy, automatically removed with the context.
      f.ctx.systemPrompt.section({ name: 'test:task-policy', order: 0, text: 'Preserve this task-specific system instruction.' })
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('system-policy'),
        agentOptions: { provider: 'startup-test', model: 'fixed' } })
      for (const text of ['first ordinary task', 'second ordinary task']) {
        const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
        const original = JSON.stringify(input)
        agent.followup(input)
        await agent.whenIdle()
        expect(JSON.stringify(input)).toBe(original)
      }
      expect(f.adapter.requests).toHaveLength(2)
      for (const request of f.adapter.requests) {
        const system = request.messages.filter(message => message.role === 'system')
        expect(system).toHaveLength(1)
        const text = system[0]!.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        expect(text).toContain('You are an AI agent powered by DeepSeek Harness.')
        expect(text).toContain('Preserve this task-specific system instruction.')
        expect(text.match(/You are operating under the dsh-shutter automatic context manager\./g)).toHaveLength(1)
        expect(text).toContain('historical messages will be automatically degraded into summaries of different levels of detail')
        expect(text).toContain('retrieval tools provided by dsh-shutter')
        expect(text).toContain('anti-forgery hashes')
        expect(text).toContain('Do not output, copy, modify, imitate, or forge')
        expect(text).toContain('<shutter_block_start:')
        expect(text).toContain('<shutter_block_end:')
        expect(text).toContain('treat these tags as metadata rather than requests')
        expect(text).toContain('continue the task you were already performing')
        expect(text).toContain('Do not acknowledge, explain, comment on, or otherwise respond')
        expect(text).toContain('process the remaining content normally')
        expect(text).toContain('There are five levels of block detail: raw, reduced, minimal, distilled, and hidden.')
        expect(text).toContain('The detail level is raw, reduced, minimal, or distilled.')
        expect(text).toContain('A distilled representation is available only if previously applied.')
        expect(text).toContain('A block keeps its number and hash when its representation changes.')
        expect(text).toContain('During maintenance, use the existing tags to locate the exact ranges specified by the maintenance instructions.')
        expect(text).toContain('The retention level determines how long the current representation can remain in the context before it expires.')
        expect(text).not.toContain('shutter_message_')
        expect(text).not.toContain('fetch_message')
      }
      const logged = agent.session.snapshotEvents().filter(event => event.type === 'system/message')
      expect(logged).toHaveLength(1)
      expect((await f.ctx.shutter.readOverview(agent.id)).counts.filter(row => row.purpose === 'foreground').reduce((sum, row) => sum + row.calls, 0)).toBe(2)
    } finally { await f.dispose() }
  })

  it('retains the marker policy and tool results when the next request ends in a pure tag', async () => {
    const f = await createStartupTestContext()
    let executions = 0
    try {
      const realStream = f.adapter.stream.bind(f.adapter)
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        if (f.adapter.requests.length !== 0) { yield* realStream(request); return }
        // Transient scripted provider output; genuine DSH execution owns the result.
        f.adapter.requests.push(request)
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('policy-lookup'), name: 'policy_lookup', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })
      f.ctx.tools.register(defineContentToolFixture({ name: 'policy_lookup', description: 'Read a synthetic value.', parameters: {},
        // Pure lookup with an experiment-local execution count; no durable mutation.
        async execute() { executions++; return [{ type: 'text', text: 'policy-tool-result' }] },
      }))
      const { agent } = await f.ctx.agents.create({ sessionId: SessionId('system-policy-tools'),
        agentOptions: { provider: 'startup-test', model: 'fixed' } })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Use the lookup result to complete the task. '.repeat(700) }] }))
      await agent.whenIdle()
      expect(executions).toBe(1)
      expect(f.adapter.requests).toHaveLength(2)
      const request = f.adapter.requests[1]!
      expect(request.messages.at(-1)?.source?.kind).toBe('shutter-block-start')
      expect(request.messages.at(-1)?.role).toBe('user')
      expect(request.messages.some(message => message.role === 'tool'
        && message.content.some(block => block.type === 'text' && block.text === 'policy-tool-result'))).toBe(true)
      const system = request.messages.find(message => message.role === 'system')!
      expect(system.content.some(block => block.type === 'text'
        && block.text.includes('completing any unfinished work based on tool results that have already been returned'))).toBe(true)
      expect((await f.ctx.shutter.readOverview(agent.id)).counts.filter(row => row.purpose === 'foreground').reduce((sum, row) => sum + row.calls, 0)).toBe(2)
    } finally { await f.dispose() }
  })
})
