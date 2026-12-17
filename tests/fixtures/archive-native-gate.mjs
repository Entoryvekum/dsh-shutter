import { appendFileSync, readFileSync, watch } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'

// An isolated formal fixture forwards the real native binary unchanged. Only delivery of
// its completed replies is gated; neither search results nor actual process exit is mocked.
const directory = dirname(process.argv[1]), config = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'))
const log = value => appendFileSync(join(directory, 'events.jsonl'), JSON.stringify(value) + '\n')
const child = spawn(config.binary, [], { stdio: ['pipe', 'pipe', 'inherit'] })
child.once('spawn', () => log({ kind: 'native-start', pid: child.pid }))
const replies = [], requests = []
let emitted = 0, ordinal = 0, exited = false, failed = false
function fail(error) {
  if (failed) return
  failed = true
  log({ kind: 'fixture-error', name: error.name, message: error.message, code: error.code })
  process.exitCode = 1
  // A broken fixture pipe cannot authorize wrapper exit while its actual native child lives.
  // Its real close below seals the watcher and stdin; no process.exit or timeout substitutes.
  if (!exited) child.kill('SIGTERM')
}
function flush() {
  if (failed || exited) return
  const permit = Number(readFileSync(join(directory, 'permit'), 'utf8'))
  while (emitted < replies.length && emitted < permit) process.stdout.write(replies[emitted++] + '\n')
}
const changes = watch(directory, (_event, name) => {
  if (name === 'permit') { try { flush() } catch (error) { fail(error) } }
})
changes.once('error', fail)
for (const stream of [process.stdin, process.stdout, child.stdin, child.stdout]) stream.on('error', fail)
createInterface({ input: process.stdin }).on('line', line => {
  try {
    const request = JSON.parse(line); requests.push(request)
    log({ kind: 'request', ordinal: ++ordinal, request })
    child.stdin.write(line + '\n')
  } catch (error) { fail(error) }
}).once('close', () => child.stdin.end())
createInterface({ input: child.stdout }).on('line', line => {
  try {
    const response = JSON.parse(line), request = requests[replies.length]
    replies.push(line); log({ kind: 'reply', ordinal: replies.length, op: request?.op, response }); flush()
  } catch (error) { fail(error) }
})
child.once('error', fail)
child.once('close', (code, signal) => {
  exited = true; log({ kind: 'native-exit', code, signal })
  changes.close(); process.stdin.destroy()
  if (code !== 0 && code !== null) process.exitCode = code
})
process.on('SIGTERM', () => { if (!exited) child.kill('SIGTERM') })
process.on('exit', code => log({ kind: 'proxy-exit', code }))
