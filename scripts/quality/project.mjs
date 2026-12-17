import { resolve, relative } from 'node:path'
import ts from 'typescript'

export const absolute = path => resolve(path).replaceAll('\\', '/')

/** Pure AST traversal; visitors never evaluate the inspected module. */
export function walk(node, visit) {
  visit(node)
  ts.forEachChild(node, child => walk(child, visit))
}

export function diagnostic(rule, node, message, details = {}) {
  const source = node.getSourceFile()
  const at = source.getLineAndCharacterOfPosition(node.getStart(source))
  return { rule, file: source.fileName, line: at.line + 1, column: at.character + 1,
    message, ...details }
}

/** One finite compiler view borrows disk dependencies and owns only this check's ASTs.
 * Supplied files override disk reads, so formal fixtures need no executable/temp modules. */
export function createProject(files, root, options = {}) {
  const inputs = new Map(files.map(file => [absolute(resolve(root, file.path)), file]))
  if (inputs.size !== files.length) throw new Error('Quality input contains duplicate paths')
  const compilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, verbatimModuleSyntax: true,
    allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, ...options }
  const host = ts.createCompilerHost(compilerOptions, true)
  const read = host.readFile, exists = host.fileExists, directory = host.directoryExists
  const sourceFile = host.getSourceFile
  host.readFile = path => inputs.get(absolute(path))?.text ?? read(path)
  host.fileExists = path => inputs.has(absolute(path)) || exists(path)
  host.directoryExists = path => [...inputs.keys()].some(file => file.startsWith(absolute(path) + '/'))
    || directory(path)
  host.getCurrentDirectory = () => absolute(root)
  host.getSourceFile = (path, language, onError, fresh) => {
    const input = inputs.get(absolute(path))
    return input === undefined ? sourceFile(path, language, onError, fresh)
      : ts.createSourceFile(path, input.text, language, true)
  }
  const program = ts.createProgram([...inputs.keys()], compilerOptions, host)
  const sources = [...inputs].map(([path, input]) => ({ source: program.getSourceFile(path), input }))
  if (sources.some(item => item.source === undefined)) throw new Error('Quality compiler lost an input')
  return { sources, checker: program.getTypeChecker(), host, compilerOptions }
}

export function relativeDiagnostics(diagnostics, root) {
  const local = path => relative(root, path).replaceAll('\\', '/')
  return diagnostics.map(item => ({ ...item, file: local(item.file),
    ...(item.dependency === undefined ? {} : { dependency: local(item.dependency) }),
    ...(item.component === undefined ? {} : { component: item.component.map(local) }),
  }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule))
}
