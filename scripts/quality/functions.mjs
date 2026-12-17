import ts from 'typescript'
import { diagnostic, walk } from './project.mjs'

/** A real function body includes nested callback lines. Moving the same long procedure
 * into a callback cannot make its enclosing procedure pass. Type/static declarations
 * with no executable body are not business procedures and need no directory exception. */
export function checkFunctions(source) {
  const found = []
  walk(source, node => {
    if (!ts.isFunctionLike(node) || node.body === undefined) return
    const start = source.getLineAndCharacterOfPosition(node.body.getStart(source)).line
    const end = source.getLineAndCharacterOfPosition(node.body.end - 1).line
    const lines = end - start + 1
    if (lines <= 100) return
    const name = node.name?.getText(source) ?? (ts.isConstructorDeclaration(node) ? 'constructor' : 'callback')
    found.push(diagnostic('long-procedure', node, `${name} has a ${lines}-line body (review threshold: 100)`, { lines }))
  })
  return found
}
