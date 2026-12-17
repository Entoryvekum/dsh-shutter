import { fixtureDirectory } from '../fixture-directory.js'
import { fork } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'

it.each(['normal','busy','throw-close','inspection'] as const)('observes only the actual SQL worker native constructor, COMMIT and close (%s)',async mode=>{
  const directory=await mkdtemp(join(tmpdir(),'shutter-sqlite-module-')),paths=sessionPaths(await materializeStorageRoot(directory),'native-module')
  const logs=join(fixtureDirectory, `sqlite-constructor-${mode}-${randomUUID()}`);await mkdir(logs,{recursive:true})
  const input={paths,mode},script=fileURLToPath(new URL('./fixtures/sqlite-boundary-proof-child.mjs',import.meta.url)),execArgv=['--import',new URL('./fixtures/sqlite-boundary-proof-preload.mjs',import.meta.url).href]
  await writeFile(join(logs,'input.json'),JSON.stringify({node:process.version,input,script,execArgv},null,2))
  const child=fork(script,[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']}),owner=ownConstructionChild(child,createWriteStream(join(logs,'stdout.log')),createWriteStream(join(logs,'stderr.log')))
  const failures:unknown[]=[];let released=false
  try {
    const proof=await owner.next();await writeFile(join(logs,'proof.json'),JSON.stringify(proof,null,2))
    expect(proof).toMatchObject({kind:'proof',busy:mode==='busy'?5:null,acquired:mode==='inspection'?2:1,closeCalls:mode==='inspection'?2:1,nonTarget:1,nativeClosed:mode==='throw-close'?0:mode==='inspection'?2:1,release:mode==='throw-close'?'unproven':'released'})
    expect(proof.commits).toBeGreaterThanOrEqual(mode==='busy'?3:2)
    expect(proof.errors).toEqual(mode==='throw-close'?['Formal actual native close entry fault']:[])
    released=proof.release==='released'
  } catch(cause) {failures.push(cause)} finally {
    // This finite probe has no release gate. Join its real close first instead of
    // sending a second finish into the already closing successful IPC pipe.
    await owner.closed
    const actual=await owner.close();await writeFile(join(logs,'actual.json'),JSON.stringify(actual,null,2))
    try {expect(actual).toMatchObject({actual:{code:0,signal:null},exit:{code:0,signal:null},spawned:true,errors:[]})} catch(cause) {failures.push(cause)}
    if(released&&actual.actual.code===0) await rm(directory,{recursive:true,force:true})
  }
  if(failures.length===1) throw failures[0]
  if(failures.length) throw new AggregateError(failures,'SQLite module-boundary assertion and cleanup failed',{cause:failures[0]})
})
