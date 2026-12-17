import { ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { requestedBlocks } from './preparation-hints.js'
import { auditFixture } from './preparation-record-fixture.js'

/** A scripted model reply, with the same public stream shape for preparation and decision. */
export async function* modelText(
  text: string,
  finish: 'stop' | 'max-tokens' = 'stop',
): AsyncGenerator<StreamChunk> {
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: finish } }
}

export async function* duplicateCalls(): AsyncGenerator<StreamChunk> {
  for (const index of [0, 1]) {
    yield {
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id: ToolCallId('duplicated'),
        name: 'unexpected',
        arguments: '{}',
      },
    }
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

/** Use only the model-visible target. Replies can repeat or add fields independently
 * of the actual validator, continuation selection and task clock. */
export function summaryPart(
  request: GenerateOptions,
  part: 'shell' | 'inventory' | 'minimal' | 'rating' | 'empty paragraph',
  text = 'draft',
) {
  const targets = requestedBlocks(request)
  if (targets.length !== 1) throw new Error('Expected a single target for this response script')
  const { id, hash, source_units } = targets[0]!
  const [inventory, reduced, minimal, rating, submit] = auditFixture(
    id,
    hash,
    text,
    'minimal',
    0,
    source_units,
  )
  switch (part) {
    case 'shell':
      return modelText(
        JSON.stringify({ records: [{ type: 'inventory', id, hash: hash.slice(0, 8) }] }),
        'max-tokens',
      )
    case 'inventory':
      return modelText(JSON.stringify({ records: [inventory] }), 'max-tokens')
    case 'minimal':
      return modelText(JSON.stringify({ records: [minimal] }), 'max-tokens')
    case 'rating':
      return modelText(JSON.stringify({ records: [reduced, rating, submit] }))
    case 'empty paragraph':
      return modelText(
        JSON.stringify({
          records: [inventory, { ...reduced, paragraphs: [''] }, minimal, rating, submit],
        }),
      )
  }
}
