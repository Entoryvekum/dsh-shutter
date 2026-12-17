import { describe, expect, it } from 'vitest'
import type { MeterItem } from '../src/measurement/types.js'
import { ConversionBoundary } from '../src/measurement/conversion-boundary.js'

const message = (role: 'user' | 'assistant'): MeterItem => ({ type: 'message', role, content: [{ type: 'input_text', text: role }] })
const call = (call_id: string): MeterItem => ({ type: 'function_call', call_id, name: 'read', arguments: '{}' })
const result = (call_id: string): MeterItem => ({ type: 'function_call_output', call_id, output: [{ type: 'input_text', text: 'result' }] })

describe('ConversionBoundary', () => {
  it('publishes only stable role boundaries and advances K1 with K2', () => {
    const tracker = new ConversionBoundary()
    tracker.accept(1, [message('user')])
    expect(tracker.candidate).toBeUndefined()
    tracker.accept(2, [message('assistant')])
    expect(tracker.candidate).toEqual({ k1: 1, k2: 2 })
    tracker.accept(3, [message('user')])
    expect(tracker.candidate).toEqual({ k1: 2, k2: 3 })
  })

  it('retains a complete tool call group until its result is before K2', () => {
    const tracker = new ConversionBoundary()
    tracker.accept(1, [message('user')])
    tracker.accept(2, [call('read-1')])
    tracker.accept(3, [result('read-1')])
    expect(tracker.candidate).toEqual({ k1: 2, k2: 3 })
    tracker.accept(4, [message('assistant')])
    expect(tracker.candidate).toEqual({ k1: 3, k2: 4 })
  })

  it.each([
    ['repeated cursor', message('user'), 1, message('assistant'), 'ordered integers'],
    ['duplicate call', call('same'), 2, call('same'), 'Duplicate or already answered tool call'],
    ['duplicate result', result('unknown'), 2, result('unknown'), 'Duplicate tool result'],
  ] as const)('rejects malformed source progression (%s)', (_case, first, cursor, next, error) => {
    const tracker = new ConversionBoundary()
    tracker.accept(1, [first])
    expect(() => tracker.accept(cursor, [next])).toThrow(error)
  })
})
