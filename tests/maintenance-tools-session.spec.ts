import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { toMeterInput } from '../src/measurement/context-meter.js'
import { maintenancePublicFixture } from './maintenance-public-fixture.js'
import { maintenanceDecisionFixture } from './maintenance-decision-fixture.js'
import { createStartupTestContext } from './startup-context.js'

const input = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

describe('shared maintenance declarations through real DSH sessions', () => {
  it('does not register the old tool and continues after an unknown foreground call', async () => {
    const f = await createStartupTestContext()
    try {
      const original = f.adapter.stream.bind(f.adapter)
      vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
        if (request.purpose === undefined && f.adapter.requests.length === 0) {
          f.adapter.requests.push(request)
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: ToolCallId('removed-tool'),
              name: 'shutter_decide_block',
              arguments: '{}',
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield* original(request)
      })
      const { agent } = await f.ctx.agents.create({
        sessionId: SessionId('maintenance-foreground-errors'),
        agentOptions: { provider: 'startup-test', model: 'fixed' },
      })
      expect(
        f.ctx.tools.getAll(agent).filter((tool) => tool.name.startsWith('shutter_')),
      ).toHaveLength(0)
      agent.followup(input('Complete this ordinary task.'))
      await agent.whenIdle()
      expect(
        f.ctx.tools.getAll(agent).filter((tool) => tool.name.startsWith('shutter_')),
      ).toHaveLength(0)
      expect(f.adapter.requests).toHaveLength(2)
      expect(f.adapter.maintenanceRequests).toHaveLength(0)
      expect(
        (await f.ctx.shutter.readBlocks(agent.id, { afterNumber: null, limit: 10 })).blocks.filter(
          (block) => block.sealActivityId !== null,
        ),
      ).toEqual([])
      const results = agent.session.snapshotEvents().filter((event) => event.type === 'tool/result')
      expect(results).toHaveLength(1)
      for (const event of results) {
        if (event.type !== 'tool/result') throw new Error('Missing tool result')
        expect(event.data.message.isError).toBe(true)
        expect(event.data.message.content).toEqual([
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('shutter_decide_block'),
          }),
        ])
      }
      expect(
        f.adapter.requests[1]!.messages.filter((message) => message.role === 'tool'),
      ).toHaveLength(1)
      expect(f.adapter.requests[1]!.tools).toEqual(f.adapter.requests[0]!.tools)
      expect(
        (await f.ctx.shutter.readOverview(agent.id)).counts
          .filter((row) => row.purpose === 'foreground')
          .reduce((sum, row) => sum + row.calls, 0),
      ).toBe(2)
    } finally {
      await f.dispose()
    }
  })

  it('shares only the real tool set across normal generation, summary and JSON decision', async () => {
    const f = await maintenancePublicFixture()
    try {
      await f.seed()
      const calls = new Map<string, import('@deepseek-ai/dsh-llm').GenerateOptions>()
      f.setHook(async (request, kind) => {
        calls.set(kind, request)
      })
      f.ctx.shutter.requestRollover(f.agent.session)
      await f.generate('continue after the decision')
      expect([...calls.keys()]).toEqual(['preparation', 'decision', 'foreground'])
      const tools = calls.get('foreground')!.tools!
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['fetch_block', 'search_block']),
      )
      expect(tools.map((tool) => tool.name)).not.toContain('shutter_decide_block')
      for (const request of calls.values()) {
        expect(request.tools).toEqual(tools)
        expect(JSON.stringify(request.messages)).not.toContain('shutter_decide_block')
      }
      expect((await f.blocks())[0]?.representation).toBe('reduced')
    } finally {
      await f.dispose()
    }
  })

  it('retains actual registered tool encoding and public source through the real Summary and Decision runners', async () => {
    const f = await maintenanceDecisionFixture({ count: 1, summaryRunner: true }),
      requests: import('@deepseek-ai/dsh-llm').GenerateOptions[] = []
    const before = JSON.stringify(f.handle.agent.session.snapshotEvents())
    vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      requests.push(request)
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'text',
          text: JSON.stringify({
            decisions: f.original.capture.blocks.map((target) => ({
              id: target.block.blockNumber,
              hash: target.block.hash!.slice(0, 8),
              representation: 'raw',
              rating: { retentionLevel: 2 },
            })),
          }),
        },
      }
      yield {
        type: 'usage',
        usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    try {
      await f.run()
      expect(f.preparationRequests).toHaveLength(1)
      expect(requests).toHaveLength(1)
      const tools = f.controls.tools!,
        prefixSource = f.preparationRequests[0]!.messages[0]!,
        encoded = toMeterInput({ messages: [prefixSource], tools })
      expect(tools.filter((tool) => tool.name === 'shutter_decide_block')).toHaveLength(0)
      for (const request of [...f.preparationRequests, ...requests]) {
        expect(request.tools).toEqual(tools)
        expect(toMeterInput({ messages: [prefixSource], tools: request.tools! })).toEqual(encoded)
      }
      expect(JSON.stringify(f.handle.agent.session.snapshotEvents())).toBe(before)
      const page = await f.binding.store.readBlocks({ afterNumber: null, limit: 10 })
      expect(page.blocks[0]!.representation).toBe('raw')
      expect(page.blocks[0]!.summary).not.toBeNull()
      expect(f.sql((db) => db.prepare('SELECT COUNT(*) n FROM summary_validations').get()!.n)).toBe(
        1,
      )
      expect(f.sql((db) => db.prepare('SELECT COUNT(*) n FROM decisions').get()!.n)).toBe(1)
      expect(
        f.sql((db) => db.prepare('SELECT COUNT(*) n FROM replacement_receipts').get()!.n),
      ).toBe(0)
    } finally {
      vi.restoreAllMocks()
      await f.close()
    }
  })
})
