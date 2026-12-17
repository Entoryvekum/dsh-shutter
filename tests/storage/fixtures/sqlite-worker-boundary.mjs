import { registerHooks } from 'node:module'

// Fixed formal module boundary, never a production loader/URL/option. All other imports
// retain native resolution, including this fixture's own node:sqlite import.
const targets=new Set([
  new URL('../../../dist/storage/worker.js',import.meta.url).href,
  new URL('../../../dist/storage/file-inspection-worker.js',import.meta.url).href,
])
const replacement=new URL('./observed-sqlite.mjs',import.meta.url).href
const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='node:sqlite'&&targets.has(context.parentURL)) return {url:replacement,shortCircuit:true}
  return next(specifier,context)
}})
// This retires this test process's resolution scope only, never a database or Worker proof.
process.once('beforeExit',()=>hook.deregister())
