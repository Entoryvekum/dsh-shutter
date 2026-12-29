import { BlockAssembler, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { MaintenanceResponseAssembler, maintenanceResponseBlocks, prepareMaintenanceResponse, readMaintenanceResponse } from '../src/maintenance/maintenance-response.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'

const route = { provider: 'actual-provider', model: 'actual-model' }
const call = (index: number, id: string, name: string | undefined, argumentsDelta: string): StreamChunk => ({ type: 'tool-call-delta', index,
  id: ToolCallId(id), ...(name === undefined ? {} : { name }), argumentsDelta })
function response(chunks: readonly StreamChunk[], ending: Parameters<MaintenanceResponseAssembler['finish']>[0] = { kind: 'complete' }) {
  const assembler = new MaintenanceResponseAssembler(route)
  for (const [time, chunk] of chunks.entries()) assembler.push({ time, chunk })
  return assembler.finish(ending, chunks.length ? true : null)
}
function cold(value: unknown) { return readMaintenanceResponse(JSON.parse(canonicalJson(value))) }

describe('actual maintenance response: sole four-column current format', () => {
  it('preserves SDK first-seen order across nonmonotone indices and creates normal replay exactly once', () => {
    const chunks: StreamChunk[] = [
      { type: 'reasoning-delta', index: 40, text: 'reason 😀' }, call(2, 'real-b', 'second', '{"b":'),
      { type: 'text-delta', index: 11, text: 'answer' }, call(3, 'real-a', 'first', '{"a":1}'),
      call(2, 'real-b', undefined, '2}'), call(2, 'real-b', '', ''), { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } },
      { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { opaque: 'one-state' }, blocks: [{ r: 1 }, { b: 2 }, { t: 3 }, { a: 4 }] } },
    ]
    const result = response(chunks, { kind: 'complete' }), saved = cold(result.response)
    expect(result.endKind).toBe('complete')
    expect(saved.assembledResponse).toEqual([{ type: 'reasoning', text: 'reason 😀' }, { type: 'text', text: 'answer' }])
    expect(saved.retainedToolCalls).toEqual([
      { blockOrdinal: 1, id: 'real-b', name: 'second', arguments: '{"b":2}' },
      { blockOrdinal: 3, id: 'real-a', name: 'first', arguments: '{"a":1}' },
    ])
    const sdk = new BlockAssembler(); for (const chunk of chunks) sdk.push(chunk)
    expect(saved.replayMessage?.content).toEqual(sdk.blocks())
    expect(saved.replayMessage?.source).toEqual({ kind: 'model', ...route, replayState: sdk.replayState })
    expect(saved.replayMessage?.id).toBe(result.response.replayMessage !== null && (result.response.replayMessage as { id: string }).id)
    expect(JSON.stringify(saved).match(/one-state/g)).toHaveLength(1)
    expect(saved.streamOutcome.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
    expect(maintenanceResponseBlocks(saved)).toEqual([
      saved.assembledResponse![0], saved.retainedToolCalls![0], saved.assembledResponse![1], saved.retainedToolCalls![1],
    ])
    expect(Object.isFrozen(saved)).toBe(true); expect(Object.isFrozen(saved.replayMessage?.content)).toBe(true)
  })

  it('keeps max-token tool arguments before SDK filtering, including unfinished JSON and no replay state copy', () => {
    const chunks: StreamChunk[] = [{ type: 'text-delta', index: 8, text: 'before' }, call(1, 'cut', 'lookup', '{"query":"unfinished'),
      { type: 'reasoning-delta', index: 5, text: 'reason' }, { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: { private: 'do-not-retain' } } }]
    const sdk = new BlockAssembler(); for (const chunk of chunks) sdk.push(chunk)
    expect(sdk.blocks().every(block => block.type !== 'tool-call')).toBe(true)
    const result = response(chunks), saved = cold(result.response)
    expect(result.endKind).toBe('complete'); expect(saved.replayMessage).toBeNull()
    expect(saved.retainedToolCalls).toEqual([{ blockOrdinal: 1, id: 'cut', name: 'lookup', arguments: '{"query":"unfinished' }])
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'before' }, { type: 'reasoning', text: 'reason' }])
    expect(JSON.stringify(saved)).not.toContain('do-not-retain')
  })

  it('retains partial saved output after a real network throw and redacts arbitrary failure details', () => {
    const error = Object.assign(new Error('Bearer sk-private-secret https://private/?token=secret'), {
      code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 1200, headers: { authorization: 'secret' }, request: 'secret', cause: new Error('secret cause'),
    })
    const result = response([{ type: 'text-delta', index: 2, text: 'partial' }, call(3, 'known', undefined, '{')], { kind: 'error', error })
    const saved = cold(result.response)
    expect(result.endKind).toBe('error'); expect(saved.replayMessage).toBeNull()
    expect(saved.streamOutcome.finish).toBeUndefined()
    expect(saved.streamOutcome.error).toEqual({ code: 'RATE_LIMIT', message: 'Maintenance stream failed', status: 429, providerRetryAfterMs: 1200 })
    expect(saved.retainedToolCalls).toEqual([{ blockOrdinal: 1, id: 'known', name: null, arguments: '{' }])
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'partial' }])
    expect(JSON.stringify(saved)).not.toMatch(/secret|Bearer|authorization|stack|cause|headers|request/)
  })

  it('never turns SDK default stop or an owner finish call into a true finish/known-empty response', () => {
    expect(new BlockAssembler().finish).toEqual({ kind: 'stop' })
    const empty = response([])
    expect(empty.endKind).toBe('error')
    expect(cold(empty.response)).toEqual({ streamOutcome: { error: { code: 'TRANSPORT', message: 'Maintenance stream failed' } },
      assembledResponse: null, retainedToolCalls: null, replayMessage: null })
    const partial = cold(response([{ type: 'text-delta', index: 7, text: 'saved without terminal' }]).response)
    expect(partial.streamOutcome.finish).toBeUndefined(); expect(partial.replayMessage).toBeNull()
    expect(partial.assembledResponse).toEqual([{ type: 'text', text: 'saved without terminal' }])
    expect(partial.retainedToolCalls).toEqual([])
    const knownEmpty = cold(response([{ type: 'finish', reason: { kind: 'stop' } }]).response)
    expect(knownEmpty.assembledResponse).toEqual([]); expect(knownEmpty.retainedToolCalls).toEqual([])
    const noPull = cold(response([], { kind: 'cancelled', error: new Error('cancelled before next') }).response)
    expect(noPull.assembledResponse).toBeNull(); expect(noPull.retainedToolCalls).toBeNull()
    const usageOnly = cold(response([{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }], { kind: 'error', error: new Error('EOF') }).response)
    expect(usageOnly.streamOutcome.usage).toEqual({ inputTokens: 0, outputTokens: 0 })
    expect(usageOnly.assembledResponse).toEqual([]); expect(usageOnly.retainedToolCalls).toEqual([])
  })

  it.each([true, false, null])('distinguishes empty output from missing evidence after cancellation (pull=%s)', pull => {
    const result = new MaintenanceResponseAssembler(route).finish({ kind: 'cancelled', error: new Error('cancelled') }, pull)
    expect(result.endKind).toBe('cancelled')
    expect(cold(result.response)).toMatchObject({
      assembledResponse: pull ? [] : null, retainedToolCalls: pull ? [] : null, replayMessage: null,
    })
  })

  it('keeps actual usage/error finish and invalidates new business output after late error', () => {
    const result = response([{ type: 'text-delta', index: 0, text: 'not accepted by collector' },
      { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { stale: true } } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'sensitive raw failure' } } }], { kind: 'complete' })
    const saved = cold(result.response)
    expect(result.endKind).toBe('error'); expect(saved.replayMessage).toBeNull()
    expect(saved.streamOutcome.finish).toEqual({ kind: 'error', failure: { code: 'TRANSPORT', message: 'Maintenance stream failed' } })
    expect(saved.streamOutcome.usage).toEqual({ inputTokens: 10, outputTokens: 3 })
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'not accepted by collector' }])
    expect(saved.streamOutcome.error?.code).toBe('TRANSPORT'); expect(JSON.stringify(saved)).not.toContain('stale')
  })

  it('does not claim synthetic call-N/default names as actual observed identity', () => {
    const missing = response([{ type: 'block-start', index: 91, blockType: 'tool-call' }, { type: 'finish', reason: { kind: 'max-tokens' } }])
    expect(cold(missing.response).retainedToolCalls).toEqual([{ blockOrdinal: 0, id: null, name: null, arguments: '' }])
    const noName = response([call(12, 'observed-id', undefined, '{"x":1}'), { type: 'finish', reason: { kind: 'tool-calls' } }])
    expect(noName.endKind).toBe('complete'); expect(cold(noName.response).replayMessage).toBeNull()
    expect(JSON.stringify(noName)).not.toContain('call-12')
  })

  it('keeps actual tool evidence when an independent non-tool block cannot be assembled', () => {
    for (const blockType of ['file', 'image', 'tool-addition'] as const) for (const ending of ['error', 'cancelled', 'max'] as const) {
      const chunks: StreamChunk[] = [call(9, 'real-partial-id', 'real-name', '{'), { type: 'block-start', index: 1, blockType }]
      if (ending === 'max') chunks.push({ type: 'finish', reason: { kind: 'max-tokens' } })
      const result = response(chunks, ending === 'max' ? { kind: 'complete' } : { kind: ending, error: new Error('interrupted') })
      const saved = cold(result.response)
      expect(saved.assembledResponse).toBeNull()
      expect(saved.retainedToolCalls).toEqual([{ blockOrdinal: 0, id: 'real-partial-id', name: 'real-name', arguments: '{' }])
      expect(saved.replayMessage).toBeNull()
      expect(maintenanceResponseBlocks(saved)).toBeNull()
      expect(result.endKind).toBe(ending === 'max' ? 'complete' : ending)
    }
    // Conversely, an incomplete tool with no metadata must not erase actual non-tool output.
    const partialTool = cold(response([{ type: 'text-delta', index: 90, text: 'real non-tool body' },
      { type: 'block-start', index: 2, blockType: 'tool-call' }], { kind: 'error', error: new Error('closed') }).response)
    expect(partialTool.assembledResponse).toEqual([{ type: 'text', text: 'real non-tool body' }])
    expect(partialTool.retainedToolCalls).toEqual([{ blockOrdinal: 1, id: null, name: null, arguments: '' }])
    const unavailableTools = cold({ ...partialTool, retainedToolCalls: null })
    expect(unavailableTools.assembledResponse).toEqual(partialTool.assembledResponse)
    expect(unavailableTools.retainedToolCalls).toBeNull()
  })

  it('uses completed block values without counting preceding delta fragments twice', () => {
    const result = response([{ type: 'text-delta', index: 9, text: 'prefix' }, { type: 'block-end', index: 9, block: { type: 'text', text: 'prefix whole' } },
      call(3, 'delta-id', 'fn', '{"x":'), { type: 'block-end', index: 3, block: { type: 'tool-call', id: ToolCallId('final-id'), name: 'fn', arguments: '{"x":2}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } }])
    const saved = cold(result.response)
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'prefix whole' }])
    expect(saved.retainedToolCalls).toEqual([{ blockOrdinal: 1, id: 'final-id', name: 'fn', arguments: '{"x":2}' }])
  })

  it('fixes incoming chunks/route before caller mutation and has one-shot computation ownership', () => {
    const actualRoute = { ...route }, assembler = new MaintenanceResponseAssembler(actualRoute)
    const chunk: StreamChunk = { type: 'text-delta', index: 1, text: 'fixed' }
    assembler.push({ time: 3, chunk }); chunk.text = 'mutated'; actualRoute.model = 'later'
    assembler.push({ time: 4, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    const result = assembler.finish({ kind: 'complete' }, true), fixed = readMaintenanceResponse(result.response)
    expect(fixed.assembledResponse).toEqual([{ type: 'text', text: 'fixed' }]); expect(fixed.replayMessage?.source).toMatchObject(route)
    expect(chunk.text).toBe('mutated'); expect(Object.isFrozen(actualRoute)).toBe(false)
    expect(() => assembler.push({ time: 5, chunk })).toThrow('already completed')
    expect(() => assembler.finish({ kind: 'complete' }, true)).toThrow('already completed')
  })

  it('rejects protocol-invalid normal tool finishes without fabricating a replay', () => {
    for (const chunks of [
      [call(0, 'c', 'fn', '{}'), { type: 'finish', reason: { kind: 'stop' } }],
      [{ type: 'text-delta', index: 0, text: 'x' }, { type: 'finish', reason: { kind: 'tool-calls' } }],
      [{ type: 'finish', reason: { kind: 'stop' } }, { type: 'finish', reason: { kind: 'stop' } }],
    ] satisfies StreamChunk[][]) {
      const result = response(chunks)
      expect(result.endKind).toBe('error'); expect(cold(result.response).replayMessage).toBeNull()
      expect(cold(result.response).streamOutcome.error?.code).toBe('TRANSPORT')
    }
  })

  it('strictly rejects old formats, wrong/null-present outcome values, ordinal corruption and synthesized replay IDs', () => {
    const value = response([call(2, 'real', 'fn', '{}'), { type: 'text-delta', index: 1, text: 'body' }, { type: 'finish', reason: { kind: 'tool-calls' } }]).response
    const bad = [
      { ...value, assembledResponse: 'old raw string' }, { ...value, assembledResponse: { text: 'old shape' } },
      { ...value, streamOutcome: { finish: null } }, { ...value, streamOutcome: { usage: null } },
      { ...value, streamOutcome: { finish: { kind: 'stop', replayState: {} } } },
      { ...value, retainedToolCalls: [{ blockOrdinal: 2, id: 'real', name: 'fn', arguments: '{}' }] },
      { ...value, retainedToolCalls: [{ blockOrdinal: 0, id: 'real', name: 'fn', arguments: '{}' }, { blockOrdinal: 0, id: 'other', name: 'fn', arguments: '{}' }] },
      { ...value, retainedToolCalls: [{ blockOrdinal: -1, id: 'real', name: 'fn', arguments: '{}' }] },
      { ...value, retainedToolCalls: [{ blockOrdinal: 0, id: null, name: 'fn', arguments: '{}' }] },
      { ...value, retainedToolCalls: [{ blockOrdinal: 0, id: 'invented', name: 'fn', arguments: '{}' }] },
      { ...value, assembledResponse: [{ type: 'tool-call', id: 'real', name: 'fn', arguments: '{}' }] },
      { ...value, retainedToolCalls: [{ blockOrdinal: 0, id: 'real', name: 'fn', arguments: '{}', replayState: {} }] },
      { ...value, streamOutcome: { finish: { kind: 'stop' } }, replayMessage: null },
    ]
    for (const damaged of bad) expect(() => readMaintenanceResponse(damaged)).toThrow()
    expect(() => prepareMaintenanceResponse({ ...value, missing: undefined })).toThrow('lossless JSON')
    expect(() => response([{ type: 'text-delta', index: 1, text: 'x' }, { type: 'reasoning-delta', index: 1, text: 'changed type' }])).toThrow('changed a block type')
  })

  it('keeps independent unavailable columns and merges long legal response arrays without argument spreading', () => {
    const unavailable = { streamOutcome: {}, assembledResponse: null, retainedToolCalls: null, replayMessage: null }
    expect(maintenanceResponseBlocks(readMaintenanceResponse(unavailable))).toBeNull()
    expect(readMaintenanceResponse({ ...unavailable, assembledResponse: [] }).retainedToolCalls).toBeNull()
    const length = 131_073, value = { streamOutcome: { finish: { kind: 'max-tokens' } },
      assembledResponse: Array.from({ length }, () => ({ type: 'text', text: '' })), retainedToolCalls: [
        { blockOrdinal: length, id: null, name: null, arguments: '{' },
      ], replayMessage: null }
    const merged = maintenanceResponseBlocks(readMaintenanceResponse(value))!
    expect(merged).toHaveLength(length + 1); expect(merged.at(-1)).toEqual(value.retainedToolCalls[0])
  })

  it('uses the last public usage and keeps missing, known zero and omitted caches distinct after cold read', () => {
    for (const usage of [undefined, { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 7, outputTokens: 4, cacheReadTokens: 0 },
      { inputTokens: 7, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 }]) {
      const chunks: StreamChunk[] = [{ type: 'text-delta', index: 1, text: 'actual text' }]
      if (usage !== undefined) {
        chunks.push({ type: 'usage', usage: { inputTokens: 999, outputTokens: 888 } })
        chunks.push({ type: 'usage', usage })
      }
      chunks.push({ type: 'finish', reason: { kind: 'stop' } })
      const result = response(chunks), saved = cold(result.response)
      expect(result.endKind).toBe('complete')
      expect(saved.streamOutcome).toEqual({ finish: { kind: 'stop' }, ...(usage === undefined ? {} : { usage }) })
      expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'actual text' }])
      expect(saved.replayMessage).not.toBeNull()
      if (usage !== undefined) expect(Object.isFrozen(saved.streamOutcome.usage)).toBe(true)
    }
  })

  it('keeps legitimate duplicate public occurrences and copies without a lineage protocol', () => {
    const chunk: StreamChunk = { type: 'text-delta', index: 1, text: 'repeat ' }
    const result = response([chunk, { ...chunk }, structuredClone(chunk), chunk, { type: 'finish', reason: { kind: 'stop' } }])
    const saved = cold(result.response)
    expect(result.endKind).toBe('complete')
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'repeat '.repeat(4) }])
    expect(saved.streamOutcome).toEqual({ finish: { kind: 'stop' } })
    expect(maintenanceResponseBlocks(saved)).toEqual(saved.assembledResponse)
  })

  it.each(['error', 'cancelled', 'max', 'missing-terminal'] as const)('retains actual %s partial material and original diagnosis without inventing provider evidence', kind => {
    const chunks: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'observed' }]
    if (kind === 'max') chunks.push({ type: 'finish', reason: { kind: 'max-tokens' } })
    const termination = kind === 'error' || kind === 'cancelled'
      ? { kind, error: { code: 'ORIGINAL_NETWORK_ERROR' } } : { kind: 'complete' as const }
    const result = response(chunks, termination), saved = cold(result.response)
    expect(result.endKind).toBe(kind === 'max' ? 'complete' : kind === 'cancelled' ? 'cancelled' : 'error')
    expect(saved.streamOutcome.error?.code).toBe(kind === 'max' ? undefined : kind === 'missing-terminal' ? 'TRANSPORT' : 'ORIGINAL_NETWORK_ERROR')
    expect(Object.hasOwn(saved.streamOutcome, 'usage')).toBe(false)
    expect(saved.assembledResponse).toEqual([{ type: 'text', text: 'observed' }])
    expect(saved.retainedToolCalls).toEqual([])
    expect(saved.replayMessage).toBeNull()
  })

  it('rejects removed private evidence fields and malformed usage instead of treating them as unknown', () => {
    const base = response([{ type: 'finish', reason: { kind: 'stop' } }]).response
    for (const responseEvidence of [null, {}, { lineage: 'unknown', providerUsage: null },
      { lineage: 'unknown', providerUsage: { inputTokens: 0, outputTokens: 0 } }])
      expect(() => prepareMaintenanceResponse({ ...base, streamOutcome: { responseEvidence } })).toThrow()
    expect(() => prepareMaintenanceResponse({ ...base, streamOutcome: { providerUsageDifference: null } })).toThrow()
    for (const usage of [null, {}, { inputTokens: -1, outputTokens: 0 },
      { inputTokens: 0, outputTokens: 0, secret: true }])
      expect(() => prepareMaintenanceResponse({ ...base, streamOutcome: { usage } })).toThrow()
  })
})

it('retains the fitted DSH completion cap on cold replay and rejects invalid cap evidence', () => {
  const reason = { kind: 'max-tokens', maxTokens: 2048 } as const
  const saved = response([{ type: 'finish', reason }]).response
  expect(cold(saved).streamOutcome.finish).toEqual(reason)
  for (const maxTokens of [0, -1, 1.1, '2048', Number.MAX_SAFE_INTEGER + 1]) {
    const streamOutcome = { ...saved.streamOutcome, finish: { ...reason, maxTokens } }
    expect(() => cold({ ...saved, streamOutcome })).toThrow('Invalid maxTokens')
  }
})
