import type { Worker } from 'node:worker_threads'
import type { DatabaseSync,StatementSync } from 'node:sqlite'

type NativeConstructor=typeof Worker|typeof DatabaseSync
type NativeResource=Worker|DatabaseSync|StatementSync
type MethodKey<T> = {[K in keyof T]-?:T[K] extends (...args:never[])=>unknown?K:never}[keyof T]
type Method<T,K extends keyof T> = Extract<T[K],(...args:never[])=>unknown>
export interface NativeInstanceHook {
  /** Only deferred fixture forwarding, never actual resource/Worker closure proof. */
  join():Promise<void>
  restore():void
}
export interface SqlWorkerMessageGates {
  beforeSend?(snapshot:Readonly<Record<string,unknown>>):void|Promise<void>
  beforeMessage?(actualPacket:unknown):void|Promise<void>
}
export interface NativeMethodHooks<T,K extends keyof T> {
  before?(args:Readonly<Parameters<Method<T,K>>>,instance:T):void
  after?(result:ReturnType<Method<T,K>>,args:Readonly<Parameters<Method<T,K>>>,instance:T):void
  /** Only postMessage on a real SQL Worker; also wraps that instance's on(message). */
  readonly workerMessages?:T extends Worker ? SqlWorkerMessageGates : never
}
/** Observer must synchronously register actual ownership before installing hooks. */
export function observeRealConstructor<C extends NativeConstructor>(Actual:C,onInstance:(instance:InstanceType<C>,args:Readonly<ConstructorParameters<C>>)=>void):C
export function hookInstanceMethod<T extends NativeResource,K extends MethodKey<T>>(instance:T,key:K,hooks?:NativeMethodHooks<T,K>):NativeInstanceHook
