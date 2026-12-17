import ts from 'typescript'
import { diagnostic, walk } from './project.mjs'

/** Detect the direct path constructors that previously made each regression retain a
 * permanent run. Only the run owner and the standalone profile experiment choose log roots. */
export function checkTestArtifacts(source, path) {
  if (['tests/regression-workspace.ts', 'tests/run-profile-smoke.ts'].includes(path.replaceAll('\\', '/'))) return []
  const findings = []
  walk(source, node => {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return
    const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
    if (!ts.isIdentifier(name) || !['URL', 'join', 'resolve'].includes(name.text)) return
    const parts = (node.arguments ?? []).map(arg =>
      ts.isStringLiteralLike(arg) ? arg.text : ts.isTemplateExpression(arg) ? arg.head.text : '*')
    if (/(?:^|\/)data\/log(?:\/|$)/.test(parts.join('/').replaceAll('\\', '/'))) {
      findings.push(diagnostic('test-artifact-root', node,
        'Use fixtureDirectory for automatic tests. The run owner controls artifact retention.'))
    }
  })
  return findings
}
