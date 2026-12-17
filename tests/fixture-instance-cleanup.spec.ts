import { fixtureDirectory } from './fixture-directory.js'
import { fork } from 'node:child_process'
import { createWriteStream,appendFileSync } from 'node:fs'
import { mkdir,writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect,it } from 'vitest'
import { ownConstructionChild } from './storage/fixtures/construction-process-ownership.js'

it.each(['memory','fork'] as const)('preserves controlled fixture A after its actual SDK/Owner/SQL/child cleanup (%s)',async kind=>{
  const logs=join(fixtureDirectory, `instance-child-cleanup-${kind}-${randomUUID()}`);await mkdir(logs,{recursive:true})
  const script=new URL(kind==='memory'?'./fixtures/foreground-source-memory-child.mjs':'./fixtures/fork-session-parent-crash.mjs',import.meta.url)
  const input=kind==='memory'?{logs,failAfterBeforeAccept:true}:{logs,root:logs,sourceId:'controlled-fork-cleanup',failAfterDurableProof:true}
  const execArgv=kind==='memory'?['--expose-gc']:[]
  await writeFile(join(logs,'runtime.json'),JSON.stringify({node:process.version,execPath:process.execPath,script:script.href,input,execArgv,scope:'Controlled fixture failure is expected; native close proof is distinct from the final nonzero child exit'},null,2))
  const child=fork(script,[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']})
  child.on('message',message=>appendFileSync(join(logs,'ipc.jsonl'),JSON.stringify(message)+'\n'))
  const owned=ownConstructionChild(child,createWriteStream(join(logs,'stdout.log')),createWriteStream(join(logs,'stderr.log')))
  const failures:unknown[]=[]
  try {
    if(kind==='memory') expect(await owned.next()).toMatchObject({kind:'before-accept',alive:true,restoredCount:2,gcRounds:8})
    await expect(owned.next()).rejects.toThrow(kind==='memory'?'Controlled source memory fixture failure':'Fork parent assertion and actual cleanup failed')
    // Both children now settle failure only after their admitted work and real cleanup.
    // They have no outstanding permit after the injected point; avoid a duplicate finish.
    expect(await owned.closed).toEqual({code:1,signal:null})
    const packets=owned.messages.filter(message=>message.kind==='failed');expect(packets).toHaveLength(1)
    const packet=packets[0];await writeFile(join(logs,'failure.json'),JSON.stringify(packet,null,2))
    const expected=kind==='memory'?[{name:'Error',message:'Controlled source memory fixture failure after before-accept'}]:[{name:'Error',message:'Controlled fork fixture failure after durable proof'},{name:'Error',message:'Shutter Session occurrence is detaching'}]
    expect(packet.causes).toEqual(expected)
    expect(packet.cleanup.owner).toEqual({release:'released',errors:kind==='memory'?[]:['Error: Shutter Session occurrence is detaching']})
    if(kind==='memory') expect(packet.cleanup.sql).toEqual({release:'released',errors:[]})
    else expect(packet.cleanup.workers).toEqual([{closed:{kind:'database-closed',proof:'closed'},exit:0}])
  } catch(cause){failures.push(cause)} finally {
    await owned.closed
    const actual=await owned.close();await writeFile(join(logs,'actual.json'),JSON.stringify(actual,null,2))
    try {expect(actual).toMatchObject({actual:{code:1,signal:null},exit:{code:1,signal:null},spawned:true,errors:[]});expect(actual.events.at(-1)).toBe('close')}catch(cause){failures.push(cause)}
  }
  if(failures.length===1)throw failures[0]
  if(failures.length)throw new AggregateError(failures,'Fixture assertion and actual child/log cleanup failed',{cause:failures[0]})
})
