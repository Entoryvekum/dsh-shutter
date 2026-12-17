import { meterEffortSchema } from '../call/reasoning-effort.js'
import { offloadedImageText, projectToolUpdates } from '@deepseek-ai/dsh-llm'
import type {
  ImageAttachmentAccessResolver,
  RequestMessage,
  ToolHistory,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { copyJson, object, string } from './values.js'
import type {
  FileRequestText,
  MeterContent,
  MeterContext,
  MeterInput,
  MeterItem,
  MeterTool,
} from './types.js'

type Scope = 'context' | 'content' | 'prefix'
type Block = RequestMessage['content'][number]

/** Pure conversion at the historical declaration, including deferred availability. */
function meterTool(tool: ToolSchema): MeterTool {
  object(tool)
  if (tool.deferLoading !== undefined && tool.deferLoading !== true) {
    throw new TypeError('deferLoading must be true when present')
  }
  object(tool.parameters)
  return {
    type: 'function',
    name: string(tool.name),
    description: string(tool.description),
    parameters: copyJson(tool.parameters) as MeterTool['parameters'],
    ...(tool.deferLoading === true ? { defer_loading: true as const } : {}),
  }
}

/** Pure tool-template selection; original-content aging excludes these declarations. */
function introducedTool(
  block: Extract<Block, { type: 'tool-addition' | 'tool-removal' }>,
  scope: Scope,
  history: ToolHistory | undefined,
  declarations: ReadonlyMap<string, ToolSchema>,
): MeterTool | undefined {
  string(block.toolName)
  if (scope === 'content') return undefined
  if (history === undefined) {
    throw new TypeError('tool changes require historical tool declarations')
  }
  if (block.type !== 'tool-addition') return undefined
  const tool = declarations.get(block.toolName)
  if (tool === undefined) throw new TypeError('tool addition has no historical definition')
  return meterTool(tool)
}

/** Resolver calls are synchronous and occur once, in original block order. */
function imageContent(
  block: Extract<Block, { type: 'image' }>,
  imageAccess: ImageAttachmentAccessResolver | undefined,
): MeterContent {
  object(block.attachment)
  if (block.offloaded !== undefined && block.offloaded !== true) {
    throw new TypeError('image offloaded must be true when present')
  }
  if (block.offloaded === true) {
    return {
      type: 'input_text',
      text: offloadedImageText(block.attachment, imageAccess?.(block.attachment)),
    }
  }
  const { width, height } = block.attachment
  if (
    ![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 0xffffffff)
  ) {
    throw new TypeError('image dimensions must be positive u32 integers')
  }
  const identity = string(block.attachment.attachmentId)
  if (identity.length === 0) throw new TypeError('image identity must not be empty')
  return { type: 'input_image', width, height, identity }
}

/** Convert one non-assistant source without merging independent message positions. */
function inputItems(
  message: RequestMessage,
  role: RequestMessage['role'],
  scope: Scope,
  history: ToolHistory | undefined,
  declarations: ReadonlyMap<string, ToolSchema>,
  fileRequestText: FileRequestText | undefined,
  imageAccess: ImageAttachmentAccessResolver | undefined,
): MeterItem[] {
  const content: MeterContent[] = []
  const introduced: MeterTool[] = []
  for (const block of message.content) {
    object(block)
    if (role === 'developer' && (block.type === 'tool-addition' || block.type === 'tool-removal')) {
      const tool = introducedTool(block, scope, history, declarations)
      if (tool !== undefined) introduced.push(tool)
    } else if (block.type === 'file' && role === 'user') {
      if (fileRequestText === undefined) {
        throw new TypeError('file metering requires DSH fileRequestText')
      }
      content.push({ type: 'input_text', text: string(fileRequestText(block.attachment)) })
    } else if (block.type === 'image' && (role === 'user' || role === 'tool')) {
      content.push(imageContent(block, imageAccess))
    } else {
      if (block.type !== 'text') throw new TypeError(`unsupported ${role} block: ${block.type}`)
      content.push({ type: 'input_text', text: string(block.text) })
    }
  }
  if (role === 'tool') {
    const callId = (message as Extract<RequestMessage, { role: 'tool' }>).toolCallId
    return [{ type: 'function_call_output', call_id: string(callId), output: content }]
  }
  if (
    role === 'developer' &&
    content.length === 0 &&
    introduced.length === 0 &&
    message.content.length > 0
  ) {
    return []
  }
  return [
    {
      type: 'message',
      role,
      content,
      ...(introduced.length === 0 ? {} : { tools: introduced }),
    },
  ]
}

/** Contiguous assistant blocks share an item; reasoning/calls remain ordering barriers.
 * Items are temporary conversion output only, never source or measurement identities. */
function assistantItems(message: RequestMessage): MeterItem[] {
  const items: MeterItem[] = []
  let current: Extract<MeterItem, { type: 'message' | 'reasoning' }> | undefined
  if (message.content.length === 0) {
    items.push({ type: 'message', role: 'assistant', content: [] })
  }
  for (const block of message.content) {
    object(block)
    switch (block.type) {
      case 'text':
        if (current?.type !== 'message') {
          current = { type: 'message', role: 'assistant', content: [] }
          items.push(current)
        }
        current.content.push({ type: 'output_text', text: string(block.text) })
        break
      case 'reasoning':
        if (current?.type !== 'reasoning') {
          current = { type: 'reasoning', content: [] }
          items.push(current)
        }
        current.content.push({ type: 'reasoning_text', text: string(block.text) })
        break
      case 'tool-call': {
        items.push({
          type: 'function_call',
          call_id: string(block.id),
          name: string(block.name),
          // The recipe alone renders arguments, including truncated model output.
          arguments: string(block.arguments),
        })
        current = undefined
        break
      }
      default:
        throw new TypeError(`unsupported assistant block: ${block.type}`)
    }
  }
  return items
}

/** Restrict the SDK history to declarations introduced by the retained developer messages. */
function prefixToolHistory(messages: readonly RequestMessage[], history: ToolHistory): ToolHistory {
  const retained = new Set(
    messages.flatMap((message) => (message.role === 'developer' ? [message.id] : [])),
  )
  return { ...history, updates: history.updates.filter((update) => retained.has(update.messageId)) }
}

/** Convert ordered DSH input without IO or source mutation. Controls are fixed before
 * resolver reentry; native template construction stays in the official recipe. */
export function meterInputWithOrigins(
  context: MeterContext,
  scope: Scope = 'context',
  fileRequestText?: FileRequestText,
  imageAccess?: ImageAttachmentAccessResolver,
): { context: MeterInput; messageIndices: number[]; messageCount: number } {
  object(context)
  if (scope !== 'context' && scope !== 'content' && scope !== 'prefix') {
    throw new TypeError('unsupported meter scope')
  }
  if (!Array.isArray(context.messages) || (scope === 'context' && context.messages.length === 0)) {
    throw new TypeError('messages must be a nonempty array for context scope')
  }
  if (!Array.isArray(context.tools)) throw new TypeError('tools must be an array')
  const result: MeterInput = { input: [], tools: [] }
  // A prefix must not trigger the SDK's active-only fallback for later updates.
  const history =
    scope === 'prefix' && context.toolHistory !== undefined
      ? prefixToolHistory(context.messages, context.toolHistory)
      : context.toolHistory
  // Only shallow temporary copies carry origin symbols. Enumerable public projection
  // copies preserve them even for repeated message objects/IDs and developer filtering.
  const originalIndex = Symbol('meter original message index')
  const messages = context.messages.map((message, index) => {
    object(message)
    return { ...message, [originalIndex]: index }
  })
  const messageIndices: number[] = []
  const projected =
    scope === 'content'
      ? { ...context, messages }
      : projectToolUpdates(messages, context.tools, 'addition-only', history)
  const declarations = new Map(projected.tools?.map((tool) => [tool.name, tool]))
  if (scope === 'content') result.scope = scope
  // Native instructions have empty MessageOrigins. Fix them before attachment callbacks;
  // they affect full L/hash/p but never gain an original-message block member index.
  else if (Object.hasOwn(context, 'system')) result.instructions = string(context.system)
  if (context.reasoningEffort !== undefined) {
    if (!meterEffortSchema.safeParse(context.reasoningEffort).success) {
      throw new TypeError('unsupported reasoning effort')
    }
    result.reasoning = { effort: context.reasoningEffort }
  }
  for (const message of projected.messages) {
    object(message)
    const sourceIndex = (message as (typeof messages)[number])[originalIndex]
    if (
      !Number.isSafeInteger(sourceIndex) ||
      sourceIndex < 0 ||
      sourceIndex >= context.messages.length
    ) {
      throw new Error('tool projection lost original message position')
    }
    const role = message.role
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
      throw new TypeError('unsupported message role')
    }
    if (!Array.isArray(message.content)) throw new TypeError('message content must be an array')
    const items =
      role === 'assistant'
        ? assistantItems(message)
        : inputItems(message, role, scope, history, declarations, fileRequestText, imageAccess)
    for (const item of items) {
      result.input.push(item)
      messageIndices.push(sourceIndex)
    }
  }
  // Active-only projection may filter every developer message; reject this caller's
  // empty context before FIFO admission. Independent prefix/content permit empty input.
  if (scope === 'context' && result.input.length === 0) {
    throw new TypeError('messages project to an empty context')
  }
  if (scope !== 'content') result.tools = (projected.tools ?? []).map(meterTool)
  return { context: result, messageIndices, messageCount: context.messages.length }
}
