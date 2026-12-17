import ts from 'typescript'
import { absolute, diagnostic, walk } from './project.mjs'

function dependencies(source) {
  const found = []
  walk(source, node => {
    let literal, kind
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      literal = node.moduleSpecifier
      kind = node.isTypeOnly || node.importClause?.isTypeOnly ? 'type' : 'static'
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal; kind = 'import-type'
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      literal = node.moduleReference.expression; kind = node.isTypeOnly ? 'type' : 'require'
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      literal = node.arguments[0]; kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic' : 'require'
    }
    if (literal !== undefined && ts.isStringLiteralLike(literal)) found.push({ specifier: literal.text, kind, node })
  })
  return found
}

function graph(sources, compilerOptions, host, emitted) {
  const local = new Set(sources.map(source => absolute(source.fileName))), result = new Map()
  for (const original of sources) {
    const source = emitted && !original.isDeclarationFile ? ts.createSourceFile(original.fileName,
      ts.transpileModule(original.text, { compilerOptions: { ...compilerOptions, noEmit: false } }).outputText,
      ts.ScriptTarget.Latest, true, ts.ScriptKind.JS) : original
    const edges = []
    for (const dependency of dependencies(source)) {
      if (emitted && (original.isDeclarationFile || dependency.kind === 'type' || dependency.kind === 'import-type')) continue
      const resolved = ts.resolveModuleName(dependency.specifier, original.fileName, compilerOptions, host).resolvedModule
      if (resolved === undefined || !local.has(absolute(resolved.resolvedFileName))) continue
      // Emitted positions may differ: diagnostics always point into the original source.
      const actual = dependencies(original).find(item => item.specifier === dependency.specifier) ?? dependency
      edges.push({ ...actual, to: absolute(resolved.resolvedFileName), kind: dependency.kind })
    }
    result.set(absolute(original.fileName), edges)
  }
  return result
}

function components(graph) {
  let next = 0
  const indices = new Map(), low = new Map(), stack = [], active = new Set(), found = []
  const visit = path => {
    indices.set(path, next); low.set(path, next++); stack.push(path); active.add(path)
    for (const edge of graph.get(path)) {
      if (!indices.has(edge.to)) { visit(edge.to); low.set(path, Math.min(low.get(path), low.get(edge.to))) }
      else if (active.has(edge.to)) low.set(path, Math.min(low.get(path), indices.get(edge.to)))
    }
    if (low.get(path) !== indices.get(path)) return
    const members = []
    let member
    do { member = stack.pop(); active.delete(member); members.push(member) } while (member !== path)
    if (members.length > 1 || graph.get(path).some(edge => edge.to === path)) found.push(new Set(members))
  }
  for (const path of graph.keys()) if (!indices.has(path)) visit(path)
  return found
}

/** Both graphs are whole src graphs; type-only paths do not disappear with server excludes. */
export function checkImports(sources, compilerOptions, host) {
  const diagnostics = []
  for (const [rule, emitted] of [['import-cycle-value', true], ['import-cycle-complete', false]]) {
    const edges = graph(sources, compilerOptions, host, emitted)
    for (const component of components(edges)) {
      const paths = [...component].sort()
      for (const path of paths) for (const edge of edges.get(path)) {
        if (component.has(edge.to)) diagnostics.push(diagnostic(rule, edge.node,
          `${edge.kind} dependency closes a cycle through ${paths.length} source module(s)`,
          { dependency: edge.to, component: paths }))
      }
    }
  }
  return diagnostics
}
