import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir,mkdtemp,rm,readFile,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'

const {SessionStore}=await import(new URL('../../dist/storage/session-store.js',import.meta.url).href) as typeof import('../../src/storage/session-store.js')
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')

it('reports a missing formal SQL gate from actual completion, then drains the real child and both log pipes',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'shutter-absent-sql-gate-')),paths=sessionPaths(await materializeStorageRoot(directory),'absent-gate'),guard=(await tryAcquireTargetGuard(paths,false))!
  let store:ReturnType<typeof SessionStore.initialize>|undefined,owner:ReturnType<typeof ownConstructionChild>|undefined,guardReleased=false
  const failures:unknown[]=[]
  try {
    store=SessionStore.initialize({guard,meterSignature:'raw-meter'},{rawEvents:[],routes:[{provider:'p',model:'m',price:{fixedCost:0,tiers:[{tierOrdinal:0,lowerBoundTokens:0,hitPrice:1,missPrice:2,outputPrice:3}]}}]})
    await store.ready;expect(await store.close()).toEqual({release:'released',errors:[]})
    await guard.release();guardReleased=true
    const bytes=await readFile(paths.databasePath),logs=join(fixtureDirectory, `absent-sql-gate-${randomUUID()}`);await mkdir(logs,{recursive:true})
    const input={paths,mode:'raw-refs',role:'database',rawEnd:0,meterSignature:'raw-meter'},execArgv=['--import',new URL('./fixtures/absent-sql-gate-preload.mjs',import.meta.url).href]
    await writeFile(join(logs,'input.json'),JSON.stringify({node:process.version,input,execArgv},null,2))
    const child=fork(fileURLToPath(new URL('./fixtures/source-boundary-child.mjs',import.meta.url)),[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']})
    owner=ownConstructionChild(child,createWriteStream(join(logs,'stdout.log')),createWriteStream(join(logs,'stderr.log')))
    await expect(owner.next()).rejects.toThrow('Actual SQL settled before entering its formal gate')
    // An already failed child finishes normally. Do not send a second finish into its closing IPC pipe.
    expect(await owner.closed).toEqual({code:1,signal:null})
    const actual=await owner.close();await writeFile(join(logs,'actual.json'),JSON.stringify(actual,null,2))
    expect(actual).toMatchObject({actual:{code:1,signal:null},exit:{code:1,signal:null},spawned:true,errors:[]})
    const reopened=(await tryAcquireTargetGuard(paths,true))!;await reopened.release()
    expect(await readFile(paths.databasePath)).toEqual(bytes)
  } catch(cause) {failures.push(cause)} finally {
    if(owner!==undefined) {try {await owner.closed;const actual=await owner.close();if(actual.errors.length) throw new AggregateError(actual.errors,'Actual child log/IPC cleanup failed')}catch(cause){failures.push(cause)}}
    const proof=store===undefined ? undefined : await store.close()
    if(proof?.release==='released'){if(!guardReleased)await guard.release();await rm(directory,{recursive:true,force:true})}
  }
  if(failures.length===1) throw failures[0]
  if(failures.length) throw new AggregateError(failures,'Absent gate assertion and actual cleanup failed',{cause:failures[0]})
})
