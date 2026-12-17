import ts from 'typescript'
import { walk } from './project.mjs'

export function unwrapped(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
    || ts.isSatisfiesExpression(node)) node = node.expression
  return node
}

export function keyText(node) {
  if (node === undefined) return undefined
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text
  if (ts.isComputedPropertyName(node)) return keyText(node.expression)
}

function bindingInitializer(node, resolveReference) {
  const declaration = node.parent.parent
  const roots = ts.isBindingElement(declaration)
    ? bindingInitializer(declaration, resolveReference)
    : declaration.initializer === undefined ? [] : resolveReference(declaration.initializer)
  if (ts.isArrayBindingPattern(node.parent)) return []
  const key = keyText(node.propertyName ?? node.name)
  return roots.map(object => ({ kind: 'member', object, key, node }))
}

/** Symbol-keyed local assignments preserve shadowing. Unioning possible assignments is
 * conservative: rebinding a prototype alias cannot hide an earlier shared mutation. */
export function createReferences(sources, checker) {
  const assignments = new Map()
  for (const source of sources) walk(source, node => {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken
      || !ts.isIdentifier(node.left)) return
    const symbol = checker.getSymbolAtLocation(node.left)
    if (symbol === undefined) return
    const values = assignments.get(symbol) ?? []
    values.push(node.right)
    assignments.set(symbol, values)
  })
  const references = (expression, seen = new Set()) => {
    const node = unwrapped(expression)
    if (seen.has(node)) return []
    const next = new Set(seen).add(node)
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node)
      const values = [...(assignments.get(symbol) ?? [])]
      for (const declaration of symbol?.declarations ?? []) {
        if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) values.push(declaration.initializer)
        if (ts.isBindingElement(declaration)) return bindingInitializer(declaration, value => references(value, next))
        if (ts.isImportSpecifier(declaration)) return [{ kind: 'value', node, name: keyText(declaration.propertyName ?? declaration.name) }]
      }
      if (values.length !== 0) return values.flatMap(value => references(value, next))
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text
        : references(node.argumentExpression, next).map(item => item.node)
          .filter(item => ts.isStringLiteralLike(item) || ts.isNumericLiteral(item)).map(item => item.text)[0]
      return references(node.expression, next).map(object => ({ kind: 'member', object, key, node }))
    }
    if (ts.isConditionalExpression(node)) return [...references(node.whenTrue, next), ...references(node.whenFalse, next)]
    return [{ kind: 'value', node }]
  }
  return references
}

export function referenceName(reference) {
  return reference.kind === 'member' ? reference.key : reference.name ?? keyText(reference.node)
}

export function classLike(node, checker) {
  const type = checker.getTypeAtLocation(node)
  return type.getConstructSignatures().length !== 0
    || (type.isUnion() && type.types.some(part => part.getConstructSignatures().length !== 0))
}

export function classInstance(node, checker) {
  const type = checker.getTypeAtLocation(node)
  return type.getSymbol()?.declarations?.some(declaration => ts.isClassDeclaration(declaration)
    || ts.isClassExpression(declaration)) ?? false
}
