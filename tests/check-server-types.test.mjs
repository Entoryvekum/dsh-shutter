import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { hostReexport } from '../scripts/check-server-types.mjs'

test('only the original rc.1 dsh-llm MessageSourceMap double re-export can be omitted', () => {
  const require = createRequire(import.meta.url)
  const pkg = require.resolve('@deepseek-ai/dsh-llm/package.json')
  const fileName = resolve(dirname(pkg), require(pkg).types)
  const text = readFileSync(fileName, 'utf8')
  const statement = "export type * from './message.ts';"
  const original = {
    file: { fileName, text },
    start: text.indexOf(statement),
    length: statement.length,
    code: 2308,
    messageText:
      "Module './types.ts' has already exported a member named 'MessageSourceMap'. Consider explicitly re-exporting to resolve the ambiguity.",
  }
  assert.equal(hostReexport(original), true)
  for (const change of [
    { code: 2322 },
    { file: undefined },
    { file: { fileName: resolve('src/index.ts'), text } },
    { messageText: original.messageText.replace('MessageSourceMap', 'AnotherExport') },
    { start: original.start + 1 },
  ])
    assert.equal(hostReexport({ ...original, ...change }), false)
})
