import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { readPreparationHints } from '../preparation-hints.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceInput,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'
import { lifecycleFixture, lifecyclePrefix } from '../lifecycle-fixture.js'
import { executeTool, defineContentToolFixture } from '../tool-fixture.js'

const route = { provider: 'startup-test', model: 'fixed' }
it('automatic compression survives restart and lookup recovers the original without undoing compression', async () => {
  const f = await fixture({ seedRepetitions: 11000, fixedCost: 1 })
  let restored: typeof f | undefined
  const summary = Promise.withResolvers<void>()
  const stop = f.ctx.on('shutter/maintenance-settled', (op) => {
    if (op.session === f.agent.session && op.reference.kind === 'summary') summary.resolve()
  })
  try {
    await f.seed()
    await summary.promise
    expect((await f.blocks())[0]?.summary).toBeTruthy()
    await f.generate('first request with prepared material')
    await f.generate('follow-up after normal growth')
    await f.settleForeground(f.agent)
    const [first] = await f.blocks()
    expect(first?.representation).toBe('reduced')
    expect(first?.sample?.rawContextTokens).toBeGreaterThan(64000)
    const decisions = await f.decisions()
    expect(decisions.filter((task) => task.compression?.completion)).toHaveLength(1)
    const projected = JSON.stringify(f.adapter.requests.at(-1)!.messages)
    expect(projected).toContain('Prepared public Runtime summary.')
    expect(projected).not.toContain('UNIQUE RAW BLOCK 1')
    expect(projected).toContain('leave the latest input')
    expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
    await f.dispose()
    restored = await fixture({ root: f.root, resume: true })
    expect(restored.trace).toEqual([])
    expect((await restored.blocks())[0]).toMatchObject({
      hash: first!.hash,
      representation: 'reduced',
      summary: first!.summary,
      sample: first!.sample,
    })
    const lookup = await executeTool(restored.ctx, {
      agent: restored.agent,
      name: 'fetch_block',
      arguments: { number: 1, detail: 'raw' },
      signal: AbortSignal.timeout(5000),
    })
    expect(lookup.isError).toBe(false)
    expect(JSON.stringify(lookup.content)).toContain('UNIQUE RAW BLOCK 1')
    await restored.generate('only new work after restart')
    expect(restored.trace).toEqual(['foreground'])
    expect(JSON.stringify(restored.adapter.requests[0]!.messages)).not.toContain(
      'UNIQUE RAW BLOCK 1',
    )
    expect(await restored.decisions()).toEqual(decisions)
  } finally {
    stop()
    try {
      await restored?.dispose()
    } finally {
      await f.dispose()
    }
  }
})

it('locates long arguments and each result paragraph in the real summary without replaying the tool', async () => {
  const f = await fixture()
  const name = 'read_report'
  // Each paragraph fits one unit, two never fit. Vary both
  // byte widths and line lengths so the same offset cannot locate every unit.
  const symbols = ['🙂', 'Lean', '𐐷', 'e\u0301']
  const paragraphs = Array.from({ length: 40 }, (_, i) => {
    const lines = Array.from(
      { length: 15 + (i % 6) },
      (_, j) =>
        `第 ${i}.${j} 行、${symbols[j % symbols.length]} have h${j} : x ≤ ${i * 100 + j} := by omega`,
    )
    return [`Paragraph ${i}`, ...lines].join('\n')
  })
  const text = paragraphs.join('\n\n')
  const draft = paragraphs.slice(0, 4).map((p) => p.replace('Paragraph', 'Draft'))
  const args = { path: 'report.txt', content: draft.join('\n\n') }
  const executions: unknown[] = []
  const unregister = f.ctx.tools.register(
    defineContentToolFixture({
      name,
      description: 'Read report',
      parameters: {
        path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      async execute(input) {
        executions.push(input)
        return [{ type: 'text', text }]
      },
    }),
  )
  try {
    let issued = false
    f.setHook(async (_request, kind) => {
      if (issued || kind !== 'foreground') return
      issued = true
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: ToolCallId('report'),
            name,
            arguments: JSON.stringify(args),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    })
    await f.generate('read the report')
    await f.generate('next topic')
    await f.generate('another turn')
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('summarize the completed work')
    const messages = f.adapter.maintenanceRequests[0]!.messages
    expect(JSON.stringify(messages)).toContain('Paragraph 39')
    const instruction = messages
      .flatMap((m) => m.content)
      .find(
        (p) =>
          p.type === 'text' && p.text.includes('The following JSON array lists the target blocks'),
      )
    if (instruction?.type !== 'text') throw new Error('Missing summary targets')
    const units = readPreparationHints(instruction.text).flatMap((t) => t.source_units)
    const call = units.filter((u) => u.kind === 'tool_call' && u.tool === name)
    expect(call).toHaveLength(draft.length)
    for (const [i, part] of call.entries()) {
      expect(part.argument).toBe('content')
      expect(part.start_excerpt).toContain('Draft ' + i)
      expect(draft[i]!.startsWith(part.start_excerpt!)).toBe(true)
      expect(draft[i]!.endsWith(part.end_excerpt!)).toBe(true)
    }
    const parts = units.filter((u) => u.kind === 'tool_return' && u.tool === name)
    expect(parts).toHaveLength(paragraphs.length)
    const [block, start] = parts[0]!.source.split('.').map(Number)
    expect(call.map((u) => u.source)).toEqual(
      draft.map((_, i) => block + '.' + (start! - draft.length + i)),
    )
    expect(parts.map((u) => u.source)).toEqual(parts.map((_, i) => block + '.' + (start! + i)))
    for (const [i, part] of parts.entries()) {
      expect(part.start_excerpt).toContain(`Paragraph ${i}`)
      expect(part.end_excerpt).toBeTruthy()
      expect(paragraphs[i]!.startsWith(part.start_excerpt!)).toBe(true)
      expect(paragraphs[i]!.endsWith(part.end_excerpt!)).toBe(true)
    }
    expect((await f.blocks()).find((b) => b.blockNumber === block)?.summary).toBeTruthy()
    const followup = 'continue after indexing the report'
    await f.generate(followup)
    await f.settleForeground(f.agent)
    expect(f.trace.at(-1)).toBe('foreground')
    expect(JSON.stringify(f.adapter.requests.at(-1)?.messages)).toContain(followup)
    expect(executions).toEqual([args])
    const db = await maintenanceReadDatabase(f)
    try {
      const row = db
        .prepare(
          'SELECT payloadJson FROM summary_results JOIN request_payloads ON payloadId=auditPayloadId WHERE blockNumber=?',
        )
        .get(block!)
      const audit = JSON.parse(String(row?.payloadJson))
      expect(audit[0].entries.map((entry: { source: string }) => entry.source)).toEqual(
        units.filter((u) => u.source.startsWith(block + '.')).map((u) => u.source),
      )
    } finally {
      db.close()
    }
  } finally {
    unregister()
    await f.dispose()
  }
})

it.each([
  'invalid arguments',
  'punctuated tool name',
  'URI tool with schema alternatives',
  'duplicate call ID',
  'empty call ID',
  'valid tool',
])('isolates a tool exchange and allows both sessions to continue: %s', async (scenario) => {
  const f = await lifecycleFixture('two-agents')
  let live: typeof f | undefined = f
  try {
    const { agent: other } = await f.ctx.agents.create({
      sessionId: SessionId('neighbor'),
      agentOptions: route,
    })
    const { agent } = await f.ctx.agents.create({
      sessionId: SessionId('primary'),
      agentOptions: route,
    })
    other.followup(maintenanceInput('baseline neighbor'))
    await other.whenIdle()
    const before = await f.settleForeground(other)
    const uri = scenario === 'URI tool with schema alternatives'
    const name = uri
      ? 'mcp://ledger.lookup'
      : scenario === 'punctuated tool name'
        ? 'ledger.lookup'
        : 'ledger_lookup'
    let executions = 0
    const tool = defineContentToolFixture({
      name,
      description: 'Read one item',
      parameters: { id: { type: 'string', required: true } },
      async execute() {
        executions++
        return [{ type: 'text', text: 'invoice number eleven' }]
      },
    })
    // Public ToolDefinition also accepts a provider's raw JSON Schema. Both alternatives
    // select string identifiers, which the original typed executor can validate.
    const definition = uri
      ? {
          ...tool,
          parameters: {
            oneOf: [
              { type: 'object', required: ['id'], properties: { id: { const: '11' } } },
              {
                type: 'object',
                required: ['id'],
                properties: { id: { anyOf: [{ const: '12' }, { const: '13' }] } },
              },
            ],
          },
        }
      : tool
    const originalSchema = structuredClone(definition.parameters)
    const unregister = f.ctx.tools.register(definition)
    const original = f.adapter.stream.bind(f.adapter)
    let issued = false
    const script = vi.spyOn(f.adapter, 'stream').mockImplementation(async function* (request) {
      if (issued || !JSON.stringify(request.messages).includes('please retrieve invoice'))
        return yield* original(request)
      issued = true
      f.adapter.requests.push(request)
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(scenario === 'empty call ID' ? '' : 'invoice'),
          name,
          arguments: scenario === 'invalid arguments' ? '{"id":' : '{"id":"11"}',
        },
      }
      if (scenario === 'duplicate call ID')
        yield {
          type: 'block-end',
          index: 1,
          block: { type: 'tool-call', id: ToolCallId('invoice'), name, arguments: '{"id":"12"}' },
        }
      yield {
        type: 'usage',
        usage: { inputTokens: 157, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })
    try {
      if (uri) expect(() => f.ctx.tools.register(definition)).toThrow('is already registered')
      agent.followup(maintenanceInput('please retrieve invoice'))
      await agent.whenIdle()
    } finally {
      script.mockRestore()
      unregister()
    }
    // Exercise the other Agent before evaluating any primary failure.
    other.followup(maintenanceInput('neighbor still working'))
    await other.whenIdle()
    const { agent: fresh } = await f.ctx.agents.create({
      sessionId: SessionId('fresh'),
      agentOptions: route,
    })
    fresh.followup(maintenanceInput('new session still working'))
    await fresh.whenIdle()
    agent.followup(maintenanceInput('primary still working'))
    await agent.whenIdle()
    const offered = f.adapter.requests
      .find((request) => JSON.stringify(request.messages).includes('please retrieve invoice'))
      ?.tools?.filter((schema) => schema.name === name)
    expect(offered?.map((schema) => schema.parameters)).toEqual([originalSchema])
    const sent = f.adapter.requests.map((r) => JSON.stringify(r.messages))
    expect({
      disabled: f.ctx.shutterUI
        .snapshot()
        .footers.filter((v) => v.state === 'disabled')
        .map((v) => [v.owner, v.message]),
      other: sent.some((s) => s.includes('neighbor still working')),
      fresh: sent.some((s) => s.includes('new session still working')),
      primary: sent.some((s) => s.includes('primary still working')),
    }).toEqual({ disabled: [], other: true, fresh: true, primary: true })
    const prefix = await lifecyclePrefix(f, agent)
    if (scenario === 'duplicate call ID' || scenario === 'empty call ID') {
      expect(executions).toBe(0)
      expect(prefix.some((event) => event.type === 'tool/result')).toBe(false)
      const attempt = prefix.find((event) => event.type === 'assistant/attempt')
      expect(JSON.stringify(attempt)).toContain('ledger_lookup')
      expect(JSON.stringify(attempt)).toContain('"inputTokens":157')
    } else {
      expect(executions).toBe(scenario === 'invalid arguments' ? 0 : 1)
      expect(issued).toBe(true)
      expect(prefix.some((event) => event.type === 'tool/result')).toBe(true)
      expect(JSON.stringify(f.adapter.requests.at(-1)?.messages)).toContain(
        scenario === 'invalid arguments' ? 'invoice' : 'invoice number eleven',
      )
      const calls = prefix.flatMap((e) =>
        e.type === 'assistant/message'
          ? e.data.message.content.filter((b) => b.type === 'tool-call')
          : [],
      )
      expect(calls).toMatchObject([
        { name, arguments: scenario === 'invalid arguments' ? '{"id":' : '{"id":"11"}' },
      ])
    }
    const after = await f.settleForeground(other)
    expect(after.acceptedRawEnd).toBeGreaterThan(before.acceptedRawEnd)
    expect(after.local.purposes.foreground.status).toBe('known')
    const settled = await f.settleForeground(agent)
    // The injected attempt is the only response with provider usage. All later
    // replies deliberately omit it. Even a rejected tool call cost these tokens.
    expect(settled.provider.groups.map((group) => group.quantities.foreground)).toEqual([
      { uncachedInput: 157, cacheRead: 0, cacheWrite: 0, output: 18 },
    ])
    await f.settleForeground(fresh)
    await f.dispose()
    live = undefined
    live = await lifecycleFixture('reopened-tools', true, f.options)
    const { agent: resumed } = await live.ctx.agents.resume({
      resumeSessionId: agent.id,
      agentOptions: route,
    })
    expect((await lifecyclePrefix(live, resumed)).slice(0, prefix.length)).toEqual(prefix)
    const overview = await live.ctx.shutter.readOverview(resumed.id)
    expect(overview.local).toEqual(settled.local)
    expect(overview.provider).toEqual(settled.provider)
    expect(live.adapter.requests).toHaveLength(0)
    if (scenario === 'valid tool') {
      // DSH assembles this call from deltas. Its original result closed before the restart.
      const repeated = vi.spyOn(live.adapter, 'stream').mockImplementationOnce(async function* () {
        yield {
          type: 'tool-call-delta',
          id: ToolCallId('invoice'),
          index: 0,
          name,
          argumentsDelta: '{}',
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })
      try {
        resumed.followup(maintenanceInput('reuse closed invoice ID'))
        await resumed.whenIdle()
        const events = (await lifecyclePrefix(live, resumed)).slice(prefix.length)
        expect(events.filter((e) => e.type === 'assistant/attempt')).toHaveLength(1)
        expect(events.some((e) => e.type === 'tool/result')).toBe(false)
      } finally {
        repeated.mockRestore()
      }
    }
    resumed.followup(maintenanceInput('continue after reopening'))
    await resumed.whenIdle()
    expect(JSON.stringify(live.adapter.requests.at(-1)?.messages)).toContain(
      'continue after reopening',
    )
    expect((await live.settleForeground(resumed)).local.purposes.foreground.status).toBe('known')
  } finally {
    await live?.dispose()
  }
})

it('runs foreground PTC, summarizes its tool result and retrieves the original through a second program', async () => {
  const f = await fixture({ ptc: true })
  const marker = 'emerald-sparrow-917'
  let executions = 0
  const unregister = f.ctx.tools.register(
    defineContentToolFixture({
      name: 'read_report',
      description: 'Read an archived report',
      parameters: {},
      async execute() {
        executions++
        return [{ type: 'text', text: marker }]
      },
    }),
  )
  async function program(id: string, code: string, input: string) {
    const calls: string[] = []
    f.setHook(async (request, kind) => {
      if (kind !== 'foreground') return
      calls.push(JSON.stringify(request.messages))
      if (calls.length !== 1) return
      return (async function* (): AsyncGenerator<StreamChunk> {
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: ToolCallId(id),
            name: 'run_code',
            arguments: JSON.stringify({ code, description: 'Read the requested report contents' }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    })
    await f.generate(input)
    await f.settleForeground(f.agent)
    f.setHook(undefined)
    expect(calls).toHaveLength(2)
    return calls
  }
  try {
    const [first, second] = await program(
      'initial-report',
      'console.log(await tools.read_report({}))',
      'Read the report. ' + 'case description '.repeat(3300),
    )
    expect(first).not.toContain(marker)
    expect(second).toContain(marker)
    expect(executions).toBe(1)
    await f.generate('A new subject')
    await f.generate('Continue the new subject')
    f.ctx.shutter.requestRollover(f.agent.session)
    await f.generate('Summarize and compress the old report')
    await f.settleForeground(f.agent)
    expect(JSON.stringify(f.adapter.maintenanceRequests[0]!.messages)).toContain(marker)
    const block = (await f.blocks())[0]!
    expect(block.summary).toBeTruthy()
    expect(block.representation).toBe('reduced')
    const [before, after] = await program(
      'retrieve-report',
      "console.log(JSON.stringify((await tools.fetch_block({ number: 1, detail: 'raw' })).messages.filter(m => m.role === 'tool')))",
      'Look up the original report',
    )
    expect(before).toContain('Prepared public Runtime summary.')
    expect(before).not.toContain(marker)
    expect(after).toContain(marker)
    expect(executions).toBe(1)
    expect((await f.blocks())[0]).toMatchObject({ hash: block.hash, representation: 'reduced' })
    await f.generate('Continue after the lookup')
    await f.settleForeground(f.agent)
    expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).toContain(
      'Continue after the lookup',
    )
  } finally {
    unregister()
    await f.dispose()
  }
})
