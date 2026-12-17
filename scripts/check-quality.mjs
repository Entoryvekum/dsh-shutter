import { readdir, readFile } from 'node:fs/promises'
import { resolve, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { inspectQuality } from './quality/index.mjs'
import { createProject } from './quality/project.mjs'
import { checkProductionReachability } from './quality/reachability.mjs'

async function filesIn(directory, extensions) {
  const found = []
  const entries = await readdir(directory, { withFileTypes: true }).catch(cause => {
    if (cause.code !== 'ENOENT') throw cause
    throw new Error(`Quality input ${directory} is missing; the full check requires a clean build`, { cause })
  })
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await filesIn(path, extensions))
    else if (extensions.some(extension => path.endsWith(extension))) found.push(path)
  }
  return found.sort()
}

async function inputs(root, sourceOnly) {
  const files = []
  for (const [directory, area, extensions] of [['src', 'source', ['.ts', '.tsx', '.mts', '.cts']],
    ['tests', 'test', ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']],
    ...sourceOnly ? [] : [['dist', 'dist', ['.js', '.mjs', '.cjs']]]]) {
    const paths = await filesIn(join(root, directory), extensions)
    if (paths.length === 0) throw new Error(`Quality check requires nonempty ${directory}; run a clean build before the full check`)
    for (const path of paths) files.push({ path: relative(root, path), area, text: await readFile(path, 'utf8') })
  }
  return files
}

async function main() {
  const args = new Set(process.argv.slice(2)), allowed = new Set(['--source-only', '--json'])
  if ([...args].some(arg => !allowed.has(arg))) throw new Error('Usage: node scripts/check-quality.mjs [--source-only] [--json]')
  const rootDirectory = resolve(fileURLToPath(new URL('../', import.meta.url)))
  const config = ts.readConfigFile(join(rootDirectory, 'tsconfig.json'), ts.sys.readFile)
  if (config.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  const converted = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, rootDirectory)
  if (converted.errors.length !== 0) throw new Error(converted.errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'))
  const sourceOnly = args.has('--source-only'), files = await inputs(rootDirectory, sourceOnly)
  const project = createProject(files.filter(file => file.area === 'source'), rootDirectory, converted.options)
  const baseline = JSON.parse(await readFile(join(rootDirectory, 'scripts/quality/production-reachability-baseline.json'), 'utf8'))
  const diagnostics = [
    ...inspectQuality(files, { rootDirectory, compilerOptions: converted.options }),
    ...checkProductionReachability(project, baseline, rootDirectory),
  ]
  const counts = Object.fromEntries(['source', 'test', 'dist'].map(area => [area, files.filter(file => file.area === area).length]))
  if (args.has('--json')) console.log(JSON.stringify({ sourceOnly, counts, diagnostics }, null, 2))
  else {
    for (const item of diagnostics) console.error(`${item.file}:${item.line}:${item.column} [${item.rule}] ${item.message}${item.dependency === undefined ? '' : ` -> ${item.dependency}`}`)
    console.log(`Quality checked ${counts.source} src, ${counts.test} test, ${counts.dist} dist files; ${diagnostics.length} finding(s)${sourceOnly ? ' (dist NOT checked)' : ''}`)
  }
  process.exitCode = diagnostics.length === 0 ? 0 : 1
}

await main()
