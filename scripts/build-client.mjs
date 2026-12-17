import { writeFile } from 'node:fs/promises'
import { rolldown } from 'rolldown'

// Pure build artifact: React, ReactDOM and the native primitives are supplied by DSH's
// browser module table, never bundled as a second runtime or executed on Node.
const build = await rolldown({ input: 'src/ui/client.ts', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })
const { output } = await build.generate({ format: 'cjs', codeSplitting: false })
await build.close()
if (output.length !== 1 || output[0].type !== 'chunk') throw new Error('Shutter client must build to one module-table artifact')
await writeFile('dist/client.js', `window.__ModuleLoader__.load({id:'dsh-shutter',factory:(require)=>{const module={exports:{}};const exports=module.exports;\n${output[0].code}\nreturn module.exports;}});\n`)
