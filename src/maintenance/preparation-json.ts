import { isRecord } from '../validation.js'
import * as jsonc from 'jsonc-parser'

import {
  scanIssue,
  strictValue,
  ScanError,
  SyntaxKind as K,
  type JsonIssue as Issue,
} from './maintenance-json.js'

const { createScanner } = jsonc
/** Unreadable emitted fields retain an own undefined value, never a guessed prefix. */
export interface PreparationJson {
  readonly records: readonly unknown[]
  readonly complete: boolean
  readonly issue?: Issue
}

/** Pure extraction: nested record-like metadata remains owned by its outer record. */
function recordsOf(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value
  if (!isRecord(value)) return []
  if (Array.isArray(value.records)) return value.records
  return 'kind' in value || 'block' in value ? [value] : []
}

/** Pure strict-document envelope classification; only reached after lexical validation. */
function strictPreparationResult(strict: unknown): PreparationJson {
  const complete =
    isRecord(strict) &&
    Object.keys(strict).length === 1 &&
    Array.isArray(strict.records) &&
    strict.records.every(isRecord)
  if (complete) return { records: strict.records as unknown[], complete: true }
  return {
    records: recordsOf(strict),
    complete: false,
    issue: {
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

interface Token {
  readonly kind: number
  readonly value?: unknown
}

/** Pure lexical recovery. A bare newline ends a scanner token but not the
 * quoted region. Skip the rest through its unescaped quote so its contents
 * cannot become keys or delimiters. Never return the broken string itself. */
function recoveryTokens(text: string) {
  const scanner = createScanner(text, true)
  const tokens: Token[] = []
  for (let kind = scanner.scan(); kind !== K.EOF; kind = scanner.scan()) {
    if (kind === K.StringLiteral && scanner.getTokenError() === ScanError.UnexpectedEndOfString) {
      let end = scanner.getPosition()
      // A missing closing quote may run straight into the next entry.
      // Leave its delimiters to the normal owner-aware scanner.
      const sibling = /\s*}(?:\s*\]\s*})?\s*,\s*\{\s*"(?:source|text|kind|block)"\s*:/y
      sibling.lastIndex = end
      const atBoundary = sibling.test(text)
      while (!atBoundary && end < text.length) {
        const char = text[end++]
        if (char === '"') break
        if (char === '\\' && end < text.length) end++
      }
      scanner.setPosition(end)
      tokens.push({ kind })
    } else if (
      [K.StringLiteral, K.NumericLiteral, K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(
        kind,
      )
    ) {
      tokens.push({
        kind,
        value: strictValue(text.slice(scanner.getTokenOffset(), scanner.getPosition())),
      })
    } else tokens.push({ kind })
  }
  return tokens
}

interface Frame {
  readonly role: 'root' | 'records' | 'record' | 'entries' | 'entry' | 'other'
  readonly value: Record<string, unknown> | unknown[]
  key?: string
}

/** Pure ownership classification. Only direct array children can be records
 * or entries. Neither embedded metadata nor a dotted ID establishes ownership. */
function roleOf(parent: Frame | undefined, array: boolean): Frame['role'] {
  if (!parent) return array ? 'records' : 'root'
  if (array) {
    if (parent.role === 'root' && parent.key === 'records') return 'records'
    if ((parent.role === 'record' || parent.role === 'root') && parent.key === 'entries')
      return 'entries'
  } else {
    if (parent.role === 'records') return 'record'
    if (parent.role === 'entries') return 'entry'
  }
  return 'other'
}

/** Only temporary recovery objects are populated. A repeated key has no
 * unique value. Define own data properties even for a literal __proto__. */
function attach(frame: Frame, value: unknown) {
  if (Array.isArray(frame.value)) frame.value.push(value)
  else if (frame.key !== undefined) {
    Object.defineProperty(frame.value, frame.key, {
      value: Object.hasOwn(frame.value, frame.key) ? undefined : value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    delete frame.key
  }
}

function keyAt(tokens: Token[], i: number) {
  const token = tokens[i]
  return tokens[i + 1]?.kind === K.ColonToken && typeof token?.value === 'string'
    ? token.value
    : undefined
}

function readableTail(tokens: Token[], i: number) {
  const next = tokens[i + 1]?.kind
  return (
    next === undefined ||
    [K.CommaToken, K.CloseBraceToken, K.CloseBracketToken].includes(next) ||
    keyAt(tokens, i + 1) !== undefined
  )
}

/** A stray closer between entry objects must not unwind the enclosing
 * record. Require a direct sibling, never search past another container. */
function nextEntry(tokens: Token[], i: number) {
  const start = tokens[i + 1]?.kind === K.CommaToken ? i + 2 : i + 1
  if (tokens[start]?.kind !== K.OpenBraceToken) return false
  // A minimal record can start with text too. Inspect only direct
  // scalar fields, stopping at the next container or end of this object.
  for (let j = start + 1; j < tokens.length; j++) {
    const key = keyAt(tokens, j)
    if (key === 'source') return true
    if (key === 'kind' || key === 'block') return false
    if (
      [K.OpenBraceToken, K.OpenBracketToken, K.CloseBraceToken, K.CloseBracketToken].includes(
        tokens[j]!.kind,
      )
    )
      break
  }
  return false
}

/** Pure, iterative recovery. Opening an object allocates its own fields
 * immediately, including when the reply cuts off inside its last value.
 * Each closer consumes only its local container, never a matching ancestor. */
function recover(text: string, issue: Issue | undefined): PreparationJson {
  const tokens = recoveryTokens(text)
  const frames: Frame[] = []
  const records: unknown[] = []
  for (let i = 0; i < tokens.length; i++) {
    const { kind, value } = tokens[i]!
    let frame = frames.at(-1)
    if (kind === K.OpenBraceToken || kind === K.OpenBracketToken) {
      const array = kind === K.OpenBracketToken
      if (
        !array &&
        frame?.role === 'entry' &&
        frame.key === undefined &&
        tokens[i - 1]?.kind === K.CommaToken &&
        nextEntry(tokens, i - 1)
      ) {
        // Missing closing brace before the next object.
        frames.pop()
        frame = frames.at(-1)
      }
      const role = roleOf(frame, array)
      const child: Frame = { role, value: array ? [] : {} }
      if (frame) attach(frame, child.value)
      if (role === 'record') records.push(child.value)
      frames.push(child)
      continue
    }
    if (!frame) continue
    if (kind === K.CommaToken || kind === K.CloseBraceToken || kind === K.CloseBracketToken) {
      if (frame.key !== undefined) attach(frame, undefined)
      if (kind === K.CommaToken) continue
      if (frame.role === 'records' && kind === K.CloseBraceToken) continue
      if (frame.role === 'entries' && nextEntry(tokens, i)) continue
      frames.pop()
      if (frame.role === 'entry' && kind === K.CloseBracketToken && !nextEntry(tokens, i))
        frames.pop()
      if (frame.role === 'entries' && kind === K.CloseBraceToken) frames.pop()
      continue
    }
    const key = keyAt(tokens, i)
    if (key !== undefined && !Array.isArray(frame.value)) {
      if (frame.key !== undefined) attach(frame, undefined)
      if (
        frame.role === 'root' &&
        (key === 'kind' || key === 'block') &&
        !('kind' in frame.value || 'block' in frame.value)
      )
        records.push(frame.value)
      frame.key = key
      i++
    } else {
      // Multiple lexical pieces of a malformed number occupy one array slot.
      if (
        Array.isArray(frame.value) &&
        tokens[i - 1]?.kind !== K.CommaToken &&
        tokens[i - 1]?.kind !== K.OpenBracketToken
      )
        continue
      attach(frame, readableTail(tokens, i) ? value : undefined)
    }
  }
  if (frames.at(-1)?.key !== undefined) attach(frames.at(-1)!, undefined)
  return {
    records,
    complete: false,
    issue: issue ?? incompleteDocumentIssue(text, frames.length > 0),
  }
}

/** Native JSON.parse is the exact fast path. Damage always keeps a diagnostic. */
export function parsePreparationJson(text: string): PreparationJson {
  const issue = scanIssue(text)
  const strict = strictValue(text)
  return strict !== undefined && issue === undefined
    ? strictPreparationResult(strict)
    : recover(text, issue)
}
