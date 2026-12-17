import ts from 'typescript'
import { diagnostic, walk } from './project.mjs'
import { classInstance, classLike, referenceName } from './references.mjs'
import { invocations } from './invocations.mjs'

function constructorReference(reference, checker) {
  return classLike(reference.node, checker) || reference.kind === 'member'
    && reference.key === 'constructor' && classInstance(reference.object.node, checker)
}

function sharedPrototype(reference, checker, references, seen = new Set()) {
  if (seen.has(reference.node)) return undefined
  const next = new Set(seen).add(reference.node)
  if (reference.kind === 'member') {
    if (reference.key === 'prototype' && constructorReference(reference.object, checker)) return 'known-shared'
    return sharedPrototype(reference.object, checker, references, next)
  }
  const node = reference.node
  if (!ts.isCallExpression(node) || node.arguments[0] === undefined
    || !references(node.expression).some(callee => callee.kind === 'member'
      && callee.key === 'getPrototypeOf' && ['Object', 'Reflect'].includes(referenceName(callee.object)))) return undefined
  if (classInstance(node.arguments[0], checker) || classLike(node.arguments[0], checker)) return 'known-shared'
  // Erasing a real instance to object/unknown is not proof of an isolated JSON prototype.
  // Only mutation/spy consumers reach this classifier; ordinary reflection stays legal.
  return 'unproven-origin'
}

function prototypeTarget(node, checker, references, key) {
  for (const reference of references(node)) {
    const proof = sharedPrototype(reference, checker, references)
    if (proof !== undefined) return proof
    if (key === 'prototype' && constructorReference(reference, checker)) return 'known-shared'
  }
}

function literalPrototype(node) {
  return node !== undefined && ts.isObjectLiteralExpression(node)
    && node.properties.some(property => property.name !== undefined
      && ['prototype', "'prototype'", '"prototype"'].includes(property.name.getText()))
}

function mutationTargets(node, references) {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
    && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !ts.isIdentifier(node.left)) {
    return [{ target: node.left, operation: 'assignment' }]
  }
  if (ts.isDeleteExpression(node)) return [{ target: node.expression, operation: 'delete' }]
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
    return [{ target: node.operand, operation: 'update' }]
  }
  if (!ts.isCallExpression(node)) return []
  return invocations(node, references).flatMap(({ reference, args }) => {
    const operation = referenceName(reference)
    if (args[0] === undefined || !['spyOn', 'stub', 'replaceProperty', 'defineProperty',
      'defineProperties', 'assign', 'setPrototypeOf', 'set', 'deleteProperty'].includes(operation)) return []
    const key = args[1] === undefined ? undefined
      : references(args[1]).map(referenceName).find(name => name === 'prototype')
    const dataKey = ['assign', 'defineProperties'].includes(operation) && args.slice(1).some(literalPrototype)
      ? 'prototype' : undefined
    return [{ target: args[0], operation, key: key ?? dataKey }]
  })
}

/** Only writes/interposition are forbidden. Reading class prototypes for interface shape
 * or getPrototypeOf/hasOwn assertions, and mutating ordinary JSON objects, stays legal. */
export function checkPrototypes(source, checker, references) {
  const found = []
  walk(source, node => {
    const mutation = mutationTargets(node, references).find(item => prototypeTarget(item.target, checker, references, item.key))
    if (mutation === undefined) return
    const certainty = prototypeTarget(mutation.target, checker, references, mutation.key)
    found.push(diagnostic('shared-prototype-mutation', node, certainty === 'known-shared'
      ? `${mutation.operation} modifies or intercepts a shared class prototype`
      : `${mutation.operation} targets getPrototypeOf output without proof of a non-shared origin`, { certainty }))
  })
  return found
}
