import { modelSurfaceFixture } from './model-surface-fixture.js'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { defaultArtifactPaths } from '../src/artifacts.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { nativeResult } from '../src/runtime/native-result.js'
import { RuntimeSourceWindow } from '../src/runtime/source-window.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityId, rawSeq } from '../src/storage/primitives.js'
import { fixedOriginalHistoryFixture } from './fixed-original-history-fixture.js'

const route = { provider: 'window-test', model: 'fixed' }

it('retains an earlier real call across an end until its actual result range is accepted', async () => {
  const f = fixedOriginalHistoryFixture(), meter = new ContextMeter(defaultArtifactPaths().meter)
  const call = f.append(createAssistantMessage({ source: route, content: [{ type: 'tool-call',
    id: ToolCallId('cross-block'), name: 'read', arguments: '{}' }] }))
  const window = new RuntimeSourceWindow(f.events, 0, meter)
  try {
    const result = f.append(createToolResultMessage({ callId: ToolCallId('cross-block'),
      isError: false, content: [{ type: 'text', text: 'actual result in the later block' }] }))
    window.observe(result)
    expect(window.earlierCalls([result])).toEqual([call])
    expect(window.earlierCalls([call, result])).toEqual([])
    window.acceptEnd(call.seq)
    expect(window.earlierCalls([result])).toEqual([call])
    window.acceptEnd(result.seq)
    expect(window.hasToolCall('cross-block')).toBe(true)
    expect(window.hasToolCall('unused')).toBe(false)
    expect(window.earlierCalls([result])).toEqual([])
    const ref = { seq: rawSeq(result.seq), eventType: result.type,
      eventHash: canonicalJsonHash(result).hash, activityId: activityId(10) }
    expect(window.original(ref)).toBe(result)
    expect(() => window.original({ ...ref, eventHash: canonicalJsonHash(call).hash })).toThrow(
      'complete accepted raw fact',
    )
    const capture = modelSurfaceFixture(f.session)
    // Feed classification has its own lifetime; a fixed reader owns detached scalar records.
    window.projectionSources.observe(result)
    const reader = window.projectionSources.capture(capture)
    window.clear()
    expect(window.at(result.seq)).toBeUndefined()
    expect(reader(result.seq)).toMatchObject({ seq: result.seq, kind: 'ordinary' })
  } finally { window.clear(); await meter.dispose() }
})

describe('Runtime issued Native result and actual exit', () => {
  it('does not retire a fulfilled result until its distinct actual exits', async () => {
    const actual = Promise.withResolvers<void>()
    const operation = Object.assign(Promise.resolve(12), { actual: actual.promise })
    let settled = false
    const result = nativeResult(operation).then(value => { settled = true; return value })
    await Promise.resolve()
    expect(settled).toBe(false)
    actual.resolve()
    await expect(result).resolves.toBe(12)
  })

  it('preserves independent result A and actual B as the original objects', async () => {
    const a = new Error('result A'), b = new Error('actual B')
    const operation = Object.assign(Promise.reject(a), { actual: Promise.reject(b) })
    const result = await nativeResult(operation).catch(cause => cause as AggregateError)
    expect(result).toBeInstanceOf(AggregateError)
    expect(result.errors).toEqual([a, b])
    expect(result.errors[0]).toBe(a)
    expect(result.errors[1]).toBe(b)
  })

  it('keeps one identical failure without manufacturing a second error', async () => {
    const a = new Error('same actual failure')
    const operation = Object.assign(Promise.reject(a), { actual: Promise.reject(a) })
    await expect(nativeResult(operation)).rejects.toBe(a)
  })
})
