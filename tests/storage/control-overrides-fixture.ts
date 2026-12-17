import { createRequestControlOverrides } from '../../src/call/request-controls.js'
import type { RequestControlKey,RequestControlOverrides } from '../../src/call/request-controls.js'
import type { FixedSourceRequestControls } from '../../src/call/request-controls.js'

/** Complete explicit historical/actual sources for the sole production control encoder.
 * Tests vary actual controls, never hand-write an alternate durable delta format. */
export function controlOverrides(actual:Pick<FixedSourceRequestControls,RequestControlKey>):RequestControlOverrides {
  const history={tools:[],updates:[]}
  return createRequestControlOverrides({request:{provider:'p',model:'m',toolHistory:history,...actual},
    loggedHeader:{config:{provider:'p',model:'m'}},loggedToolHistory:history})
}
