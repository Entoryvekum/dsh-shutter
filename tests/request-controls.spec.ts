import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { createDeveloperMessage, MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { ContextMeter } from '../src/measurement/context-meter.js'
import {
  captureRequestControls, fixMeterSource, createRequestControlOverrides, fixRequestControlSource, historicalRequestControls,
  nativeRequestControls, parseRequestControlOverrides, partitionRequestControlOverrides, readCallRequestControlOverrides, restoreRequestControls,
} from '../src/call/request-controls.js'
import type { RequestControls, StoredCallControlSource } from '../src/call/request-controls.js'
import type { FixedSourceControls, FixedSourceRequestControls } from '../src/call/request-controls.js'
import { canonicalJson } from '../src/storage/core/canonical-json.js'

const options = nativeArtifacts.meter
const tool: ToolSchema = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const emptyHistory: ToolHistory = { tools: [], updates: [] }
const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
function ordinary(): FixedSourceControls {
  const declaration = structuredClone(tool)
  const loggedHeader = { config: { provider: 'route', model: 'old-model', reasoningEffort: ReasoningEffortId('high'),
    maxTokens: 4096, temperature: 0.2, stop: ['DONE'] }, adapterDefaults: { reasoningEffort: true as const, maxTokens: true as const }, tools: [declaration] }
  const loggedToolHistory: ToolHistory = { tools: [declaration], updates: [] }
  return { request: { ...loggedHeader.config, tools: [declaration], toolHistory: loggedToolHistory }, loggedHeader, loggedToolHistory }
}
const decoded = (source: FixedSourceControls) => restoreRequestControls(source, createRequestControlOverrides(source))

describe('minimal historical request-control differences', () => {
  it('restores resolved historical defaults without storing any dictionary or duplicating route identity', () => {
    const source = ordinary(), before = JSON.stringify(source)
    const otherRoute = { ...source, request: { ...source.request, provider: 'different-route', model: 'new-model' } }
    expect(createRequestControlOverrides(source)).toBeNull()
    expect(createRequestControlOverrides(otherRoute)).toBeNull()
    expect(parseRequestControlOverrides(null)).toBeNull()
    expect(decoded(source)).toEqual(captureRequestControls(source.request))
    expect(decoded(source)).toMatchObject({ reasoningEffort: 'high', maxTokens: 4096 })
    expect(Object.keys(decoded(source))).not.toEqual(expect.arrayContaining(['provider', 'model', 'adapterDefaults']))
    expect(JSON.stringify(source)).toBe(before)
    expect(Object.isFrozen(source.request)).toBe(false)
  })

  it('records only genuine changed values and explicit removals, including removal of historical tools', () => {
    const source = ordinary(), { temperature: _temperature, tools: _tools, ...rest } = source.request
    const actual = { ...source, request: { ...rest, maxTokens: 8192 } }, overrides = createRequestControlOverrides(actual)
    expect(overrides).toBe('{"set":{"maxTokens":8192},"omit":["temperature","tools"]}')
    expect(overrides).not.toContain('parameters')
    expect(decoded(actual)).toEqual(captureRequestControls(actual.request))
    expect(Object.hasOwn(decoded(actual), 'temperature')).toBe(false)
    expect(Object.hasOwn(decoded(actual), 'tools')).toBe(false)
  })

  it('preserves explicit empty tools/stop and system/purpose without inventing history defaults', () => {
    const source: FixedSourceControls = { loggedHeader: undefined, loggedToolHistory: emptyHistory,
      request: { provider: 'route', model: 'model', tools: [], stop: [], system: '', purpose: 'compaction', toolHistory: emptyHistory } }
    const overrides = createRequestControlOverrides(source), controls = decoded(source)
    expect(overrides).toBe('{"set":{"stop":[],"purpose":"compaction","system":"","tools":[]},"omit":[]}')
    expect(controls).toEqual({ stop: [], purpose: 'compaction', system: '', tools: [], toolHistory: emptyHistory })
    expect(nativeRequestControls(controls)).toEqual({ tools: [], toolHistory: emptyHistory, system: '' })
    expect(nativeRequestControls({})).toEqual({ tools: [] })
    expect(Object.hasOwn(nativeRequestControls({}), 'toolHistory')).toBe(false)
  })

  it('persists only the local effort difference without changing actual adapter controls', () => {
    const source=ordinary()
    const request={...source.request,reasoningEffort:ReasoningEffortId('extended')}
    const actual=fixMeterSource(request,source)
    expect(decoded(actual)).toMatchObject({reasoningEffort:'extended',meterEffort:'high'})
    expect(nativeRequestControls(decoded(actual)).reasoningEffort).toBe('high')
    const mapping={models:{'old-model':{extended:'low',high:'max',max:'none'}},
      providers:{route:{'old-model':{extended:'minimal'}}}} as const
    for (const [raw,expected] of [['extended','minimal'],['high','max'],['none','none'],['other','high']] as const) {
      const fixed=fixMeterSource({...request,reasoningEffort:ReasoningEffortId(raw)},source,mapping)
      const parts=partitionRequestControlOverrides(createRequestControlOverrides(fixed))
      expect(parts.controlOverrides).toBeNull()
      const overrides=readCallRequestControlOverrides({kind:'maintenance',generationOptions:{scalarOverrides:parts.scalarOverrides}})
      const controls=restoreRequestControls(source,overrides)
      expect(controls.reasoningEffort).toBe(raw)
      expect(nativeRequestControls(controls).reasoningEffort).toBe(expected)
    }
    const {reasoningEffort:_,...omitted}=request
    expect(nativeRequestControls(decoded(fixMeterSource(omitted,source,mapping)))).not.toHaveProperty('reasoningEffort')
    expect(()=>restoreRequestControls(source,'{"set":{},"omit":[],"meterEffort":"high"}')).toThrow('distinct')
    expect(()=>readCallRequestControlOverrides({kind:'maintenance',generationOptions:{controlOverrides:'{"set":{},"omit":[],"meterEffort":"low"}'}})).toThrow('partition')
  })

  it('distinguishes omitted active-only history and restores the explicit logged series on the real renderer', async () => {
    const added: ToolSchema = { name: 'write', description: 'Write', parameters: { type: 'object' } }
    const update = createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'write' }] })
    const loggedToolHistory: ToolHistory = { tools: [tool], updates: [{ messageId: update.id, additions: [added] }] }
    const loggedHeader = { config: { provider: 'route', model: 'model' }, tools: [tool, added] }
    const activeOnly: FixedSourceControls = { loggedHeader, loggedToolHistory,
      request: { ...loggedHeader.config, tools: loggedHeader.tools } }
    const series: FixedSourceControls = { ...activeOnly, request: { ...activeOnly.request, toolHistory: loggedToolHistory } }
    expect(createRequestControlOverrides(activeOnly)).toBe('{"set":{},"omit":["toolHistory"]}')
    expect(createRequestControlOverrides(series)).toBeNull()
    const active = decoded(activeOnly), historical = decoded(series)
    expect(Object.hasOwn(active, 'toolHistory')).toBe(false)
    expect(historical.toolHistory).toEqual(loggedToolHistory)
    const messages = [user('before update'), update, user('after update')], meter = new ContextMeter(options)
    try {
      const result = await meter.inspect({ inputs: [
        { id: 'series', context: { ...nativeRequestControls(historical), messages }, blocks: [] },
        { id: 'actual', context: { tools: [tool, added], toolHistory: loggedToolHistory, messages }, blocks: [] },
      ], comparisons: [{ id: 'restored', left: 'series', right: 'actual' }] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
    } finally { await meter.dispose() }
  })

  it('retains the resolved effort after an override and measures it on the actual full input', async () => {
    const source = ordinary(), actual = { ...source, request: { ...source.request, reasoningEffort: ReasoningEffortId('none') } }
    expect(createRequestControlOverrides(actual)).toBe('{"set":{"reasoningEffort":"none"},"omit":[]}')
    const messages = [user('effort affects the real template')], meter = new ContextMeter(options)
    try {
      const result = await meter.inspect({ inputs: [
        { id: 'restored', context: { ...nativeRequestControls(decoded(actual)), messages }, blocks: [] },
        { id: 'actual', context: { ...nativeRequestControls(captureRequestControls(actual.request)), messages }, blocks: [] },
        { id: 'historical', context: { ...nativeRequestControls(historicalRequestControls(source)), messages }, blocks: [] },
      ], comparisons: [{ id: 'actual', left: 'restored', right: 'actual' }] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.inputs[0]!.inputHash).not.toBe(result.inputs[2]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
    } finally { await meter.dispose() }
  })

  it('persists schema ordering inside opaque JSON text and restores the exact encoding, not merely its length', async () => {
    const original: ToolSchema = { name: 'read', description: 'Read', parameters: { type: 'object', properties: {
      zebra: { type: 'string', description: 'last alphabet' }, alpha: { type: 'integer', description: 'first alphabet' },
    }, required: ['zebra', 'alpha'] } }
    const sorted = JSON.parse(canonicalJson(original)) as ToolSchema
    const source: FixedSourceControls = { loggedHeader: { config: { provider: 'route', model: 'model' }, tools: [sorted] },
      loggedToolHistory: { tools: [sorted], updates: [] }, request: { provider: 'route', model: 'model', tools: [original] } }
    const before = JSON.stringify(source), overrides = createRequestControlOverrides(source)
    expect(typeof overrides).toBe('string')
    expect(parseRequestControlOverrides(overrides)).toEqual({ set: { tools: [original] }, omit: ['toolHistory'] })
    const persisted: unknown = JSON.parse(canonicalJson(overrides)) // The actual SQL JSON layer may canonicalize the outer value.
    if (typeof persisted !== 'string') throw new Error('Fixture must retain current text format')
    const restored = restoreRequestControls(source, persisted)
    expect(JSON.stringify(restored.tools)).toBe(JSON.stringify([original]))
    const messages = [user('use schema')], meter = new ContextMeter(options)
    try {
      const result = await meter.inspect({ inputs: [
        { id: 'actual', context: { ...nativeRequestControls(captureRequestControls(source.request)), messages }, blocks: [] },
        { id: 'restored', context: { ...nativeRequestControls(restored), messages }, blocks: [] },
        { id: 'sorted', context: { ...nativeRequestControls(historicalRequestControls(source)), messages }, blocks: [] },
      ], comparisons: [{ id: 'restored', left: 'actual', right: 'restored' }, { id: 'sorted', left: 'actual', right: 'sorted' }] })
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.inputs[0]!.inputTokens).toBe(result.inputs[2]!.inputTokens)
      expect(result.inputs[0]!.inputHash).not.toBe(result.inputs[2]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
      expect(result.comparisons[1]!.firstDifferenceTokens).toBeLessThan(result.inputs[0]!.inputTokens)
      expect(JSON.stringify(source)).toBe(before)
    } finally { await meter.dispose() }
  })

  it('detaches and deep-freezes before any resolver can reenter or a caller can mutate the original', () => {
    const source = ordinary(), fixed = fixRequestControlSource(source.request), controls = captureRequestControls(fixed)
    const delta = createRequestControlOverrides(source), before = JSON.stringify(fixed)
    source.request.tools![0]!.parameters.changed = true
    source.request.stop!.push('new stop')
    expect(JSON.stringify(fixed)).toBe(before)
    expect(Object.isFrozen(fixed.tools![0]!.parameters)).toBe(true)
    expect(Object.isFrozen(controls.stop)).toBe(true)
    expect(() => { controls.stop!.push('should fail') }).toThrow(TypeError)
    expect(delta).toBeNull()
    const a = fixRequestControlSource(fixed), b = fixRequestControlSource(fixed)
    expect(a).toEqual(b); expect(a).not.toBe(b)
    expect(Object.hasOwn(a, 'activityId')).toBe(false)
  })

  it('keeps captured controls fixed when an attachment resolver reenters and mutates their original source', async () => {
    const source = ordinary(), fixed = fixRequestControlSource(source.request), native = nativeRequestControls(captureRequestControls(fixed))
    const expected = structuredClone(native), file: FileBlock = { type: 'file', attachment: {
      attachmentId: `sha256:${'a'.repeat(64)}` as FileBlock['attachment']['attachmentId'], name: 'controls.txt', bytes: 12,
    } }
    let resolutions = 0
    const meter = new ContextMeter(options, () => {
      resolutions++
      source.request.tools![0]!.parameters.changedByResolver = true
      source.request.stop!.push('reentered')
      return 'resolved file'
    })
    try {
      const result = await meter.inspect({ inputs: [
        { id: 'fixed', context: { ...native, messages: [{ role: 'user', content: [file] }] }, blocks: [] },
        { id: 'oracle', context: { ...expected, messages: [user('resolved file')] }, blocks: [] },
      ], comparisons: [{ id: 'same', left: 'fixed', right: 'oracle' }] })
      expect(resolutions).toBe(1)
      expect(result.inputs[0]!.inputHash).toBe(result.inputs[1]!.inputHash)
      expect(result.comparisons[0]!.firstDifferenceTokens).toBe(result.inputs[0]!.inputTokens)
      expect(JSON.stringify(fixed.tools)).not.toContain('changedByResolver')
    } finally { await meter.dispose() }
  })

  it('uses only explicit same-prefix sources and never falls back to an incomplete or malformed header', () => {
    expect(() => historicalRequestControls({ loggedToolHistory: emptyHistory } as FixedSourceControls)).toThrow('source')
    expect(() => historicalRequestControls({ loggedHeader: undefined } as FixedSourceControls)).toThrow('source')
    for (const header of [{}, { config: {} }, { config: { provider: 'route', model: 'model' }, tools: [] },
      { config: { provider: 'route', model: 'model' }, adapterDefaults: {} },
      { config: { provider: 'route', model: 'model' }, adapterDefaults: { maxTokens: false } }]) {
      expect(() => historicalRequestControls({ loggedHeader: header, loggedToolHistory: emptyHistory } as unknown as FixedSourceControls)).toThrow()
    }
    let reads = 0
    const callback = Object.defineProperty({ loggedToolHistory: emptyHistory }, 'loggedHeader', { enumerable: true, get() { reads++; return undefined } })
    expect(() => historicalRequestControls(callback as FixedSourceControls)).toThrow('not data')
    expect(reads).toBe(0)
  })

  it('rejects malformed, conflicting, unsupported or old payloads instead of supplying defaults', () => {
    const invalid: unknown[] = [undefined, {}, { set: {}, omit: [] }, '', 'null', '[]', '{"set":{},"omit":[]}',
      '{"set":{"tools":[]},"omit":["tools"]}', '{"set":{},"omit":["tools","tools"]}',
      '{"set":{},"omit":["provider"]}', '{"set":{"messages":[]},"omit":[]}',
      '{"set":{"temperature":1,"temperature":2},"omit":[]}', '{"set":{"stop":[null]},"omit":[]}',
      '{"set":{"system":"\\ud800"},"omit":[]}', '{"set":{"maxTokens":1e999},"omit":[]}',
      '{"set":{"toolHistory":{"tools":[],"updates":[{"messageId":"m","additions":[],"extra":true}]}},"omit":[]}']
    for (const payload of invalid) expect(() => parseRequestControlOverrides(payload)).toThrow()
    const source = ordinary()
    expect(() => restoreRequestControls(source, '{"set":{"maxTokens":4096},"omit":[]}')).toThrow('redundantly')
    expect(() => restoreRequestControls(source, '{"set":{},"omit":["system"]}')).toThrow('omits no historical')
  })

  it('validates the complete source vocabulary before SourceIntake exposes immutable controls', () => {
    const base = { provider: 'route', model: 'model' }, cyclic: unknown[] = []; cyclic.push(cyclic)
    let reads = 0
    const callback = Object.defineProperty({ ...base }, 'system', { enumerable: true, get() { reads++; return 'not data' } })
    const invalid = [null, [], {}, { ...base, messages: [] }, { ...base, signal: null }, { ...base, sessionId: 's' },
      { ...base, unknown: 1 }, { ...base, temperature: undefined }, { ...base, maxTokens: Infinity },
      { ...base, temperature: -0 }, { ...base, tools: cyclic }, callback, { ...base, stop: ['\ud800'] },
      { ...base, toolHistory: { tools: [], updates: [{ messageId: MessageId('m'), additions: [], extra: true }] } }]
    for (const source of invalid) expect(() => fixRequestControlSource(source as FixedSourceRequestControls)).toThrow()
    expect(reads).toBe(0)
    const controls: RequestControls = { system: 'one shot', temperature: 0.3, maxTokens: 1024, purpose: 'auxiliary-purpose' }
    expect(nativeRequestControls(controls)).toEqual({ tools: [], system: 'one shot' })
  })

  it('partitions one exact delta into scalar generation and tool-input slots and restores either call kind', () => {
    const source = ordinary(), { temperature: _temperature, toolHistory: _history, ...rest } = source.request
    const actual: FixedSourceControls = { ...source, request: { ...rest, reasoningEffort: ReasoningEffortId('none'),
      system: 'one-shot control', purpose: 'compaction', tools: [] } }
    const full = createRequestControlOverrides(actual), parts = partitionRequestControlOverrides(full)
    expect(parts).toEqual({
      scalarOverrides: '{"set":{"reasoningEffort":"none","purpose":"compaction","system":"one-shot control"},"omit":["temperature"]}',
      controlOverrides: '{"set":{"tools":[]},"omit":["toolHistory"]}',
    })
    expect(Object.isFrozen(parts)).toBe(true)
    const foreground = readCallRequestControlOverrides({ kind: 'foreground',
      generationOptions: { scalarOverrides: parts.scalarOverrides }, inputOverride: { controlOverrides: parts.controlOverrides } })
    const maintenance = readCallRequestControlOverrides({ kind: 'maintenance',
      generationOptions: { scalarOverrides: parts.scalarOverrides, controlOverrides: parts.controlOverrides } })
    expect(foreground).toBe(full); expect(maintenance).toBe(full)
    expect(restoreRequestControls(source, foreground)).toEqual(captureRequestControls(actual.request))
    expect(restoreRequestControls(source, maintenance)).toEqual(captureRequestControls(actual.request))
    expect(JSON.stringify(parts)).not.toContain('4096')
    expect(JSON.stringify(parts)).not.toContain('provider')
    expect(JSON.stringify(parts)).not.toContain('model')
  })

  it('uses absent narrow slots for no delta and keeps scalar-only/tool-only deletions separate', () => {
    expect(partitionRequestControlOverrides(null)).toEqual({ scalarOverrides: null, controlOverrides: null })
    expect(readCallRequestControlOverrides({ kind: 'foreground', generationOptions: {}, inputOverride: null })).toBeNull()
    expect(readCallRequestControlOverrides({ kind: 'maintenance', generationOptions: {} })).toBeNull()
    const source = ordinary(), { stop: _stop, ...withoutStop } = source.request, { tools: _tools, ...withoutTools } = source.request
    const scalar = partitionRequestControlOverrides(createRequestControlOverrides({ ...source, request: withoutStop }))
    const toolOnly = partitionRequestControlOverrides(createRequestControlOverrides({ ...source, request: withoutTools }))
    expect(scalar.controlOverrides).toBeNull(); expect(toolOnly.scalarOverrides).toBeNull()
    expect(readCallRequestControlOverrides({ kind: 'foreground', generationOptions: { scalarOverrides: scalar.scalarOverrides }, inputOverride: null }))
      .toBe('{"set":{},"omit":["stop"]}')
    expect(readCallRequestControlOverrides({ kind: 'maintenance', generationOptions: { controlOverrides: toolOnly.controlOverrides } }))
      .toBe('{"set":{},"omit":["tools"]}')
  })

  it('extracts only the explicit foreground control slot and leaves message validation to its real-input reader', () => {
    const controlOverrides = '{"set":{"tools":[]},"omit":[]}'
    // This is intentionally opaque to the controls reader, not a claimed accepted message diff.
    const inputOverride = { messages: { opaqueMessageReaderInput: true }, controlOverrides }, before = JSON.stringify(inputOverride)
    expect(readCallRequestControlOverrides({ kind: 'foreground', generationOptions: {}, inputOverride })).toBe(controlOverrides)
    expect(readCallRequestControlOverrides({ kind: 'foreground', generationOptions: {}, inputOverride: { messages: inputOverride.messages } })).toBeNull()
    expect(JSON.stringify(inputOverride)).toBe(before)
    expect(Object.isFrozen(inputOverride)).toBe(false)
  })

  it('keeps schema spelling through both narrow stored slots and their outer SQL JSON encoding', () => {
    const schema: ToolSchema = { name: 'ordered', description: 'actual order', parameters: { properties: {
      zebra: { type: 'string' }, alpha: { type: 'number' },
    } } }
    const source = ordinary(), actual = { ...source, request: { ...source.request, tools: [schema] } }
    const full = createRequestControlOverrides(actual), parts = partitionRequestControlOverrides(full)
    const generationOptions: unknown = JSON.parse(canonicalJson({})), inputOverride: unknown = JSON.parse(canonicalJson({ controlOverrides: parts.controlOverrides }))
    const read = readCallRequestControlOverrides({ kind: 'foreground', generationOptions, inputOverride })
    expect(read).toBe(full)
    expect(JSON.stringify(restoreRequestControls(source, read).tools)).toBe(JSON.stringify([schema]))
    expect(partitionRequestControlOverrides(full)).toEqual(parts)
  })

  it('rejects wrong containers, misplaced families and redundant empty slots through the sole codec', () => {
    const scalar = '{"set":{"system":"one-shot"},"omit":[]}', tool = '{"set":{"tools":[]},"omit":[]}'
    const invalid: StoredCallControlSource[] = [
      { kind: 'foreground', generationOptions: scalar, inputOverride: null },
      { kind: 'foreground', generationOptions: null, inputOverride: null },
      { kind: 'foreground', generationOptions: { temperature: 1 }, inputOverride: null },
      { kind: 'foreground', generationOptions: { scalarOverrides: null }, inputOverride: null },
      { kind: 'foreground', generationOptions: { scalarOverrides: { set: {}, omit: [] } }, inputOverride: null },
      { kind: 'foreground', generationOptions: { scalarOverrides: tool }, inputOverride: null },
      { kind: 'foreground', generationOptions: { controlOverrides: tool }, inputOverride: null },
      { kind: 'foreground', generationOptions: {}, inputOverride: tool },
      { kind: 'foreground', generationOptions: {}, inputOverride: [] },
      { kind: 'foreground', generationOptions: {}, inputOverride: undefined },
      { kind: 'foreground', generationOptions: {}, inputOverride: { scalarOverrides: scalar } },
      { kind: 'foreground', generationOptions: {}, inputOverride: { controlOverrides: scalar } },
      { kind: 'foreground', generationOptions: {}, inputOverride: { controlOverrides: null } },
      { kind: 'maintenance', generationOptions: { controlOverrides: scalar } },
      { kind: 'maintenance', generationOptions: { scalarOverrides: tool } },
      { kind: 'maintenance', generationOptions: { scalarOverrides: undefined } },
      { kind: 'maintenance', generationOptions: { controlOverrides: '{"set":{},"omit":[]}' } },
    ]
    for (const input of invalid) expect(() => readCallRequestControlOverrides(input)).toThrow()
    expect(() => readCallRequestControlOverrides({ kind: 'maintenance', generationOptions: {}, inputOverride: null } as unknown as StoredCallControlSource)).toThrow()
    expect(() => readCallRequestControlOverrides({ kind: 'other', generationOptions: {} } as unknown as StoredCallControlSource)).toThrow()
    let reads = 0
    const callback = Object.defineProperty({ kind: 'maintenance' }, 'generationOptions', { enumerable: true, get() { reads++; return {} } })
    expect(() => readCallRequestControlOverrides(callback as StoredCallControlSource)).toThrow('not data')
    expect(reads).toBe(0)
  })
})
