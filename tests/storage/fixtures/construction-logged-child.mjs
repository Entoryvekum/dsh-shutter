import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { open,readFile,writeFile } from 'node:fs/promises'

/** Formal installation subprocess only. Error observes the primary failure; actual
 * close proves child/stdio termination before owned log FDs close or a caller removes
 * the host. No event(error) rejection substitutes for this real close observation. */
export async function runLoggedConstructionChild(executable,args,cwd,file) {
  const out=await open(file+'.stdout','w');let err,child,status,primary,failed=false,exit=null
  const cleanupErrors=[]
  try {
    err=await open(file+'.stderr','w')
    child=spawn(executable,args,{cwd,stdio:['ignore',out.fd,err.fd]})
    status=await new Promise(resolve=>{
      child.on('error',cause=>{if(!failed) {failed=true;primary=cause}else cleanupErrors.push(cause)})
      child.once('exit',(code,signal)=>{exit={code,signal}})
      child.once('close',(code,signal)=>resolve({code,signal}))
    })
  }catch(cause) {if(!failed) {failed=true;primary=cause}else cleanupErrors.push(cause)}
  finally {
    const closed=await Promise.allSettled([out.close(),...(err===undefined ? [] : [err.close()])])
    for(const result of closed) if(result.status==='rejected') cleanupErrors.push(result.reason)
  }
  try {await writeFile(file+'.json',JSON.stringify({executable,args,cwd,...status,exit,spawned:child?.pid!==undefined,
    actualClose:status!==undefined,primary:failed ? {name:primary?.name,message:primary?.message,code:primary?.code,stack:primary?.stack} : null,
    cleanupErrors:cleanupErrors.map(cause=>({name:cause?.name,message:cause?.message,stack:cause?.stack}))},null,2))}
  catch(cause) {cleanupErrors.push(cause)}
  if(failed) {if(cleanupErrors.length) console.error('Secondary installation cleanup diagnostics',cleanupErrors);throw primary}
  if(cleanupErrors.length) throw new AggregateError(cleanupErrors,'Installation log cleanup failed')
  assert.equal(status.code,0,'Actual installation command failed; see '+file)
  return readFile(file+'.stdout','utf8')
}
