import { readFile, writeFile } from 'node:fs/promises'
import { format, resolveConfig } from 'prettier'

// Generate data only. Never evaluate expressions embedded in Markdown.
async function authored(name) {
  const text = await readFile(new URL(`../prompt/${name}.md`, import.meta.url), 'utf8')
  return text.replaceAll('\r\n', '\n')
}

function splitOnce(text, marker) {
  const parts = text.split(marker)
  if (parts.length !== 2) throw new Error(`Expected one prompt marker: ${marker}`)
  return parts
}

const [decisionPrefix, decisionSuffix] = splitOnce(
  await authored('decision'),
  '${JSON.stringify(targets.map(target => ({ id: target.number, hash: target.hash.slice(0, 8), representation: target.representation, rating: target.input.rating })))}',
)
const batch = await authored('batch')
const boundary = '# Reasoning Limit'
const [batchInstructions, limit] = splitOnce(batch, boundary)
const constants = {
  shutterSystemPrompt: await authored('system'),
  decisionPrefix,
  decisionSuffix,
  batchInstructions,
  reasoningLimit: boundary + limit,
}
const output = new URL('../src/authored-prompts.ts', import.meta.url)
const source = Object.entries(constants)
  .map(([name, value]) => `export const ${name}: string = ${JSON.stringify(value)}`)
  .join('\n')
const formatted = await format(
  '// Generated from prompt/*.md. Edit the Markdown files.\n' + source,
  {
    ...(await resolveConfig(output)),
    parser: 'typescript',
  },
)
await writeFile(output, formatted)
