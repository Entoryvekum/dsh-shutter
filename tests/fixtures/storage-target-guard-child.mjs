import { materializeStorageRoot, sessionPaths } from '../../dist/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../dist/storage/core/target-guard.js'
import { parentPort } from 'node:worker_threads'

const [root, sessionId] = process.argv.slice(2)
const paths = sessionPaths(await materializeStorageRoot(root), sessionId)
let guard
const send = value => parentPort === null ? process.send(value) : parentPort.postMessage(value)
const channel = parentPort ?? process
channel.on('message', async ({ id, op, existingOnly }) => {
  try {
    if (op === 'acquire') {
      if (guard !== undefined) throw new Error('Fixture already owns a guard')
      guard = await tryAcquireTargetGuard(paths, existingOnly)
      send({ id, status: guard === undefined ? 'missing' : 'held' })
    } else if (op === 'release') {
      if (guard === undefined) throw new Error('Fixture has no guard')
      await guard.release()
      guard = undefined
      send({ id, status: 'released' })
    } else if (op === 'exit') {
      // Deliberately omit release to test real kernel cleanup on process exit.
      process.exit(0)
    } else throw new Error('Unknown fixture command')
  } catch (error) {
    send({ id, status: 'error', name: error.name, code: error.code, message: error.message })
  }
})
send({ status: 'ready' })
