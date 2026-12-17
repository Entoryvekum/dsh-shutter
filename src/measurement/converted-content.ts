import { canonicalJson } from '../storage/core/canonical-json.js'
import { array, fields, integer, object, string } from './values.js'
import type { MeterContent, MeterInput, MeterItem } from './types.js'

/** Pure validation of already converted content; never rerun an attachment resolver. */
function content(value: unknown, image: boolean, output: boolean): MeterContent[] {
  return array(value).map((value) => {
    const block = object(value)
    if (block.type === 'input_image' && image) {
      fields(block, ['type', 'width', 'height', 'identity'])
      const width = integer(block.width)
      const height = integer(block.height)
      const identity = string(block.identity)
      if (
        width === 0 ||
        height === 0 ||
        width > 0xffffffff ||
        height > 0xffffffff ||
        identity.length === 0
      ) {
        throw new TypeError('Invalid converted image dimensions or identity')
      }
      return { type: 'input_image', width, height, identity }
    }
    fields(block, ['type', 'text'])
    if (block.type !== 'input_text' && !(output && block.type === 'output_text')) {
      throw new TypeError('Invalid converted content type')
    }
    return { type: block.type, text: string(block.text) }
  })
}

function callItem(
  item: Record<string, unknown>,
  calls: Set<string>,
  outputs: ReadonlySet<string>,
): Extract<MeterItem, { type: 'function_call' }> {
  fields(item, ['type', 'call_id', 'name', 'arguments'])
  const id = string(item.call_id)
  const name = string(item.name)
  const argumentsText = string(item.arguments)
  if (id.length === 0 || calls.has(id) || outputs.has(id)) {
    throw new TypeError('Empty, duplicate or already answered converted call identity')
  }
  calls.add(id) // Only this temporary validation pass owns the identity set.
  return { type: 'function_call', call_id: id, name, arguments: argumentsText }
}

function convertedItem(value: unknown, calls: Set<string>, outputs: Set<string>): MeterItem {
  const item = object(value)
  switch (item.type) {
    case 'message': {
      fields(item, ['type', 'role', 'content'])
      const role = item.role
      if (role !== 'system' && role !== 'developer' && role !== 'user' && role !== 'assistant') {
        throw new TypeError('Invalid converted message role')
      }
      return { type: 'message', role, content: content(item.content, role === 'user', true) }
    }
    case 'reasoning': {
      fields(item, ['type', 'content'])
      return {
        type: 'reasoning',
        content: array(item.content).map((value) => {
          const block = fields(value, ['type', 'text'])
          if (block.type !== 'reasoning_text')
            throw new TypeError('Invalid converted reasoning type')
          return { type: 'reasoning_text', text: string(block.text) }
        }),
      }
    }
    case 'function_call':
      return callItem(item, calls, outputs)
    case 'function_call_output': {
      fields(item, ['type', 'call_id', 'output'])
      const id = string(item.call_id)
      if (id.length === 0 || outputs.has(id)) {
        throw new TypeError('Empty or duplicate converted result identity')
      }
      outputs.add(id) // Temporary whole-input validation, never a tool completion fact.
      return {
        type: 'function_call_output',
        call_id: id,
        output: content(item.output, true, false),
      }
    }
    default:
      throw new TypeError('Invalid converted content item type')
  }
}

/** Content ranges have no declarations/controls. Detach and validate every field before
 * FIFO admission so malformed caller data cannot poison the healthy native process. */
export function convertedContentInput(value: readonly MeterItem[]): MeterInput {
  canonicalJson(value) // Validation only: argument/schema spelling remains the original wire text.
  const copied: unknown = structuredClone(value)
  const calls = new Set<string>()
  const outputs = new Set<string>()
  const input = array(copied).map((value) => convertedItem(value, calls, outputs))
  return { input, tools: [], scope: 'content' }
}
