import type { Worker } from 'node:worker_threads'
import type { ChildProcess } from 'node:child_process'
import type { WriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'
import type { StoreResponse } from "../../../src/storage/core/command-protocol.js"

/** Only transient formal-harness ownership. Errors end message waits, never the real
 * exit promise. A close ACK and actual exit remain separate observations. */
export function ownConstructionWire(worker:Worker) {
  const exit=Promise.withResolvers<number>(),messages:StoreResponse[]=[],queue:StoreResponse[]=[],waiters:ReturnType<typeof Promise.withResolvers<StoreResponse>>[]=[],errors:unknown[]=[]
  let exited=false,failure:unknown,closing:Promise<{released:boolean;code:number;errors:readonly unknown[]}>|undefined
  const fail=(cause:unknown)=>{failure??=cause;for(const waiter of waiters.splice(0)) waiter.reject(failure)}
  worker.on('message',(message:StoreResponse)=>{messages.push(message);const waiter=waiters.shift();if(waiter===undefined) queue.push(message);else waiter.resolve(message)})
  worker.on('error',cause=>{errors.push(cause);fail(cause)})
  worker.on('messageerror',cause=>{errors.push(cause);fail(cause)})
  worker.once('exit',code=>{exited=true;exit.resolve(code);fail(new Error('Construction wire exited before its next message'))})
  return {worker,messages,exit:exit.promise,
    next():Promise<StoreResponse> {
      const value=queue.shift();if(value!==undefined) return Promise.resolve(value)
      if(failure!==undefined) return Promise.reject(failure)
      const waiter=Promise.withResolvers<StoreResponse>();waiters.push(waiter);return waiter.promise
    },
    close() {
      // Repeat cleanup joins the same actual thread, never a rejected events.once(error).
      return closing??=(async()=>{
        if(!exited) {
          try {worker.postMessage({kind:'close'})} catch(cause) {
            errors.push(cause);try {await worker.terminate()} catch(secondary) {errors.push(secondary)}
          }
        }
        const code=await exit.promise,ack=messages.findLast(message=>message.kind==='database-closed')
        return {released:ack?.kind==='database-closed'&&(ack.proof==='closed'||ack.proof==='not-acquired'),code,errors}
      })()
    },
  }
}

/** This fixture's two gates are released before join. Actual child.close and readable/
 * writable completion are independently observed; error is neither exit nor EOF. */
export function ownConstructionChild(child:ChildProcess,output:WriteStream,errorOutput:WriteStream) {
  const exit=Promise.withResolvers<{code:number|null;signal:NodeJS.Signals|null}>(),closed=Promise.withResolvers<{code:number|null;signal:NodeJS.Signals|null}>()
  const messages:any[]=[],queue:any[]=[],waiters:ReturnType<typeof Promise.withResolvers<any>>[]=[],errors:unknown[]=[],events:string[]=[]
  type Status={code:number|null;signal:NodeJS.Signals|null}
  let failure:unknown,exitValue:Status|null=null,cleanup:Promise<{actual:Status;exit:Status|null;spawned:boolean;errors:unknown[];events:string[]}>|undefined
  const fail=(cause:unknown)=>{failure??=cause;for(const waiter of waiters.splice(0)) waiter.reject(failure)}
  child.on('message',(message:any)=>{
    messages.push(message)
    if(message?.kind==='failed') {fail(new Error(message.message));return}
    const waiter=waiters.shift();if(waiter===undefined) queue.push(message);else waiter.resolve(message)
  })
  child.on('error',cause=>{events.push('error');errors.push(cause);fail(cause)})
  child.once('exit',(code,signal)=>{events.push('exit');exitValue={code,signal};exit.resolve(exitValue);fail(new Error('Construction fixture exited before its next message'))})
  child.once('close',(code,signal)=>{events.push('close');closed.resolve({code,signal});fail(new Error('Construction fixture closed before its next message'))})
  child.stdout!.pipe(output);child.stderr!.pipe(errorOutput)
  // A failed sink must not leave the real child blocked on its own full pipe.
  output.on('error',()=>child.stdout!.resume());errorOutput.on('error',()=>child.stderr!.resume())
  const streams=[finished(child.stdout!),finished(child.stderr!),finished(output),finished(errorOutput)]
  for(const stream of streams) void stream.catch(()=>undefined) // Owner observes the original again at actual cleanup.
  async function signal(kind:string) {
    if(!child.connected) return
    await new Promise<void>(resolve=>{
      try {child.send({kind},cause=>{if(cause!==null&&cause!==undefined) errors.push(cause);resolve()})}
      catch(cause) {errors.push(cause);resolve()}
    })
  }
  return {child,messages,events,exit:exit.promise,closed:closed.promise,
    next():Promise<any> {
      const value=queue.shift();if(value!==undefined) return Promise.resolve(value)
      if(failure!==undefined) return Promise.reject(failure)
      const waiter=Promise.withResolvers<any>();waiters.push(waiter);return waiter.promise
    },
    close() {
      // All already-issued fixture work is allowed to finish. Spawn failure still joins
      // real close (without inventing an exit event/PID), then both EOF-driven log sinks.
      return cleanup??=(async()=>{
        await signal('release');await signal('finish')
        const actual=await closed.promise,settled=await Promise.allSettled(streams)
        for(const stream of settled) if(stream.status==='rejected') errors.push(stream.reason)
        return {actual,exit:exitValue,spawned:child.pid!==undefined,errors,events}
      })()
    },
  }
}
