import ts from 'typescript'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const llm = require('@deepseek-ai/dsh-llm/package.json')
const entry = resolve(dirname(require.resolve('@deepseek-ai/dsh-llm/package.json')), llm.types)

// 0.4.0-rc.1 exports MessageSourceMap twice, through types.ts (augmented by
// dsh-agent) and message.ts. Keep declaration checking enabled everywhere.
export function hostReexport(diagnostic) {
  const { file, code, start, length, messageText } = diagnostic
  return (
    llm.version === '0.4.0-rc.1' &&
    code === 2308 &&
    file !== undefined &&
    resolve(file.fileName) === entry &&
    file.text.slice(start, start + length) === "export type * from './message.ts';" &&
    messageText ===
      "Module './types.ts' has already exported a member named 'MessageSourceMap'. Consider explicitly re-exporting to resolve the ambiguity."
  )
}

function report(diagnostics) {
  if (diagnostics.length === 0) return
  process.stderr.write(
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => ts.sys.newLine,
    }),
  )
  process.exitCode = 1
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(process.argv[2]),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => report([diagnostic]),
    },
  )
  if (config) {
    const program = ts.createProgram({ rootNames: config.fileNames, options: config.options })
    report([...config.errors, ...ts.getPreEmitDiagnostics(program)].filter((d) => !hostReexport(d)))
    if (!process.exitCode && !config.options.noEmit) report(program.emit().diagnostics)
  }
}
