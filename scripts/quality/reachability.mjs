import path from 'node:path'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { absolute, diagnostic, walk } from './project.mjs'

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hasRuntimeImport(node) {
  if (node.importClause === undefined) return true
  if (node.importClause.isTypeOnly) return false
  if (node.importClause.name !== undefined) return true
  const bindings = node.importClause.namedBindings
  if (bindings === undefined || ts.isNamespaceImport(bindings)) return bindings !== undefined
  return bindings.elements.some((element) => !element.isTypeOnly)
}

function hasRuntimeExport(node) {
  if (node.isTypeOnly) return false
  if (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause)) return true
  return node.exportClause.elements.some((element) => !element.isTypeOnly)
}

function localModuleEdges(source, project, sourcePaths) {
  const edges = []
  const add = (node) => {
    if (node === undefined || !ts.isStringLiteralLike(node)) return
    const resolved = ts.resolveModuleName(
      node.text,
      source.fileName,
      project.compilerOptions,
      project.host,
    ).resolvedModule?.resolvedFileName
    if (resolved === undefined) return
    const target = absolute(resolved)
    if (sourcePaths.has(target)) edges.push(target)
  }
  walk(source, (node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      hasRuntimeImport(node)
    )
      add(node.moduleSpecifier)
    else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      hasRuntimeExport(node)
    )
      add(node.moduleSpecifier)
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    )
      add(node.arguments[0])
    else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1
    )
      add(node.arguments[0])
    else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Worker'
    ) {
      const url = node.arguments?.[0]
      if (
        url !== undefined &&
        ts.isNewExpression(url) &&
        ts.isIdentifier(url.expression) &&
        url.expression.text === 'URL'
      )
        add(url.arguments?.[0])
    }
  })
  return [...new Set(edges)]
}

function hasRuntimeStatements(source) {
  const hasModifier = (node, kind) =>
    node.modifiers?.some((modifier) => modifier.kind === kind) ?? false
  const isRuntime = (node) => {
    if (ts.isImportDeclaration(node)) return hasRuntimeImport(node)
    if (ts.isExportDeclaration(node)) return hasRuntimeExport(node)
    if (ts.isFunctionDeclaration(node))
      return node.body !== undefined && !hasModifier(node, ts.SyntaxKind.DeclareKeyword)
    if (ts.isClassDeclaration(node)) return !hasModifier(node, ts.SyntaxKind.DeclareKeyword)
    if (ts.isEnumDeclaration(node)) return !hasModifier(node, ts.SyntaxKind.ConstKeyword)
    if (ts.isVariableStatement(node)) return !hasModifier(node, ts.SyntaxKind.DeclareKeyword)
    if (ts.isModuleDeclaration(node)) {
      if (
        hasModifier(node, ts.SyntaxKind.DeclareKeyword) ||
        (node.flags & ts.NodeFlags.Ambient) !== 0
      )
        return false
      const body = node.body
      return body !== undefined && ts.isModuleBlock(body) && body.statements.some(isRuntime)
    }
    if (
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      ts.isEmptyStatement(node)
    )
      return false
    return true
  }
  return source.statements.some(isRuntime)
}

function canonicalSymbol(checker, node) {
  let symbol = checker.getSymbolAtLocation(node)
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      symbol = checker.getAliasedSymbol(symbol)
    } catch {
      /* unresolved import stays unclassified */
    }
  }
  return symbol
}

function declarationIdentity(source, declaration, name, rootDirectory) {
  const file = path.relative(rootDirectory, source.fileName).replaceAll('\\', '/')
  const kind = ts.SyntaxKind[declaration.kind]
  const id = `export:${file}#${name}`
  const fingerprint = digest(`${kind}\n${declaration.getText(source)}`)
  return { id, fingerprint, node: declaration, source }
}

function productionExports(project, sourceEntries, rootDirectory, reachable) {
  const declarations = new Map()
  const publicSymbols = new Set()
  const root = sourceEntries.get(absolute(path.join(rootDirectory, 'src/index.ts')))?.source
  if (root !== undefined) {
    const module = project.checker.getSymbolAtLocation(root)
    for (const symbol of module === undefined ? [] : project.checker.getExportsOfModule(module)) {
      const actual =
        (symbol.flags & ts.SymbolFlags.Alias) !== 0
          ? project.checker.getAliasedSymbol(symbol)
          : symbol
      publicSymbols.add(actual)
    }
  }
  for (const { source } of sourceEntries.values()) {
    if (!reachable.has(absolute(source.fileName))) continue
    const module = project.checker.getSymbolAtLocation(source)
    if (module === undefined) continue
    for (const exported of project.checker.getExportsOfModule(module)) {
      let symbol = exported
      if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
        try {
          symbol = project.checker.getAliasedSymbol(symbol)
        } catch {
          continue
        }
      }
      for (const declaration of symbol.declarations ?? []) {
        const owner = declaration.getSourceFile()
        const topLevel =
          declaration.parent === source ||
          (ts.isVariableDeclaration(declaration) && declaration.parent.parent.parent === source)
        if (owner !== source || !topLevel) continue
        // Reachability concerns runtime values here. Types are reviewed by TypeScript and
        // remain visible in the report only if a separate type-graph audit is later added.
        if (
          !ts.isFunctionDeclaration(declaration) &&
          !ts.isClassDeclaration(declaration) &&
          !ts.isEnumDeclaration(declaration) &&
          !ts.isVariableDeclaration(declaration)
        )
          continue
        const name =
          declaration.name === undefined
            ? exported.getName()
            : ts.isIdentifier(declaration.name) || ts.isStringLiteralLike(declaration.name)
              ? declaration.name.text
              : exported.getName()
        const identity = declarationIdentity(source, declaration, name, rootDirectory)
        declarations.set(identity.id, { ...identity, symbol })
      }
    }
  }

  const uses = new Map()
  for (const { source } of sourceEntries.values()) {
    walk(source, (node) => {
      if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return
      const symbol = canonicalSymbol(project.checker, node)
      if (symbol === undefined) return
      if ((symbol.declarations ?? []).some((declaration) => declaration.name === node)) return
      const paths = uses.get(symbol) ?? new Set()
      paths.add(absolute(source.fileName))
      uses.set(symbol, paths)
    })
  }

  const findings = []
  for (const declaration of declarations.values()) {
    const file = absolute(declaration.source.fileName)
    if (
      file.endsWith('/src/index.ts') ||
      file.endsWith('/src/ui/client.ts') ||
      publicSymbols.has(declaration.symbol)
    )
      continue
    const paths = uses.get(declaration.symbol) ?? new Set()
    // A production use inside the declaring module is real use too; only the declaration
    // identifier itself is skipped. Calls across files are not required for a helper that
    // participates in its owner's implementation.
    const hasProductionUse = [...paths].some((use) => sourceEntries.has(use))
    if (!hasProductionUse)
      findings.push({
        id: declaration.id,
        fingerprint: declaration.fingerprint,
        node: declaration.node,
        message: `exported declaration ${declaration.id.split('#')[1]} has no production-source consumer (test-only references do not establish reachability)`,
      })
  }
  return findings
}

function shutterEventFindings(sourceEntries, rootDirectory) {
  const declarations = new Map()
  const publishers = new Map()
  const subscribers = new Map()
  for (const { source } of sourceEntries.values())
    walk(source, (node) => {
      if (
        ts.isModuleDeclaration(node) &&
        ts.isStringLiteral(node.name) &&
        node.name.text === '@deepseek-ai/cordis'
      ) {
        const body = node.body
        const statements = body !== undefined && ts.isModuleBlock(body) ? body.statements : []
        for (const statement of statements) {
          if (!ts.isInterfaceDeclaration(statement) || statement.name.text !== 'Events') continue
          for (const member of statement.members) {
            if (!ts.isPropertySignature(member) || member.name === undefined) continue
            const name = ts.isStringLiteralLike(member.name) ? member.name.text : undefined
            if (name?.startsWith('shutter/')) declarations.set(name, member)
          }
        }
      }
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
      const operation = node.expression.name.text
      if (!['on', 'emit', 'parallel', 'waterfall', 'serial'].includes(operation)) return
      const name = node.arguments[0]
      if (!ts.isStringLiteralLike(name) || !name.text.startsWith('shutter/')) return
      const table = operation === 'on' ? subscribers : publishers
      const locations = table.get(name.text) ?? []
      locations.push({ source, node })
      table.set(name.text, locations)
    })

  const findings = []
  for (const [name, declaration] of declarations) {
    const published = (publishers.get(name)?.length ?? 0) !== 0
    const subscribed = (subscribers.get(name)?.length ?? 0) !== 0
    if (published && subscribed) continue
    findings.push({
      id: `event:${name}:unpaired-production-event`,
      fingerprint: digest(declaration.getText(declaration.getSourceFile())),
      node: declaration,
      message: `declared Shutter event ${name} lacks a production ${published ? 'subscriber' : 'publisher'}`,
    })
  }
  for (const [name, locations] of new Map([...publishers, ...subscribers])) {
    const published = (publishers.get(name)?.length ?? 0) !== 0
    const subscribed = (subscribers.get(name)?.length ?? 0) !== 0
    if (published && subscribed) continue
    for (const location of locations)
      findings.push({
        id: `event:${name}:unpaired-use:${path.relative(rootDirectory, location.source.fileName).replaceAll('\\', '/')}`,
        fingerprint: digest(location.node.getText(location.source)),
        node: location.node,
        message: `Shutter event ${name} ${location.source === undefined ? 'use' : published ? 'publisher' : 'listener'} has no matching production ${published ? 'listener' : 'publisher'}`,
      })
  }
  return findings
}

/** Candidate report for production reachability; reviewed legacy candidates live in an exact fingerprint baseline. */
export function checkProductionReachability(project, baseline, rootDirectory) {
  const entries = new Map(
    project.sources
      .filter((item) => item.input.area === 'source')
      .map((item) => [absolute(item.source.fileName), item]),
  )
  const roots = [
    absolute(path.join(rootDirectory, 'src/index.ts')),
    absolute(path.join(rootDirectory, 'src/ui/client.ts')),
  ]
  const sourcePaths = new Set(entries.keys())
  const edges = new Map(
    [...entries].map(([file, { source }]) => [
      file,
      localModuleEdges(source, project, sourcePaths),
    ]),
  )
  const reachable = new Set()
  const pending = [...roots]
  while (pending.length !== 0) {
    const file = pending.pop()
    if (file === undefined || !sourcePaths.has(file) || reachable.has(file)) continue
    reachable.add(file)
    pending.push(...(edges.get(file) ?? []))
  }

  const raw = []
  for (const file of sourcePaths) {
    if (reachable.has(file)) continue
    const source = entries.get(file).source
    // Type-only modules are dependencies of the compiler, not runtime entry candidates.
    // Their declarations are checked by typecheck; reporting them as disconnected runtime
    // modules creates noise without identifying executable code that can be stranded.
    if (!hasRuntimeStatements(source)) continue
    raw.push({
      id: `module:${path.relative(rootDirectory, file).replaceAll('\\', '/')}`,
      fingerprint: digest(source.text),
      node: source,
      message: `${path.relative(rootDirectory, file).replaceAll('\\', '/')} is not statically reachable from the package or client entry; review dynamic registrations and worker entries`,
    })
  }
  raw.push(
    ...productionExports(project, entries, rootDirectory, reachable),
    ...shutterEventFindings(entries, rootDirectory),
  )

  const approved = new Map(baseline.map((entry) => [entry.id, entry.fingerprint]))
  const current = new Set(raw.map((item) => item.id))
  const findings = []
  for (const item of raw) {
    if (approved.get(item.id) === item.fingerprint) continue
    findings.push(
      diagnostic(
        'production-reachability',
        item.node,
        approved.has(item.id)
          ? `${item.message}; reviewed baseline fingerprint changed`
          : item.message,
        { dependency: item.id },
      ),
    )
  }
  for (const entry of baseline) {
    if (!current.has(entry.id))
      findings.push({
        rule: 'production-reachability-baseline',
        file: entry.file,
        line: 1,
        column: 1,
        message: `stale reachability baseline entry ${entry.id}; remove it after confirming the candidate is now reachable or deleted`,
        dependency: entry.id,
      })
  }
  return findings
}

export function reachabilityCandidates(project, rootDirectory) {
  const entries = new Map(
    project.sources
      .filter((item) => item.input.area === 'source')
      .map((item) => [absolute(item.source.fileName), item]),
  )
  const roots = [
    absolute(path.join(rootDirectory, 'src/index.ts')),
    absolute(path.join(rootDirectory, 'src/ui/client.ts')),
  ]
  const sourcePaths = new Set(entries.keys())
  const edges = new Map(
    [...entries].map(([file, { source }]) => [
      file,
      localModuleEdges(source, project, sourcePaths),
    ]),
  )
  const reachable = new Set()
  const pending = [...roots]
  while (pending.length !== 0) {
    const file = pending.pop()
    if (file === undefined || !sourcePaths.has(file) || reachable.has(file)) continue
    reachable.add(file)
    pending.push(...(edges.get(file) ?? []))
  }
  const raw = []
  for (const file of sourcePaths)
    if (!reachable.has(file)) {
      const source = entries.get(file).source
      if (!hasRuntimeStatements(source)) continue
      raw.push({
        id: `module:${path.relative(rootDirectory, file).replaceAll('\\', '/')}`,
        fingerprint: digest(source.text),
        node: source,
        message: `${path.relative(rootDirectory, file).replaceAll('\\', '/')} is not statically reachable from the package or client entry; review dynamic registrations and worker entries`,
      })
    }
  raw.push(
    ...productionExports(project, entries, rootDirectory, reachable),
    ...shutterEventFindings(entries, rootDirectory),
  )
  return raw
}
