import * as jsonc from 'jsonc-parser'

const { createScanner } = jsonc
// Use the package's runtime token tables without inlining its ambient const
// enums, which verbatimModuleSyntax forbids. Names and numbers stay library-owned.
export const {
  ScanError,
  SyntaxKind,
}: {
  ScanError: Readonly<Record<keyof typeof jsonc.ScanError, number>>
  SyntaxKind: Readonly<Record<keyof typeof jsonc.SyntaxKind, number>>
} = jsonc

export interface JsonIssue {
  readonly kind: 'syntax' | 'truncated'
  readonly offset: number
  readonly message: string
}

/** Pure strict scalar/document check; undefined is not a JSON value. */
export function strictValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (cause: unknown) {
    if (!(cause instanceof SyntaxError)) throw cause
    return undefined
  }
}

/** Library tokens supply lexical boundaries. A caller's fresh root set also records
 * property order before JS enumeration can reorder integer names. All state is per scan. */
export function scanIssue(text: string, rootKeys?: Set<string>): JsonIssue | undefined {
  const scanner = createScanner(text, true)
  const frames: (Set<string> | undefined)[] = []
  let key: { name: string; offset: number } | undefined
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    const offset = scanner.getTokenOffset()
    const error = scanner.getTokenError()
    if (error !== ScanError.None || token === SyntaxKind.Unknown) {
      const raw = text.slice(offset, scanner.getPosition())
      const atEnd = scanner.getPosition() === text.length
      const truncated =
        atEnd &&
        (error !== ScanError.None ||
          raw === '-' ||
          ['true', 'false', 'null'].some((word) => word.startsWith(raw)))
      return {
        kind: truncated ? 'truncated' : 'syntax',
        offset,
        message: `Invalid JSON token (${error})`,
      }
    }
    if (token === SyntaxKind.ColonToken && key !== undefined) {
      const keys = frames.at(-1)
      if (keys?.has(key.name))
        return {
          kind: 'syntax',
          offset: key.offset,
          message: `Duplicate JSON property ${JSON.stringify(key.name)}`,
        }
      keys?.add(key.name)
    }
    if (token === SyntaxKind.OpenBraceToken)
      frames.push(frames.length === 0 && rootKeys ? rootKeys : new Set())
    else if (token === SyntaxKind.OpenBracketToken) frames.push(undefined)
    else if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken)
      frames.pop()
    key = token === SyntaxKind.StringLiteral ? { name: scanner.getTokenValue(), offset } : undefined
  }
  return undefined
}
