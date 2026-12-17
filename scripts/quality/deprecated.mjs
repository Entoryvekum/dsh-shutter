import ts from 'typescript'
import { diagnostic, walk } from './project.mjs'
import { referenceName } from './references.mjs'
import { invocations } from './invocations.mjs'

const forbidden = new Set(['eventAt', 'snapshotEvents', 'ownEvents'])

function sessionDeclaration(declaration) {
  for (let node = declaration; node !== undefined; node = node.parent) {
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name?.text === 'Session') {
      const file = node.getSourceFile().fileName.replaceAll('\\', '/')
      if (file.includes('/dsh-session/') || file.includes('/dsh-session-store/')) return true
      for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
        if (ts.isModuleDeclaration(parent) && ts.isStringLiteral(parent.name)
          && ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store'].includes(parent.name.text)) return true
      }
    }
  }
  return false
}

/** Resolved non-Session methods remain legal. An any/unresolved receiver using a banned
 * read cannot establish that safety in emitted JS, so it is reported explicitly instead
 * of silently passing an erased type or renamed function alias. */
export function checkDeprecated(source, checker, references) {
  const found = []
  walk(source, node => {
    if (!ts.isCallExpression(node)) return
    const actual = checker.getResolvedSignature(node)?.declaration
    const actualMethod = actual?.name?.getText()
    if (actual !== undefined && forbidden.has(actualMethod) && sessionDeclaration(actual)) {
      found.push(diagnostic('deprecated-session-read', node, 'Invocation resolves to a deprecated Session read',
        { method: actualMethod, certainty: 'resolved-session' }))
      return
    }
    const candidates = invocations(node, references).map(item => item.reference)
    for (const candidate of candidates) {
      const method = referenceName(candidate)
      if (!forbidden.has(method)) continue
      const signatures = checker.getTypeAtLocation(candidate.node).getCallSignatures()
      const declarations = signatures.map(signature => signature.declaration).filter(Boolean)
      const session = declarations.some(sessionDeclaration)
      if (!session && declarations.length !== 0) continue
      found.push(diagnostic('deprecated-session-read', node, `${method} invocation is ${session ? 'a deprecated Session read' : 'unresolved and cannot prove a non-Session receiver'}`,
        { method, certainty: session ? 'resolved-session' : 'unresolved-receiver' }))
      break
    }
  })
  return found
}
