import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectDocumentHealth } from './quality/doc-health.mjs'

async function walk(root, current = root) {
  const files = []
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const target = path.join(current, entry.name)
    if (entry.isDirectory()) {
      const relative = path.relative(root, target).split(path.sep).join('/')
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === 'target' ||
        relative === 'data/log' ||
        relative === 'temp' ||
        relative === '.tools'
      )
        continue
      files.push(...(await walk(root, target)))
    } else if (entry.isFile()) files.push(path.relative(root, target).split(path.sep).join('/'))
  }
  return files
}

async function main() {
  const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
  const repositoryFiles = await walk(root)
  const markdownPaths = repositoryFiles.filter((file) => file.endsWith('.md'))
  const paths = [...new Set(markdownPaths)].sort()
  const documents = await Promise.all(
    paths.map(async (file) => ({
      path: file,
      text: await readFile(path.join(root, file), 'utf8'),
    })),
  )
  const existingFiles = new Set(repositoryFiles)

  const diagnostics = inspectDocumentHealth(documents, existingFiles)
  for (const diagnostic of diagnostics)
    console.error(`${diagnostic.file}:${diagnostic.line} ${diagnostic.message}`)
  console.log(
    `Document health checked ${documents.filter((file) => file.path.startsWith('docs/current/')).length} current files and ${documents.length} Markdown files; ${diagnostics.length} finding(s)`,
  )
  process.exitCode = diagnostics.length === 0 ? 0 : 1
}

await main()
