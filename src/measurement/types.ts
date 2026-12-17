import type { FileBlock, RequestMessage, ToolSchema, ToolHistory } from '@deepseek-ai/dsh-llm'

/** Explicit local artifacts; all callers use the same pinned DeepSeek metric. */
export interface ContextMeterOptions {
  executablePath: string
  tokenizerPath: string
}

/** Content to measure, independent of generation routing and session state. */
export interface MeterContext {
  messages: readonly RequestMessage[]
  tools: readonly ToolSchema[]
  toolHistory?: ToolHistory
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** One-shot actual control, before messages. It has no original-message index or raw identity;
   * full input/prefix coordinates include it, while independent original-content aging does not. */
  system?: string
}

/** Select original context.messages positions, not message IDs or object
 * identities. Empty members explicitly mean a hidden/filtered model source. */
export interface MeterBlockSelection {
  readonly id: string
  readonly messageIndices: readonly number[]
}

/** Closed input union. context is a nonempty actual input; prefix is an independent complete
 * recipe input which can have no messages (e.g. the remaining context of an all-hidden plan).
 * Both preserve tools/history/effort and the full scaffold, and use one encoding coordinate axis. */
export type MeterInspectionInput = MeterInspectionSelection &
  (
    | { readonly context: MeterContext; readonly prefix?: never }
    | { readonly prefix: MeterContext; readonly context?: never }
  )

export interface MeterComparison {
  readonly id: string
  readonly left: string
  readonly right: string
}

/** Caller freezes its context, controls, attachment identities and membership
 * synchronously at entry; references that are unknown must not be supplied as
 * artificial empty contexts. This DTO is never a durable measurement shell. */
export interface MeterInspection {
  readonly inputs: readonly MeterInspectionInput[]
  readonly comparisons: readonly MeterComparison[]
}

export interface MeterTokenRange {
  readonly start: number
  readonly end: number
}

/** Coverage may overlap between blocks at a cross-boundary BPE token. It is
 * not additive occupancy, an independent prefix count, or the actual plan p. */
export interface MeterBlockCoverage {
  readonly id: string
  readonly ranges: readonly MeterTokenRange[]
  readonly start: number | null
  readonly end: number | null
}

export interface MeterInspectedInput {
  readonly id: string
  readonly inputHash: string
  readonly inputTokens: number
  readonly blocks: readonly MeterBlockCoverage[]
}

export interface MeterComparedInputs {
  readonly id: string
  readonly sharedPrefixTokens: number
  readonly leftIsPrefix: boolean
  readonly rightIsPrefix: boolean
  /** Same expanded visual/text axis as inputTokens; equal inputs give p=L. */
  readonly firstDifferenceTokens: number
}

export interface MeterInspectionResult {
  readonly inputs: readonly MeterInspectedInput[]
  readonly comparisons: readonly MeterComparedInputs[]
}

export interface MeterInspectionSelection {
  readonly id: string
  readonly blocks: readonly MeterBlockSelection[]
}

/** One caller's cancellable result and its independent, actual native IO responsibility.
 * actual resolves when this input was provably never sent or its complete valid reply was read.
 * Sent failures reject actual only after the native child really closes. It is not a business
 * completion, measurement identity or permission to publish a cancelled caller's result. */
export interface MeterOperation<T> extends Promise<T> {
  readonly actual: Promise<void>
}

/** DSH owns attachment access and the exact file handle text; no file bytes are read here. */
export type FileRequestText = (ref: FileBlock['attachment']) => string

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | {
      [key: string]: JsonValue
    }

export type TextContent = {
  type: 'input_text' | 'output_text'
  text: string
}

export type MeterContent =
  | TextContent
  | {
      type: 'input_image'
      width: number
      height: number
      identity: string
    }

export type MeterTool = {
  type: 'function'
  name: string
  description: string
  parameters: { [key: string]: JsonValue }
  defer_loading?: true
}

export type MeterItem =
  | {
      type: 'message'
      role: 'system' | 'developer' | 'user' | 'assistant'
      content: MeterContent[]
      tools?: MeterTool[]
    }
  | {
      type: 'reasoning'
      content: { type: 'reasoning_text'; text: string }[]
    }
  | {
      type: 'function_call'
      call_id: string
      name: string
      arguments: string
    }
  | {
      type: 'function_call_output'
      call_id: string
      output: MeterContent[]
    }

/** The existing Rust JSONL vocabulary; not a model request or durable record. */
export interface MeterInput {
  input: MeterItem[]
  tools: MeterTool[]
  instructions?: string
  reasoning?: { effort: NonNullable<MeterContext['reasoningEffort']> }
  scope?: 'content'
}

export interface InspectionShape {
  readonly inputs: readonly {
    readonly id: string
    readonly blocks: readonly string[]
  }[]
  readonly comparisons: readonly MeterComparison[]
}
