// Test-only script launched explicitly by Node through the test spawn boundary.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { closeInheritedPipe } from './child-stdio.mjs'

const config = JSON.parse(readFileSync(process.argv[3], 'utf8'))
// Test-only termination acknowledgement: the parent can prove kill was requested without
// allowing POSIX process/stdio close yet. Windows gates delivery in node-script-executables.
// No production meter option selects this behavior.
if (config.terminationPermit !== undefined) {
  process.on('SIGTERM', () => {
    writeFileSync(config.terminationObserved, 'received')
    const timer = setInterval(() => {
      if (readFileSync(config.terminationPermit, 'utf8') === 'exit') {
        clearInterval(timer)
        process.exit(0)
      }
    }, 5)
  })
}
if (config.mode === 'pipe') {
  await closeInheritedPipe(0)
  writeFileSync(config.pid, String(process.pid))
  // Keep the process alive so a subsequent write observes the closed pipe.
  setInterval(() => {}, 1000)
} else {
  writeFileSync(config.pid, String(process.pid))
  const lines = createInterface({ input: process.stdin })
  let ordinal = 0
  lines.on('line', line => {
    const input = JSON.parse(line)
    appendFileSync(config.log, `${line}\n`)
    const current = ++ordinal
    // Raw protocol failures must reach the caller even for operations without a simulated reply.
    if (config.mode === 'raw') {
      process.stdout.write(config.reply)
      return
    }
    // A fixed valid digest tests IPC ownership independently of hash correctness.
    const reply = JSON.stringify(input.op === 'blake3'
      ? { hash: 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262' }
      : input.op === 'inspect' ? config.inspectReply ?? {
        inputs: input.inputs.map(item => ({ id: item.id, inputHash: '00'.repeat(32), inputTokens: 11,
          blocks: item.blocks.map(block => ({ id: block.id, ranges: [], start: null, end: null })) })),
        comparisons: input.comparisons.map(comparison => ({ id: comparison.id, sharedPrefixTokens: 11,
          leftIsPrefix: true, rightIsPrefix: true, firstDifferenceTokens: 11 })),
      } : input.op === 'prefix' ? { tokens: input.context.input.length === 0 ? 3 : Number(input.context.input[0].content[0].text) }
        : { tokens: Number(input.op === 'output' ? input.text : input.input[0].content[0].text) }) + '\n'
    switch (config.mode) {
      case 'controlled': {
        const timer = setInterval(() => {
          if (Number(readFileSync(config.permit, 'utf8')) >= current) {
            clearInterval(timer)
            process.stdout.write(config.replies?.[current - 1] ?? config.reply ?? reply)
          }
        }, 5)
        break
      }
      case 'split':
        process.stdout.write(reply.slice(0, 5))
        setTimeout(() => process.stdout.write(reply.slice(5)), 10)
        break
      case 'exit':
        process.stderr.write('intentional native failure\n', () => process.exit(2))
        break
      case 'eof':
        process.exit(0)
        break
      case 'partial':
        process.stdout.write('{"tokens":11}', () => process.exit(0))
        break
      case 'last-result':
        process.stdout.write(reply, () => process.exit(0))
        break
      default:
        throw new Error(`unknown test mode ${config.mode}`)
    }
  })
  if (config.mode === 'unrequested') process.stdout.write('{"tokens":7}\n')
}
