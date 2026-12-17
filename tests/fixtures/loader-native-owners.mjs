import { ContextMeter as NativeContextMeter } from '../../dist/measurement/context-meter.js'
import { SearchIndex as NativeSearchIndex } from '../../dist/retrieval/search-index.js'

export { NativeContextMeter, NativeSearchIndex }
export let ContextMeter = NativeContextMeter
export let SearchIndex = NativeSearchIndex

/** Only the actual plugin's two concrete IO owners. The caller registers each returned
 * real resource before installing hooks, including when its observer subsequently throws. */
export function observeNativeOwners(observer) {
  if (ContextMeter !== NativeContextMeter || SearchIndex !== NativeSearchIndex) {
    throw new Error('A Loader Native-owner scope is already active')
  }
  let callback = observer
  observer = undefined
  const meter = new Proxy(NativeContextMeter, { construct(target, args, newTarget) {
    if (newTarget !== meter) throw new TypeError('Observed Meter cannot construct a substitute subclass')
    const owner = Reflect.construct(target, args, target)
    callback?.({ kind: 'meter', owner, args })
    return owner
  } })
  const search = new Proxy(NativeSearchIndex, { construct(target, args, newTarget) {
    if (newTarget !== search) throw new TypeError('Observed Search cannot construct a substitute subclass')
    const owner = Reflect.construct(target, args, target)
    callback?.({ kind: 'search', owner, args })
    return owner
  } })
  ContextMeter = meter
  SearchIndex = search
  return () => {
    if (ContextMeter !== meter || SearchIndex !== search) {
      throw new Error('A different scope changed the Loader Native-owner bindings')
    }
    ContextMeter = NativeContextMeter
    SearchIndex = NativeSearchIndex
    callback = undefined
  }
}
