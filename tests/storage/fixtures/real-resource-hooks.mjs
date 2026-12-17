import { canonicalJson } from '../../../dist/storage/core/canonical-json.js'
import { createRequire } from 'node:module'

// Capture actual builtins independently of a test runner's ESM module mock. This also
// lets a hoisted factory import this helper without waiting back on its own mocked module.
const require=createRequire(import.meta.url)
const {Worker:NativeWorker}=require('node:worker_threads')
const {DatabaseSync:NativeDatabase,StatementSync:NativeStatement}=require('node:sqlite')
const observedConstructors=new WeakMap()

/** Test module/preload boundary only. The observer registers actual ownership FIRST.
 * Exactly one real native constructor runs; no resource, event or exit is substituted. */
export function observeRealConstructor(Actual,onInstance) {
  const native=observedConstructors.get(Actual)??Actual
  if(native!==NativeWorker&&native!==NativeDatabase) throw new TypeError('Only actual Worker/DatabaseSync constructors can be observed')
  let observed
  observed=new Proxy(Actual,{construct(target,args,newTarget){
    if(newTarget!==observed) throw new TypeError('Observed native construction cannot create a substitute subclass')
    const instance=Reflect.construct(target,args,target)
    onInstance(instance,args)
    return instance
  }})
  observedConstructors.set(observed,native)
  return observed
}

function snapshot(message) {
  if(message===null||typeof message!=='object'||Array.isArray(message)||typeof message.kind!=='string') throw new TypeError('Worker message gates require a SQL JSON command')
  canonicalJson(message) // Sole JSON validator; the sorted string is never the queued material.
  const copy=structuredClone(message)
  function freeze(value){if(value!==null&&typeof value==='object'){for(const part of Object.values(value))freeze(part);Object.freeze(value)}}
  freeze(copy)
  return copy
}

/** Per-instance transient instrumentation only. Normal IO is forwarded once with its
 * actual receiver/result. Gate completion is NOT native close/Worker exit proof.
 * workerMessages is limited to this SQL Worker's JSON postMessage + on(message) delivery;
 * it never intercepts emit, exit/error, paths, roles or constructor arguments. */
export function hookInstanceMethod(instance,key,hooks={}) {
  if(!(instance instanceof NativeWorker||instance instanceof NativeDatabase||instance instanceof NativeStatement)) throw new TypeError('Hooks require an actual native resource instance, never a prototype')
  if(hooks.workerMessages!==undefined&&(key!=='postMessage'||!(instance instanceof NativeWorker))) throw new TypeError('Async message gates apply only to an actual SQL Worker postMessage')
  let resource=instance,configuration=hooks,restored=false
  instance=undefined;hooks=undefined
  const descriptors=[],pending=new Set(),failures=[],send={tail:undefined},receive={tail:undefined}
  let packetWaits=new WeakMap()
  const record=cause=>{failures.push(cause)}
  // An already accepted native operation is still forwarded if a test gate rejects.
  // join reports that original gate error; no fake success/ACK can retire its real owner.
  const released=wait=>Promise.resolve(wait).catch(record)
  function schedule(channel,wait,forward) {
    if(channel.tail===undefined&&wait===undefined) return forward()
    const operation=(channel.tail??Promise.resolve()).then(()=>released(wait)).then(forward)
    const settled=operation.then(()=>undefined,record)
    channel.tail=settled;pending.add(settled)
    void settled.then(()=>{pending.delete(settled);if(channel.tail===settled)channel.tail=undefined})
  }
  function install(method,replacement) {
    const previous=Object.getOwnPropertyDescriptor(resource,method)
    Object.defineProperty(resource,method,{configurable:true,enumerable:previous?.enumerable??false,writable:true,value:replacement})
    descriptors.push({method,previous,replacement})
  }
  function restoreInstalled() {
    const errors=[]
    for(const entry of [...descriptors].reverse()) {
      try {
        if(Object.getOwnPropertyDescriptor(resource,entry.method)?.value!==entry.replacement) throw new Error('A different test owns this native instance method')
        if(entry.previous===undefined) {if(!Reflect.deleteProperty(resource,entry.method)) throw new Error('Cannot restore native instance descriptor')}
        else Object.defineProperty(resource,entry.method,entry.previous)
      } catch(cause) {errors.push(cause)}
    }
    if(errors.length===1) throw errors[0]
    if(errors.length) throw new AggregateError(errors,'Native instance hook restoration failed',{cause:errors[0]})
    descriptors.length=0
  }
  try {
    const original=resource[key]
    if(typeof original!=='function') throw new TypeError('A native method is required')
    install(key,function(...args){
      if(this!==resource||restored) return Reflect.apply(original,this,args)
      const receiver=this
      configuration.before?.(args,receiver)
      if(configuration.workerMessages!==undefined) {
        if(args.length!==1) throw new TypeError('SQL Worker message gates do not support transfer lists')
        const fixed=snapshot(args[0]),wait=configuration.workerMessages.beforeSend?.(fixed)
        schedule(send,wait,()=>{const result=Reflect.apply(original,receiver,[fixed]);configuration?.after?.(result,[fixed],receiver)})
        return undefined // Actual postMessage has void result; its one real send remains owned.
      }
      const value=Reflect.apply(original,receiver,args)
      configuration.after?.(value,args,receiver)
      return value
    })
    if(configuration.workerMessages!==undefined) {
      const originalOn=resource.on
      install('on',function(event,listener){
        if(this!==resource||restored||event!=='message') return Reflect.apply(originalOn,this,[event,listener])
        if(typeof listener!=='function') return Reflect.apply(originalOn,this,[event,listener])
        const receiver=this
        function deliver(...args) {
          const packet=args[0]
          let wait
          if(configuration?.workerMessages!==undefined) {
            if(packet!==null&&typeof packet==='object') {
              if(packetWaits.has(packet)) wait=packetWaits.get(packet)??undefined
              else {wait=configuration.workerMessages.beforeMessage?.(packet);if(wait!==undefined) wait=released(wait);packetWaits.set(packet,wait??null)}
            } else throw new TypeError('SQL Worker delivered a non-object packet')
          }
          return schedule(receive,wait,()=>Reflect.apply(listener,receiver,args))
        }
        // Native EventEmitter off/removeListener and duplicate on registrations retain
        // their original listener identity. We do not build a general event framework.
        Object.defineProperty(deliver,'listener',{value:listener})
        return Reflect.apply(originalOn,receiver,[event,deliver])
      })
    }
  } catch(primary) {
    try {restoreInstalled()} catch(cleanup) {throw new AggregateError([primary,cleanup],'Native hook installation and restoration failed',{cause:primary})}
    throw primary
  }
  return {
    /** Joins only deferred test forwards. The harness still separately joins the real
     * resource's ACK + Worker exit; errors remain original and cannot masquerade as EOF. */
    async join() {
      while(pending.size) await Promise.all([...pending])
      if(failures.length===1) throw failures[0]
      if(failures.length) throw new AggregateError([...failures],'Deferred native forwarding failed',{cause:failures[0]})
    },
    /** Repeated restoration is idempotent transient descriptor ownership. Issued work
     * must already be joined; restore never cancels it or returns a guard. */
    restore() {
      if(restored) return
      if(pending.size) throw new Error('Cannot restore a native hook before its deferred work has joined')
      restoreInstalled();restored=true
      configuration=undefined;resource=undefined;packetWaits=new WeakMap();send.tail=undefined;receive.tail=undefined
    },
  }
}
