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

const [beforeTargets, afterTargets] = splitOnce(
  await authored('decision'),
  '${JSON.stringify(targets.map(target => ({ id: target.number, hash: target.hash.slice(0, 8), representation: target.representation, minimal: target.minimal })))}',
)
const [decisionPrefix, decisionMiddle] = splitOnce(beforeTargets, '${JSON.stringify(positions)}')
const [beforeCount, afterCount] = splitOnce(afterTargets, '${count}')
const [beforeRows, decisionSuffix] = splitOnce(afterCount, '${rows}')
const constants = {
  shutterSystemPrompt: await authored('system'),
  decisionPrefix,
  decisionMiddle,
  decisionBeforeCount: beforeCount,
  decisionBeforeRows: beforeRows,
  decisionSuffix,
  preparationTemplate: await authored('batch'),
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
