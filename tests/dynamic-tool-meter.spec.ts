import { testSession } from './test-session.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'

import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { createAssistantMessage, createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolSchema, ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { ContextMeter, toMeterInput } from '../src/measurement/context-meter.js'
import { measureFixedOriginalHistory } from '../src/measurement/fixed-original-history.js'
import { fixedOriginalHistoryFixture } from './fixed-original-history-fixture.js'

const read: ToolSchema = { name: 'read', description: 'Read', parameters: { type: 'object' } }
const search: ToolSchema = { name: 'search', description: 'Search', parameters: { type: 'object' } }
const config = { provider: 'any', model: 'fixed' }
const signal = new AbortController().signal
let meter: ContextMeter
beforeAll(() => {
  meter = new ContextMeter(nativeArtifacts.meter)
})
afterAll(async () => { await meter.dispose() })

/** Real DSH history, with request headers providing immutable schema definitions. */
function history(initial: ToolSchema[] = [read]) {
  const session = testSession(SessionId('dynamic-meter'))
  const header = (tools: ToolSchema[]) => session.append('request/header', { reason: 'change', header: { config, tools } }).seq
  header(initial)
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find evidence' }] }), { surfaceOp: 'append' })
  const change = (content: ContentBlock[], headerSeq?: SessionSeq) => {
    const message = createDeveloperMessage({ source: { kind: 'tool-registry' }, content })
    session.append('developer/message', { turn: 1, step: 1, message, ...(headerSeq === undefined ? {} : { headerSeq }) }, { surfaceOp: 'append' })
    return message
  }
  const snapshot = () => ({ messages: session.deriveMessages(), tools: session.requestHeader()!.tools ?? [], toolHistory: session.toolHistory() })
  return { session, header, change, snapshot }
}

describe('fixed DeepSeek historical tool projection', () => {
  it('activates later schemas at their own message and removes unavailable declarations without invented content', async () => {
    const f = history(), initial = f.snapshot(), initialJson = JSON.stringify(initial)
    const added = f.change([{ type: 'tool-addition', toolName: search.name }], f.header([read, search]))
    const afterAdd = f.snapshot(), projected = toMeterInput(afterAdd)
    expect(projected.tools).toEqual([{ type: 'function', ...read }, { type: 'function', ...search, defer_loading: true }])
    expect(projected.input.at(-1)).toEqual({ type: 'message', role: 'developer', content: [], tools: [{ type: 'function', ...search, defer_loading: true }] })
    f.header([read]); f.change([{ type: 'tool-removal', toolName: search.name }])
    expect(toMeterInput(f.snapshot())).toEqual(toMeterInput(initial))
    expect(await meter.countRequest(f.snapshot())).toBe(await meter.countRequest(initial))
    expect(await meter.countRequest(afterAdd)).toBeGreaterThan(await meter.countRequest(initial))
    expect(JSON.stringify(initial)).toBe(initialJson)
    expect(toMeterInput(initial).input.some(item => 'tools' in item)).toBe(false)
    expect(await meter.countRange([added])).toBe(0)
  })

  it('loads deferred definitions once and suppresses duplicate activation in the complete request', async () => {
    const deferred = { ...search, deferLoading: true as const }, f = history([read, deferred])
    const headerSeq = f.header([read, deferred])
    const added = f.change([{ type: 'tool-addition', toolName: search.name }], headerSeq)
    const first = f.snapshot()
    const duplicate = f.change([{ type: 'tool-addition', toolName: search.name }], headerSeq)
    const second = f.snapshot()
    expect(toMeterInput(second)).toEqual(toMeterInput(first))
    expect(await meter.countRange([added, duplicate], signal)).toBe(0)
    expect(await meter.countRequest(second)).toBe(await meter.countRequest(first))
  })

  it('replays and forks the exact schema cut even after a same-name definition changes', async () => {
    const f = history()
    f.change([{ type: 'tool-addition', toolName: search.name }], f.header([read, search]))
    const original = f.snapshot(), events = [...f.session.snapshotEvents()], expected = await meter.countRequest(original)
    f.change([{ type: 'tool-addition', toolName: search.name }], f.header([read, { ...search, description: 'A different schema description with more details' }]))
    for (const id of ['replay', 'fork']) {
      const session = testSession(SessionId(id), events)
      const replay = { messages: session.deriveMessages(), tools: session.requestHeader()!.tools!, toolHistory: session.toolHistory() }
      expect(toMeterInput(replay)).toEqual(toMeterInput(original))
      expect(await meter.countRequest(replay)).toBe(expected)
    }
    expect(toMeterInput(f.snapshot()).tools.find(tool => tool.name === 'search')!.description).not.toBe(search.description)
  })

  it('keeps schema-only changes out of the foreground clock and preserves following reasoning', async () => {
    const f = fixedOriginalHistoryFixture()
    const first = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find evidence' }] })
    f.append(first)
    let input = f.capture(), operation = measureFixedOriginalHistory(input, meter, signal)
    const baseline = await operation; await operation.actual; f.accept(input, baseline)
    const header = f.remember(f.session.append('request/header', { reason: 'change', header: { config, tools: [read, search] } }))
    f.remember(f.session.append('developer/message', { turn: 1, step: 1, headerSeq: header.seq,
      message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: search.name }] }) }, { surfaceOp: 'append' }))
    input = f.capture(); operation = measureFixedOriginalHistory(input, meter, signal)
    const afterSchema = await operation; await operation.actual
    expect(afterSchema.tokens).toBe(baseline.tokens); f.accept(input, afterSchema)
    const answer = createAssistantMessage({ source: config, content: [{ type: 'reasoning', text: 'distinct reasoning to preserve' }, { type: 'text', text: 'evidence' }] })
    f.append(answer)
    operation = measureFixedOriginalHistory(f.capture(), meter, signal)
    expect((await operation).tokens).toBe(await meter.countRange([first, answer])); await operation.actual
    expect(await meter.countRange([answer])).toBeGreaterThan(await meter.countRange([{ ...answer, content: [answer.content[1]!] }]))
  })
})
