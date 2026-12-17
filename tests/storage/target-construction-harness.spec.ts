import { fixtureDirectory } from '../fixture-directory.js'
import { mkdir,readFile,readdir,readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe,expect,it } from 'vitest'
const {runLoggedConstructionChild}=await import(new URL('./fixtures/construction-logged-child.mjs',import.meta.url).href)

/** Linux-only observation of these two exact owned log FDs, not a global FD-count
 * guess. The Windows execution/handle matrix remains a manual platform item. */
async function expectLogsClosed(file:string) {
  if(process.platform!=='linux') return
  for(const fd of await readdir('/proc/self/fd')) {
    let target:string
    try {target=await readlink('/proc/self/fd/'+fd)}catch(cause) {
      if(cause!==null&&typeof cause==='object'&&'code' in cause&&cause.code==='ENOENT') continue
      throw cause
    }
    expect([file+'.stdout',file+'.stderr']).not.toContain(target)
  }
}

describe('construction install harness actual-child ownership',()=>{
  it('preserves a real spawn error until actual close and independently closes both owned log descriptors',async()=>{
    const logs=join(fixtureDirectory, `construction-logged-spawn-${randomUUID()}`);await mkdir(logs,{recursive:true});const file=join(logs,'command')
    let primary:unknown
    try {await runLoggedConstructionChild(join(logs,'nonexistent-executable'),[],logs,file)}catch(cause){primary=cause}
    expect(primary).toMatchObject({code:'ENOENT'})
    expect(JSON.parse(await readFile(file+'.json','utf8'))).toMatchObject({spawned:false,actualClose:true,exit:null,primary:{code:'ENOENT'},cleanupErrors:[]})
    await expectLogsClosed(file)
  })

  it('waits for a failing real process and all stdout/stderr bytes before reporting its status',async()=>{
    const logs=join(fixtureDirectory, `construction-logged-exit-${randomUUID()}`);await mkdir(logs,{recursive:true});const file=join(logs,'command')
    const script="process.stdout.write('stdout:'+('o'.repeat(256*1024))+':done\\n');process.stderr.write('stderr:'+('e'.repeat(256*1024))+':done\\n');process.exitCode=23"
    await expect(runLoggedConstructionChild(process.execPath,['-e',script],logs,file)).rejects.toThrow('Actual installation command failed')
    expect(JSON.parse(await readFile(file+'.json','utf8'))).toMatchObject({code:23,signal:null,spawned:true,actualClose:true,exit:{code:23,signal:null},primary:null,cleanupErrors:[]})
    expect(await readFile(file+'.stdout','utf8')).toBe('stdout:'+('o'.repeat(256*1024))+':done\n')
    expect(await readFile(file+'.stderr','utf8')).toBe('stderr:'+('e'.repeat(256*1024))+':done\n')
    await expectLogsClosed(file)
  })
})
