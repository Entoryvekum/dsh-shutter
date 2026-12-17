import ts from 'typescript'
import { referenceName, unwrapped } from './references.mjs'

function bound(reference, references, seen = new Set()) {
  if (seen.has(reference.node)) return []
  if (reference.kind !== 'value' || !ts.isCallExpression(reference.node)) return [{ reference, args: [] }]
  const next = new Set(seen).add(reference.node)
  return references(reference.node.expression).flatMap(callee => {
    if (callee.kind !== 'member' || callee.key !== 'bind') return []
    return bound(callee.object, references, next).map(target => ({
      reference: target.reference, args: [...target.args, ...reference.node.arguments.slice(1)],
    }))
  })
}

function arrayArguments(node) {
  if (node === undefined) return []
  const array = unwrapped(node)
  return ts.isArrayLiteralExpression(array) ? [...array.elements] : []
}

/** Static call/apply/bind aliases retain their real target and explicit arguments. This
 * inspects syntax only; no supplied function, getter or argument is ever invoked. */
export function invocations(call, references) {
  const found = []
  for (const callee of references(call.expression)) {
    let targets = [callee], args = [...call.arguments]
    if (callee.kind === 'member' && callee.key === 'call') {
      targets = [callee.object]; args = args.slice(1)
    } else if (callee.kind === 'member' && callee.key === 'apply') {
      if (referenceName(callee.object) === 'Reflect') {
        targets = call.arguments[0] === undefined ? [] : references(call.arguments[0])
        args = arrayArguments(call.arguments[2])
      } else { targets = [callee.object]; args = arrayArguments(call.arguments[1]) }
    }
    for (const target of targets.flatMap(reference => bound(reference, references))) {
      found.push({ reference: target.reference, args: [...target.args, ...args] })
    }
  }
  return found
}
