import ts from 'typescript'
import { createProject, relativeDiagnostics } from './project.mjs'
import { createReferences } from './references.mjs'
import { checkImports } from './imports.mjs'
import { checkFunctions } from './functions.mjs'
import { checkDeclarations } from './declarations.mjs'
import { checkDeprecated } from './deprecated.mjs'
import { checkTestArtifacts } from './test-artifacts.mjs'
import { checkPrototypes } from './prototypes.mjs'

/** Pure read/parse/check API. Files are source text, not modules imported for execution.
 * Type-only declarations are included in the graph even when no runtime code is emitted. */
export function inspectQuality(files, { rootDirectory, compilerOptions = {} }) {
  const project = createProject(files, rootDirectory, compilerOptions)
  const source = project.sources.filter(item => item.input.area === 'source').map(item => item.source)
  const references = createReferences(project.sources.map(item => item.source), project.checker)
  const diagnostics = checkImports(source, project.compilerOptions, project.host)
  for (const { source, input } of project.sources) {
    for (const error of source.parseDiagnostics) {
      const at = source.getLineAndCharacterOfPosition(error.start ?? 0)
      diagnostics.push({ rule: 'syntax', file: source.fileName, line: at.line + 1,
        column: at.character + 1, message: ts.flattenDiagnosticMessageText(error.messageText, '\n') })
    }
    if (input.area === 'source') diagnostics.push(...checkFunctions(source), ...checkDeclarations(source))
    if (input.area === 'source' || input.area === 'dist') {
      diagnostics.push(...checkDeprecated(source, project.checker, references))
    }
    if (input.area === 'test') {
      diagnostics.push(...checkPrototypes(source, project.checker, references), ...checkTestArtifacts(source, input.path))
    }
  }
  return relativeDiagnostics(diagnostics, rootDirectory)
}
