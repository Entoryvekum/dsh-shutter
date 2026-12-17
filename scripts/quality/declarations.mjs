import ts from 'typescript'
import { diagnostic, walk } from './project.mjs'

/** Source statements declare one binding pattern at a time. A for-control declaration
 * list is not a VariableStatement; one destructuring pattern is one declaration. Pure AST. */
export function checkDeclarations(source) {
  const found = []
  walk(source, node => {
    if (!ts.isVariableStatement(node) || node.declarationList.declarations.length <= 1) return
    found.push(diagnostic('multiple-variable-declarations', node,
      'Split independent variable declarations into separate statements'))
  })
  return found
}
