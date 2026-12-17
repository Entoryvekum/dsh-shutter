import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { createProject } from './quality/project.mjs'
import { reachabilityCandidates } from './quality/reachability.mjs'

async function sourceFiles(root, current = path.join(root, 'src')) {
  const result = []
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name)
    if (entry.isDirectory()) result.push(...(await sourceFiles(root, full)))
    else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name))
      result.push({
        path: path.relative(root, full).split(path.sep).join('/'),
        area: 'source',
        text: await readFile(full, 'utf8'),
      })
  }
  return result
}

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
if (config.error !== undefined)
  throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
const converted = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
if (converted.errors.length !== 0)
  throw new Error(
    converted.errors
      .map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n'))
      .join('\n'),
  )
const project = createProject(await sourceFiles(root), root, converted.options)
const candidates = reachabilityCandidates(project, root)
console.log(
  'Production reachability candidates; review DSH dynamic registration before classifying or removing:',
)
for (const candidate of candidates) {
  const source = candidate.node.getSourceFile()
  const { line } = source.getLineAndCharacterOfPosition(candidate.node.getStart(source))
  console.log(
    `${candidate.id}\t${candidate.fingerprint}\t${source.fileName}:${line + 1}\t${candidate.message}`,
  )
}
console.log(`${candidates.length} candidate(s)`)
