import { isRecord } from '../validation.js'
import * as jsonc from 'jsonc-parser'
import type { Node, ParseError } from 'jsonc-parser'

import { scanIssue, strictValue, SyntaxKind, type JsonIssue as Issue } from './maintenance-json.js'

const { createScanner, parseTree, printParseErrorCode } = jsonc
/** Unreadable emitted fields retain an own undefined value, never a guessed prefix. */
export interface PreparationJson {
  readonly records: readonly unknown[]
  readonly complete: boolean
  readonly issue?: Issue
}
const options = { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false }
const object = (value: unknown): value is Record<string, unknown> => isRecord(value)

/**
 * Pure reconstruction from original bytes. Container punctuation may be incomplete;
 * scalars must parse intact. Junk following a value makes that field unreadable,
 * even when the library returned a valid prefix. Own undefined fields preserve
 * this fact for required-data validation. Maps, objects and cursors are transient.
 */
function recoverTree(text: string, root: Node): unknown {
  const values = new Map<Node, unknown>()
  const pending: [Node, boolean][] = [[root, false]]
  const scanner = createScanner(text, true)
  const tokenAt = (offset: number, end: number) => {
    scanner.setPosition(offset)
    const token = scanner.scan()
    return scanner.getTokenOffset() >= end ? SyntaxKind.EOF : token
  }
  const readableTail = (offset: number, end: number) =>
    [
      SyntaxKind.EOF,
      SyntaxKind.CommaToken,
      SyntaxKind.CloseBraceToken,
      SyntaxKind.CloseBracketToken,
    ].includes(tokenAt(offset, end))
  const readablePrefix = (offset: number, end: number) => {
    scanner.setPosition(offset)
    for (let token = scanner.scan(); scanner.getTokenOffset() < end; token = scanner.scan()) {
      if (token !== SyntaxKind.ColonToken) return false
    }
    return true
  }
  while (pending.length) {
    const [node, visited] = pending.pop()!
    if (!visited && node.children !== undefined) {
      pending.push([node, true])
      for (let index = node.children.length - 1; index >= 0; index--)
        pending.push([node.children[index]!, false])
      continue
    }
    if (node.type === 'object') {
      const value: Record<string, unknown> = {}
      const properties = node.children ?? []
      for (const [index, property] of properties.entries()) {
        const [key, child] = property.children ?? []
        const name = key === undefined ? undefined : values.get(key)
        if (typeof name !== 'string') continue
        let content = child === undefined ? undefined : values.get(child)
        const next = properties[index + 1]
        const end = next?.offset ?? node.offset + node.length
        if (child !== undefined) {
          const tail = tokenAt(child.offset + child.length, end)
          if (
            !readablePrefix(key!.offset + key!.length, child.offset) ||
            !readableTail(child.offset + child.length, end) ||
            (tail === SyntaxKind.EOF && next !== undefined && next.colonOffset === undefined)
          )
            content = undefined
        }
        // Detached own properties preserve __proto__ as data, without changing a prototype.
        Object.defineProperty(value, name, {
          value: content,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      values.set(node, value)
    } else if (node.type === 'array')
      values.set(
        node,
        (node.children ?? []).map((child, index, children) =>
          readableTail(
            child.offset + child.length,
            children[index + 1]?.offset ?? node.offset + node.length,
          )
            ? values.get(child)
            : undefined,
        ),
      )
    else if (node.type !== 'property')
      values.set(node, strictValue(text.slice(node.offset, node.offset + node.length)))
  }
  return values.get(root)
}

/** Pure extraction: nested record-like metadata remains owned by its outer record. */
function recordsOf(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value
  if (!object(value)) return []
  if (Array.isArray(value.records)) return value.records
  return 'kind' in value || 'block' in value ? [value] : []
}

/** Pure strict-document envelope classification; the original scanner issue retains priority. */
function strictPreparationResult(strict: unknown, issue: Issue | undefined): PreparationJson {
  const complete =
    object(strict) &&
    Object.keys(strict).length === 1 &&
    Array.isArray(strict.records) &&
    strict.records.every(object)
  if (complete) return { records: strict.records as unknown[], complete: true }
  return {
    records: recordsOf(strict),
    complete: false,
    issue: issue ?? {
      kind: 'syntax',
      offset: 0,
      message: 'Expected one object containing a records array of objects',
    },
  }
}

/** Pure classification only when neither the lexer nor record recovery produced an earlier issue. */
function incompleteDocumentIssue(text: string, openContainer: boolean): Issue {
  return {
    kind: openContainer || text.trim() === '' ? 'truncated' : 'syntax',
    offset: text.length,
    message: 'Incomplete JSON document',
  }
}

/**
 * Native JSON.parse is the exact fast path, including deeply nested valid JSON.
 * For damaged wrappers, Microsoft's lexer/tree parser supplies each root span.
 * Recovery never invents string endings, values or ratings. All collection state
 * is task-local; source history and durable completion facts remain unchanged.
 */
export function parsePreparationJson(text: string): PreparationJson {
  let issue = scanIssue(text)
  const strict = strictValue(text)
  if (strict !== undefined && issue === undefined) return strictPreparationResult(strict, issue)

  const records: unknown[] = []
  const scanner = createScanner(text, true)
  const recover = (start: number, end: number) => {
    const remaining = text.slice(start, end)
    const exact = strictValue(remaining)
    if (exact !== undefined) {
      records.push(exact)
      return
    }
    const errors: ParseError[] = []
    let root: Node | undefined
    try {
      root = parseTree(remaining, errors, options)
    } catch (cause: unknown) {
      // Only this library call is guarded: external nesting may exceed its
      // recursive parser stack. All other exceptions/invariant failures propagate.
      if (!(cause instanceof RangeError)) throw cause
      issue ??= {
        kind: 'syntax',
        offset: start,
        message: 'JSON nesting exceeds the library parser stack',
      }
      return
    }
    if (root === undefined || root.length <= 0) throw new Error('JSON tree parser did not advance')
    const first = errors[0]
    if (issue === undefined && first !== undefined)
      issue = {
        kind: first.offset >= remaining.length ? 'truncated' : 'syntax',
        offset: start + first.offset,
        message: printParseErrorCode(first.error),
      }
    records.push(recoverTree(remaining, root))
  }
  // Only record/envelope ownership is tracked here; lexical/syntax boundaries
  // come from the library. Parse each record independently so a damaged later
  // record, including excessive nesting, cannot erase earlier readable records.
  const frames: {
    start: number
    close: number
    root: boolean
    record: boolean
    owned: boolean
    records: boolean
    recordsKey: boolean
  }[] = []
  let key: string | undefined
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    const parent = frames.at(-1)
    const offset = scanner.getTokenOffset()
    if (token === SyntaxKind.ColonToken && parent !== undefined) {
      parent.recordsKey = key === 'records' && !parent.record && !parent.owned
      if (
        parent.root &&
        parent.close === SyntaxKind.CloseBraceToken &&
        (key === 'kind' || key === 'block')
      )
        parent.record = true
    } else if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) {
      const owned = parent?.record === true || parent?.owned === true
      frames.push({
        start: offset,
        close:
          token === SyntaxKind.OpenBraceToken
            ? SyntaxKind.CloseBraceToken
            : SyntaxKind.CloseBracketToken,
        root: parent === undefined,
        record: token === SyntaxKind.OpenBraceToken && parent?.records === true && !owned,
        owned,
        records:
          token === SyntaxKind.OpenBracketToken &&
          !owned &&
          (parent === undefined || parent.recordsKey),
        recordsKey: false,
      })
      if (parent !== undefined) parent.recordsKey = false
    } else if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) {
      const index = frames.findLastIndex((frame) => frame.close === token)
      if (index >= 0) {
        for (const frame of frames.slice(index))
          if (frame.record)
            recover(frame.start, frame.close === token ? scanner.getPosition() : offset)
        frames.length = index
      }
    }
    key = token === SyntaxKind.StringLiteral ? scanner.getTokenValue() : undefined
  }
  for (const frame of frames) if (frame.record) recover(frame.start, text.length)
  return {
    records,
    complete: false,
    issue: issue ?? incompleteDocumentIssue(text, frames.length > 0),
  }
}
