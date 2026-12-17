import { AssistantStreamAccumulator as Actual } from '@deepseek-ai/dsh-llm'

// Only the two fixed production/SDK import sites resolve here in this child process.
// Every other SDK export and each constructed instance remain the actual installed SDK.
export * from '@deepseek-ai/dsh-llm'
export { default } from '@deepseek-ai/dsh-llm'
export let AssistantStreamAccumulator=Actual

/** A finite snapshot observation, not a general resource hook. The caller must restore
 * and discard this scope BEFORE testing collection; only its WeakRefs may outlive it. */
export function observeResponseSnapshots(observer,onConstruct) {
  if(typeof observer!=='function'||typeof onConstruct!=='function'||AssistantStreamAccumulator!==Actual) throw new TypeError('Response snapshot observation requires its sole callback scope')
  let callback=observer,constructed=onConstruct
  observer=undefined;onConstruct=undefined
  const instances=[]
  let observed
  observed=new Proxy(Actual,{construct(target,args,newTarget){
    if(newTarget!==observed) throw new TypeError('Response observation cannot create a substitute subclass')
    const instance=Reflect.construct(target,args,target)
    if(callback===undefined) return instance
    constructed(instance)
    const previous=Object.getOwnPropertyDescriptor(instance,'snapshot'),snapshot=instance.snapshot
    const wrapped=function(...values){
      if(this===instance) callback?.(this)
      return Reflect.apply(snapshot,this,values)
    }
    Object.defineProperty(instance,'snapshot',{configurable:true,writable:true,value:wrapped})
    instances.push({instance,previous,wrapped})
    return instance
  }})
  AssistantStreamAccumulator=observed
  return () => {
    if(callback===undefined) return
    const errors=[]
    for(const {instance,previous,wrapped} of instances.reverse()) {
      try {
        if(Object.getOwnPropertyDescriptor(instance,'snapshot')?.value!==wrapped) throw new Error('A different scope owns this response snapshot')
        if(previous===undefined) delete instance.snapshot
        else Object.defineProperty(instance,'snapshot',previous)
      } catch(cause){errors.push(cause)}
    }
    if(AssistantStreamAccumulator!==observed) errors.push(new Error('A different scope owns this response constructor'))
    else AssistantStreamAccumulator=Actual
    instances.length=0;callback=undefined;constructed=undefined
    if(errors.length===1) throw errors[0]
    if(errors.length) throw new AggregateError(errors,'Response snapshot observation restoration failed',{cause:errors[0]})
  }
}
