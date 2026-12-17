import { fixtureDirectory } from '../fixture-directory.js'
import { fork,spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describe,expect,it } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
import { materializeStorageRoot,sessionPaths } from '../../src/storage/core/paths.js'
import { ownConstructionChild } from './fixtures/construction-process-ownership.js'
const {tryAcquireTargetGuard}=await import(new URL('../../dist/storage/core/target-guard.js',import.meta.url).href) as typeof import('../../src/storage/core/target-guard.js')
const {SessionReadStore}=await import(new URL('../../dist/storage/session-read-store.js',import.meta.url).href) as typeof import('../../src/storage/session-read-store.js')
// Unexpected parent-side reader faults retain only their exact test resource/guard;
// ordinary released verification leaves no retained history or additional owner.
const unprovenReaders:{directory:string;resource:unknown}[]=[]

async function boundaryProcess(mode:string,run:(input:any,paths:ReturnType<typeof sessionPaths>,owner:ReturnType<typeof ownConstructionChild>,records:any[])=>Promise<void>) {
  const f=await targetConstructionFixture(),records:any[]=[],diagnostics:unknown[]=[]
  let directory:string|undefined,logs:string|undefined,owner:ReturnType<typeof ownConstructionChild>|undefined,cleanup:Awaited<ReturnType<ReturnType<typeof ownConstructionChild>['close']>>|undefined
  let failed=false,primary:unknown
  try {
    directory=await mkdtemp(join(tmpdir(),'shutter-construction-boundary-'))
    const paths=sessionPaths(await materializeStorageRoot(directory),'boundary-child'),guard=(await tryAcquireTargetGuard(paths,false))!;await guard.release()
    logs=join(fixtureDirectory, `construction-boundary-${mode}-${randomUUID()}`);await mkdir(logs,{recursive:true})
    const material=join(logs,'material.json'),input=f.material(undefined,'child');await writeFile(material,JSON.stringify(input))
    const child=fork(fileURLToPath(new URL('./fixtures/construction-boundary-child.mjs',import.meta.url)),[JSON.stringify({paths,material,mode})],{execArgv:['--import',new URL('./fixtures/construction-boundary-preload.mjs',import.meta.url).href],stdio:['ignore','pipe','pipe','ipc']})
    owner=ownConstructionChild(child,createWriteStream(join(logs,'stdout.log')),createWriteStream(join(logs,'stderr.log')))
    await run(input,paths,owner,records)
  }catch(cause) {failed=true;primary=cause}
  finally {
    if(owner!==undefined) {cleanup=await owner.close();diagnostics.push(...cleanup.errors);records.push({kind:'actual-messages',messages:owner.messages},{kind:'actual-cleanup',...cleanup})}
    // No stdout.end() at exit: child.close + both readable EOFs + both Writable
    // finished promises settle before logs or the fixture directory are removed.
    for(const result of await Promise.allSettled([
      ...(logs===undefined ? [] : [writeFile(join(logs,'observations.json'),JSON.stringify(records,null,2))]),f.close(),
    ])) if(result.status==='rejected') diagnostics.push(result.reason)
    if(directory!==undefined&&!unprovenReaders.some(resource=>resource.directory===directory)) {try {await rm(directory,{recursive:true,force:true})}catch(cause){diagnostics.push(cause)}}
  }
  if(failed) {if(diagnostics.length) console.error('Secondary boundary cleanup diagnostics',diagnostics);throw primary}
  if(diagnostics.length) throw new AggregateError(diagnostics,'Boundary fixture cleanup failed')
  return {logs:logs!,cleanup:cleanup!}
}

describe('real construction COMMIT/native close/exit boundaries',()=>{
  it.each(['commit','close','throw-close','crash','primary-and-close'] as const)('joins the actual finite resource and retains its exact guard when release is unproven (%s)',async mode=>{
    await boundaryProcess(mode,async(input,paths,owner,records)=>{
      const entered=await owner.next();records.push(entered);expect(entered.kind).toBe('entered')
      expect(entered).toMatchObject({closed:false,nativeClosed:0,workerExited:0,cancelled:true,settled:mode==='close'||mode==='throw-close',committed:mode==='close'||mode==='throw-close' ? 1 : 0})
      await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      owner.child.send({kind:'release'});const closed=await owner.next();records.push(closed);expect(closed.kind).toBe('closed')
      const successful=mode==='commit'||mode==='close'
      expect(closed).toMatchObject({release:successful ? 'released' : 'unproven',settled:true,sameClose:true,workerExited:1,nativeClosed:successful ? 1 : 0})
      if(mode!=='crash') expect(closed).toMatchObject({materialReleased:1,closeAttempts:1})
      if(successful) {
        expect(closed.errors).toEqual([]);expect(closed.value.rawEnd).toBe(input.boundary.C)
        const nextGuard=(await tryAcquireTargetGuard(paths,true))!,reader=SessionReadStore.open({guard:nextGuard,meterSignature:'decision-meter'})
        let failed=false,primary:unknown,secondary:unknown
        try {expect(await reader.ready).toEqual(closed.value.identity);expect(await reader.readRawRefs({fromSeq:0 as never,toSeq:closed.value.rawEnd})).toHaveLength(closed.value.rawEnd)}catch(cause){failed=true;primary=cause}
        finally {
          const proof=await reader.close()
          if(proof.release==='released') {try {await nextGuard.release()}catch(cause){unprovenReaders.push({directory:paths.canonicalRoot,resource:{reader,guard:nextGuard}});secondary=cause}}
          else {unprovenReaders.push({directory:paths.canonicalRoot,resource:{reader,guard:nextGuard}});secondary=new Error('Boundary verification reader release unproven')}
        }
        if(failed) {if(secondary!==undefined) console.error('Secondary verification cleanup diagnostic',secondary);throw primary}
        if(secondary!==undefined) throw secondary
      } else {
        await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
        if(mode==='crash') expect(closed.error).toContain('exited before completing')
        else expect(closed.errors).toContain('Injected construction native close failure')
        if(mode==='primary-and-close') {expect(closed.error).toBe('Injected construction COMMIT failure');expect(closed.value).toBeUndefined()}
      }
      owner.child.send({kind:'finish'});expect(await owner.exit).toEqual({code:0,signal:null})
      const finalGuard=(await tryAcquireTargetGuard(paths,true))!;expect(finalGuard).toBeDefined();await finalGuard.release()
      // No result before COMMIT. The files/recovery protocol owns retained journals.
      if(mode==='primary-and-close'||mode==='crash') {expect(closed.committed).toBe(0);expect(closed.value).toBeUndefined()}
    })
  },30000)

  it('rejects a real early child failure while retaining guard/actual-close responsibility and complete pipe tails',async()=>{
    const result=await boundaryProcess('fail-before-entered',async(_input,paths,owner)=>{
      let actualClosed=false;void owner.closed.then(()=>{actualClosed=true})
      await expect(owner.next()).rejects.toThrow('Injected construction child failure before first message')
      expect(actualClosed).toBe(false);await expect(tryAcquireTargetGuard(paths,true)).rejects.toMatchObject({name:'TargetGuardBusyError'})
      // Failed is not exit. Cleanup sends finish and joins the process/large tails.
    })
    expect(result.cleanup).toMatchObject({actual:{code:1,signal:null},exit:{code:1,signal:null},spawned:true,errors:[]})
    expect(await readFile(join(result.logs,'stdout.log'),'utf8')).toBe('boundary-stdout:'+('o'.repeat(256*1024))+':done\n')
    // Node22 may prepend its real experimental SQLite warning; the entire controlled
    // tail still has to survive EOF/flush, and those original diagnostics stay logged.
    const tail='boundary-stderr:'+('e'.repeat(256*1024))+':done\n'
    expect((await readFile(join(result.logs,'stderr.log'),'utf8')).slice(-tail.length)).toBe(tail)
  })

  it('keeps a real failed-spawn error separate from actual close and EOF without inventing a PID/exit',async()=>{
    const logs=join(fixtureDirectory, `construction-spawn-failure-${randomUUID()}`);await mkdir(logs,{recursive:true})
    const child=spawn(join(logs,'nonexistent-executable'),[],{stdio:['ignore','pipe','pipe']}),owner=ownConstructionChild(child,createWriteStream(join(logs,'stdout.log')),createWriteStream(join(logs,'stderr.log')))
    let primary:unknown
    try {await owner.next()} catch(cause) {primary=cause}
    finally {const cleanup=await owner.close();await writeFile(join(logs,'observations.json'),JSON.stringify(cleanup,null,2))
      expect(cleanup).toMatchObject({spawned:false,exit:null,actual:{signal:null}});expect(cleanup.errors[0]).toBe(primary);expect(cleanup.events).toEqual(['error','close'])}
    expect(primary).toMatchObject({code:'ENOENT'});expect(await readFile(join(logs,'stdout.log'),'utf8')).toBe('');expect(await readFile(join(logs,'stderr.log'),'utf8')).toBe('')
  })
})
