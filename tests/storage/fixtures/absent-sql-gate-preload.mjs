import { isMainThread } from 'node:worker_threads'

// Deliberate formal counterexample: the expected fixture gate was never installed.
// No native IO/event/readonly evidence is fabricated; all zeroes remain unobserved.
if(isMainThread) {
  Object.defineProperty(globalThis,'__shutterFormalSourceBoundary',{value:new Int32Array(new SharedArrayBuffer(16))})
  Object.defineProperty(globalThis,'__shutterFormalReadonlyProbe',{value:new Int32Array(new SharedArrayBuffer(12))})
}
