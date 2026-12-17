import { writeFileSync } from 'node:fs'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

// This isolated preload observes the real worker's public launch clone and ready boundary.
// It retains a scalar count, never a second reference to the initialization graph.
if (isMainThread || parentPort === null) throw new Error('Initialization observer requires the real worker')
const initialRawCount = workerData.initialization.raw.length
const postMessage = parentPort.postMessage.bind(parentPort)
parentPort.postMessage = function (message, ...transfer) {
  if (message.kind === 'ready' || message.kind === 'open-failed') {
    writeFileSync(`${workerData.paths.databasePath}.initialization-observed.json`, JSON.stringify({
      initialRawCount, boundary: message.kind, retained: Object.hasOwn(workerData, 'initialization'),
    }))
  }
  return postMessage(message, ...transfer)
}
