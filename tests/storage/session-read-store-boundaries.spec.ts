import { fixtureDirectory } from '../fixture-directory.js'
import { backup,DatabaseSync } from 'node:sqlite'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describe,expect,it } from 'vitest'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { tryAcquireTargetGuard } from '../../src/storage/core/target-guard.js'
import { overviewFixture } from './overview-fixture.js'

interface Evidence {kind:string;message?:string;[key:string]:unknown}

describe('readonly actual IO, native close and worker exit boundaries',()=>{
  it.each(['read','close','throw-close','crash'] as const)('retains the real guard/actual promises until their own proof (%s)',async mode=>{
    const prior=await overviewFixture(),directory=await mkdtemp(join(tmpdir(),'shutter-ro-boundary-'))
    const paths=sessionPaths(await materializeStorageRoot(directory),'overview')
    prior.summary();await backup(prior.db,paths.databasePath)
    const initial=(await tryAcquireTargetGuard(paths,false))!;await initial.release()
    const logs=join(fixtureDirectory, `readonly-boundary-${mode}-${randomUUID()}`);await mkdir(logs,{recursive:true})
    const input={paths,mode,trace:join(logs,'queries.json')},fixture=new URL('./fixtures/readonly-boundary-child.mjs',import.meta.url)
    const preloads=[new URL('./fixtures/readonly-probe-preload.mjs',import.meta.url),...(mode==='read' ? [new URL('./fixtures/read-boundary-preload.mjs',import.meta.url)] : mode==='crash' ? [] : [new URL('./fixtures/close-boundary-preload.mjs',import.meta.url)])]
    const execArgv=preloads.flatMap(url=>['--import',url.href])
    await writeFile(join(logs,'input.json'),JSON.stringify({input,node:process.version,execPath:process.execPath,execArgv,fixture:fileURLToPath(fixture)},null,2))
    const child=fork(fileURLToPath(fixture),[JSON.stringify(input)],{execPath:process.execPath,execArgv,stdio:['ignore','pipe','pipe','ipc']})
    const entered=Promise.withResolvers<Evidence>(),closed=Promise.withResolvers<Evidence>(),exit=Promise.withResolvers<number|null>()
    for(const pending of [entered,closed,exit]) void pending.promise.catch(()=>undefined)
    let ended=false,stderr=''
    child.stdout!.on('data',value=>appendFileSync(join(logs,'stdout.log'),value));child.stderr!.on('data',value=>{stderr+=String(value);appendFileSync(join(logs,'stderr.log'),value)})
    const record=(direction:string,value:unknown)=>appendFileSync(join(logs,'ipc.jsonl'),JSON.stringify({direction,value})+'\n')
    child.on('message',(value:Evidence)=>{record('from-child',value);if(value.kind==='entered') entered.resolve(value);if(value.kind==='closed') closed.resolve(value);if(value.kind==='failed') {const cause=new Error(value.message);entered.reject(cause);closed.reject(cause)}})
    child.on('error',cause=>{entered.reject(cause);closed.reject(cause);exit.reject(cause)})
    child.on('exit',code=>{ended=true;record('exit',code);const cause=new Error(`Readonly child exited (${code}): ${stderr}`);entered.reject(cause);closed.reject(cause);exit.resolve(code)})
    const send=(kind:string)=>{record('to-child',{kind});child.send({kind})}
    try {
      if(mode!=='crash') {
        expect(await entered.promise).toMatchObject(mode==='read'
          ? {settled:[false,false],closed:false,cancelled:true,nativeClosed:0,workerExited:0,readonly:8}
          : {settled:false,nativeCompleted:0,workerExited:0,readonly:8})
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        send('release')
      }
      const result=await closed.promise
      expect(result.readonly).toBe(8);expect(result.workerExited).toBe(1)
      const unproven=mode==='throw-close'||mode==='crash'
      expect(result.release).toBe(unproven ? 'unproven' : 'released')
      if(unproven) {
        expect(result.errors).toEqual(expect.arrayContaining([expect.stringContaining(mode==='crash' ? 'exited with code 37' : 'Injected native DatabaseSync.close failure')]))
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      } else {
        expect(result.errors).toEqual([])
        const next=(await tryAcquireTargetGuard(paths,true))!;await next.release()
      }
      if(mode==='read') {
        expect(result).toMatchObject({settled:[true,true],nativeClosed:1,mutationExec:0,identity:'overview',overview:{sealed:1,groups:2}})
        const trace=JSON.parse(await readFile(input.trace,'utf8')) as {role:string;trace:{phase:string;sql:string;method:string}[]}
        expect(trace.role).toBe('read-only')
        const reads=trace.trace.filter(row=>row.phase==='read'),sql=reads.map(row=>row.sql).join('\n')
        expect(sql).not.toMatch(/FROM blocks\b|FROM foreground_requests\b|FROM maintenance_calls\b|FROM maintenance_responses\b|FROM request_payloads\b|controlOverridesJson|reasonJson/)
        const tails=reads.filter(row=>row.sql.startsWith('SELECT activityId FROM local_measurements WHERE')||row.sql.startsWith('SELECT activityId FROM provider_measurements WHERE')).filter(row=>row.sql.includes('AND priceActivityId=? AND tierOrdinal=?'))
        expect(tails).toHaveLength(4)
        const db=new DatabaseSync(paths.databasePath,{readOnly:true})
        try {
          const price=db.prepare('SELECT activityId FROM price_adoptions ORDER BY activityId LIMIT 1').get()!.activityId!
          for(const tail of tails) {
            const plan=db.prepare('EXPLAIN QUERY PLAN '+tail.sql).all(price,0).map(row=>row.detail).join('\n')
            expect(plan).toMatch(/SEARCH .*USING INDEX .*\(priceActivityId=\? AND tierOrdinal=\?\)/)
            expect(plan).not.toMatch(/SCAN /)
          }
        } finally {db.close()}
      }
      send('finish');expect(await exit.promise).toBe(0)
      const after=(await tryAcquireTargetGuard(paths,true))!;await after.release()
    } finally {
      if(!ended&&child.connected) {send('release');send('finish')}
      await exit.promise;await prior.close();await rm(directory,{recursive:true,force:true})
    }
  })
})
