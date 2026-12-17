import type { MeterItem } from './types.js'

interface ToolGroup {
  readonly start: number
  readonly missing: Set<string>
  lastResult: number
}

interface Tail {
  role: 'system' | 'user' | 'assistant' | 'tool'
  start: number
  empty: boolean
  group?: ToolGroup
}

interface PendingGroup {
  readonly group: ToolGroup
  readonly calls: Set<string>
  readonly outputs: Set<string>
  firstResult?: number
  callsBeforeResults: boolean
}

export interface BoundaryCandidate {
  readonly k1: number
  readonly k2: number
}

/**
 * Discover safe K1/K2 cuts from converted items without tokenization.
 * K2 is a stable conversion boundary; K1 retains any tool group still
 * required after that boundary. The source owner supplies the actual ranges.
 */
export class ConversionBoundary {
  #lastCursor = -1
  #tail: Tail | undefined
  #pending: PendingGroup | undefined
  readonly #groups: ToolGroup[] = []
  #groupHead = 0
  readonly #calls = new Map<string, ToolGroup>()
  readonly #outputs = new Set<string>()
  #candidate: BoundaryCandidate | undefined

  /** Append one source cursor and update only conversion metadata. */
  accept(cursor: number, items: readonly MeterItem[]): void {
    if (!Number.isSafeInteger(cursor) || cursor <= this.#lastCursor) {
      throw new TypeError('Boundary source cursors must be ordered integers')
    }
    const previous = this.#lastCursor < 0 ? undefined : this.#lastCursor
    this.#lastCursor = cursor
    if (items.length === 0) return
    for (const [index, item] of items.entries()) {
      if (item.type === 'message' || item.type === 'reasoning') this.#flushGroup()
      if (index === 0 && previous !== undefined) {
        const role = item.type === 'message' ? item.role : undefined
        const reasoning =
          item.type === 'reasoning' && item.content.map((block) => block.text).join('\n') !== ''
        const safe =
          role === 'system' ||
          role === 'developer' ||
          (role === 'user' &&
            (this.#tail?.role === 'assistant' || this.#tail?.role === 'system')) ||
          ((role === 'assistant' ||
            reasoning ||
            (item.type === 'function_call' && this.#pending === undefined)) &&
            this.#tail !== undefined &&
            this.#tail.role !== 'assistant')
        if (safe) this.#advanceBoundary(cursor, previous)
      }
      if (item.type === 'function_call' || item.type === 'function_call_output') {
        this.#updateToolGroup(cursor, item, previous)
      } else if (item.type === 'reasoning') {
        const empty = item.content.map((block) => block.text).join('\n') === ''
        if (!empty && !(this.#tail?.role === 'assistant' && this.#tail.empty)) {
          this.#tail = { role: 'assistant', start: cursor, empty: true }
        }
      } else {
        const empty =
          item.content
            .map((block) => (block.type === 'input_image' ? '<image>' : block.text))
            .join('\n\n') === ''
        if (
          item.role === 'assistant' &&
          this.#tail?.role === 'assistant' &&
          this.#tail.group === undefined
        ) {
          this.#tail.empty &&= empty
        } else {
          this.#tail = {
            role: item.role === 'developer' ? 'system' : item.role,
            start: cursor,
            empty,
          }
        }
      }
    }
  }

  /** The newest proven boundary; callers must still compare it with frontier. */
  get candidate(): BoundaryCandidate | undefined {
    return this.#candidate === undefined ? undefined : { ...this.#candidate }
  }

  #advanceBoundary(k2: number, previous: number): void {
    if (this.#candidate !== undefined && k2 <= this.#candidate.k2) return
    while (this.#groupHead < this.#groups.length) {
      const group = this.#groups[this.#groupHead]!
      if (group.missing.size !== 0 || group.lastResult >= k2) break
      this.#groupHead++
    }
    const required = this.#groups[this.#groupHead]
    const k1 = required === undefined ? previous : Math.min(previous, required.start)
    if (this.#candidate !== undefined && k1 < this.#candidate.k1) {
      throw new Error('A later safe boundary moved its required source backward')
    }
    this.#candidate = { k1, k2 }
    if (this.#groupHead > 1024 && this.#groupHead * 2 > this.#groups.length) {
      this.#groups.splice(0, this.#groupHead)
      this.#groupHead = 0
    }
  }

  #updateToolGroup(
    cursor: number,
    item: Extract<MeterItem, { type: 'function_call' | 'function_call_output' }>,
    previous: number | undefined,
  ): void {
    const id = item.call_id
    if (id === '') throw new TypeError('Tool identities must not be empty')
    if (item.type === 'function_call') {
      if (this.#calls.has(id) || this.#outputs.has(id))
        throw new TypeError('Duplicate or already answered tool call')
      if (this.#pending === undefined) {
        let group = this.#tail?.role === 'assistant' ? this.#tail.group : undefined
        if (group === undefined) {
          group = {
            start: this.#tail?.role === 'assistant' ? this.#tail.start : cursor,
            missing: new Set(),
            lastResult: -1,
          }
          this.#groups.push(group)
        }
        this.#pending = { group, calls: new Set(), outputs: new Set(), callsBeforeResults: true }
      }
      if (this.#pending.firstResult !== undefined) this.#pending.callsBeforeResults = false
      this.#pending.calls.add(id)
      this.#pending.group.missing.add(id)
      this.#calls.set(id, this.#pending.group)
      return
    }
    if (this.#outputs.has(id)) throw new TypeError('Duplicate tool result')
    this.#outputs.add(id)
    const owner = this.#calls.get(id)
    if (owner !== undefined) {
      owner.missing.delete(id)
      owner.lastResult = cursor
    }
    if (this.#pending?.calls.has(id)) {
      const pending = this.#pending
      pending.outputs.add(id)
      pending.firstResult ??= cursor
      if (pending.calls.size === pending.outputs.size) {
        const firstResult = pending.firstResult
        this.#flushGroup()
        if (pending.callsBeforeResults && previous !== undefined) {
          this.#advanceBoundary(firstResult, pending.group.start)
        }
      }
    } else {
      this.#flushGroup()
      this.#tail = { role: 'tool', start: cursor, empty: false }
    }
  }

  #flushGroup(): void {
    const pending = this.#pending
    if (pending === undefined) return
    if (pending.outputs.size > 0) {
      this.#tail = { role: 'tool', start: pending.firstResult!, empty: false }
    } else if (this.#tail?.role === 'assistant') {
      this.#tail.group = pending.group
    } else {
      this.#tail = {
        role: 'assistant',
        start: pending.group.start,
        empty: true,
        group: pending.group,
      }
    }
    this.#pending = undefined
  }
}
